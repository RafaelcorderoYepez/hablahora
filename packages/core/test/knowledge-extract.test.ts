import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { KnowledgeError } from "../src/knowledge/errors.js";
import {
  cleanText,
  detectKnowledgeFormat,
  extractDocument,
  extractText,
  isSupportedUpload,
} from "../src/knowledge/extract.js";
import { assertDocx, readZipEntries, ZIP_LIMITS } from "../src/knowledge/zip.js";
import { makeZip } from "./knowledge-zip-helper.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name));
const utf8 = (s: string) => new TextEncoder().encode(s);

async function reason(p: Promise<unknown>): Promise<{ reason: string; message: string }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(KnowledgeError);
    return { reason: (e as KnowledgeError).reason, message: (e as KnowledgeError).message };
  }
  throw new Error("debía fallar");
}

describe("lector de ZIP (directorio central)", () => {
  const docx = () => makeZip([{ name: "word/document.xml", data: Buffer.from("<w:document/>") }, { name: "[Content_Types].xml", data: Buffer.from("<x/>") }]);

  it("lee un .docx real y uno armado a mano", () => {
    const real = readZipEntries(fixture("politicas.docx"));
    expect(real.map((e) => e.name)).toContain("word/document.xml");
    assertDocx(real);
    const entries = readZipEntries(docx());
    expect(entries).toHaveLength(2);
    assertDocx(entries);
  });

  it("un ZIP sin word/document.xml no es Word", () => {
    expect(() => assertDocx(readZipEntries(fixture("no-es-word.zip")))).toThrow(/no es un documento de Word/);
  });

  it("rechaza demasiadas entradas", () => {
    const many = makeZip(Array.from({ length: ZIP_LIMITS.maxEntries + 1 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from("x") })));
    expect(() => readZipEntries(many)).toThrow(/demasiadas partes/);
  });

  it("rechaza tamaños declarados enormes (una entrada y el total)", () => {
    const big = makeZip([{ name: "word/document.xml", data: Buffer.from("x"), declaredUncompressed: ZIP_LIMITS.maxEntryBytes + 1, method: 8 }]);
    expect(() => readZipEntries(big)).toThrow(/demasiado grande/);
    const each = ZIP_LIMITS.maxEntryBytes;
    const total = makeZip(
      Array.from({ length: 4 }, (_, i) => ({ name: `p${i}.xml`, data: Buffer.alloc(20_000), declaredUncompressed: each, declaredCompressed: 20_000, method: 8 })),
    );
    expect(() => readZipEntries(total)).toThrow(/demasiado grande/);
  });

  it("rechaza una relación de compresión absurda y tamaños incoherentes", () => {
    const ratio = makeZip([{ name: "word/document.xml", data: Buffer.alloc(10), declaredUncompressed: 10_000_000, declaredCompressed: 10, method: 8 }]);
    expect(() => readZipEntries(ratio)).toThrow(/no se pudo leer/);
    const zeroComp = makeZip([{ name: "word/document.xml", data: Buffer.alloc(0), declaredUncompressed: 5, declaredCompressed: 0, method: 8 }]);
    expect(() => readZipEntries(zeroComp)).toThrow();
    const stored = makeZip([{ name: "word/document.xml", data: Buffer.from("abc"), declaredUncompressed: 50, method: 0 }]);
    expect(() => readZipEntries(stored)).toThrow(/dañado/);
  });

  it("rechaza entradas cifradas, métodos raros y ZIP64", () => {
    expect(() => readZipEntries(makeZip([{ name: "word/document.xml", data: Buffer.from("x"), flags: 1 }]))).toThrow(/protegido o cifrado/);
    expect(() => readZipEntries(makeZip([{ name: "word/document.xml", data: Buffer.from("x"), method: 12 }]))).toThrow(/formato no soportado/);
    expect(() => readZipEntries(makeZip([{ name: "word/document.xml", data: Buffer.from("x") }], { zip64: true }))).toThrow(/formato no soportado/);
  });

  it("rechaza archivos truncados, sin fin de directorio o que no son ZIP", () => {
    expect(() => readZipEntries(makeZip([{ name: "word/document.xml", data: Buffer.from("x") }], { truncate: 10 }))).toThrow();
    expect(() => readZipEntries(utf8("PK\x03\x04 basura basura basura basura basura"))).toThrow(/incompleto/);
    expect(() => readZipEntries(utf8("hola"))).toThrow(/formato no soportado/);
    expect(() => readZipEntries(new Uint8Array(0))).toThrow();
  });

  it("rechaza un total en el EOCD que no cuadra con el directorio", () => {
    expect(() => readZipEntries(makeZip([{ name: "a.xml", data: Buffer.from("x") }], { eocdTotal: 5 }))).toThrow(/dañado|incompleto/);
  });
});

describe("detección de formato por los primeros bytes", () => {
  it("el contenido manda sobre el nombre y el content-type", () => {
    expect(detectKnowledgeFormat({ filename: "x.txt", mime: "text/plain", bytes: fixture("carta.pdf") })).toBe("pdf");
    // y al revés: un .pdf que no empieza como PDF no se acepta como texto
    expect(() => detectKnowledgeFormat({ filename: "x.pdf", mime: "application/pdf", bytes: utf8("hola") })).toThrow(/formato no soportado/);
  });

  it("zip va a docx; texto por tipo o extensión; lo demás se rechaza", () => {
    expect(detectKnowledgeFormat({ filename: "a.docx", bytes: fixture("politicas.docx") })).toBe("docx");
    expect(detectKnowledgeFormat({ filename: "a.md", mime: "application/octet-stream", bytes: utf8("# hola") })).toBe("md");
    expect(detectKnowledgeFormat({ filename: "a.bin", mime: "text/html; charset=utf-8", bytes: utf8("<p>hola</p>") })).toBe("html");
    expect(() => detectKnowledgeFormat({ filename: "a.exe", mime: "application/octet-stream", bytes: utf8("MZ") })).toThrow(/formato no soportado/);
  });

  it("isSupportedUpload mira tipo y extensión", () => {
    expect(isSupportedUpload("carta.PDF", null)).toBe(true);
    expect(isSupportedUpload("x", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(true);
    expect(isSupportedUpload("notas.md", "")).toBe(true);
    expect(isSupportedUpload("foto.png", "image/png")).toBe(false);
  });
});

describe("extractText: texto, markdown y HTML", () => {
  it("txt y md: UTF-8, limpia controles y saltos", async () => {
    const text = await extractText("txt", utf8("Línea 1\r\n\r\n\r\n\r\nLínea 2\u0007 con ñ  \n"), "text/plain");
    expect(text).toBe("Línea 1\n\nLínea 2 con ñ");
    expect(await extractText("md", utf8("# Título\n\n- uno\n- dos"), "text/markdown")).toBe("# Título\n\n- uno\n- dos");
  });

  it("decodifica latin1 declarado o sin declarar", async () => {
    expect(await extractText("txt", Buffer.from("Café ñandú", "latin1"), "text/plain; charset=iso-8859-1")).toBe("Café ñandú");
    expect(await extractText("txt", Buffer.from("Café ñandú", "latin1"), "text/plain")).toBe("Café ñandú");
  });

  it("rechaza binarios (bytes NUL), vacíos y texto en blanco", async () => {
    expect((await reason(extractText("txt", new Uint8Array([72, 0, 105, 0, 0, 0]), "text/plain"))).message).toMatch(/no es de texto/);
    expect((await reason(extractText("txt", new Uint8Array(0)))).reason).toBe("knowledge_empty");
    expect((await reason(extractText("txt", utf8("  \n \n")))).reason).toBe("knowledge_empty");
  });

  it("un tipo que dice texto pero trae un PDF o un ZIP se rechaza", async () => {
    expect((await reason(extractText("txt", fixture("carta.pdf"), "text/plain"))).reason).toBe("knowledge_unsupported_type");
    expect((await reason(extractText("html", fixture("politicas.docx"), "text/html"))).reason).toBe("knowledge_unsupported_type");
  });

  it("HTML: quita script, style, nav, footer y formularios; conserva título y entidades", async () => {
    const html = `<!doctype html><html><head><title>Mi   Negocio &amp; Cía</title><style>.x{color:red}</style>
      <script>var secreto = "NO";</script></head><body>
      <header><a href="/">Inicio</a></header><nav><a href="/m">MENÚ-NAV</a></nav>
      <main><h1>Bienvenidos</h1><p>Abrimos de lunes a sábado.<br>Estacionamiento &quot;gratis&quot;.</p>
      <ul><li>Uno</li><li>Dos</li></ul>
      <form><input name="email"><button>ENVIAR-FORM</button></form>
      <p>Texto que debe quedar con más de doscientos caracteres para que el contenido principal se use y no se caiga al cuerpo completo de la página web que se analiza aquí mismo, sin más rodeos.</p></main>
      <aside>PUBLICIDAD</aside><footer>PIE-DE-PAGINA</footer><noscript>activa JS</noscript></body></html>`;
    const doc = await extractDocument("html", utf8(html), "text/html; charset=utf-8");
    expect(doc.title).toBe("Mi Negocio & Cía");
    expect(doc.text.startsWith("Mi Negocio & Cía\n\n")).toBe(true);
    expect(doc.text).toContain("Bienvenidos");
    expect(doc.text).toContain("Abrimos de lunes a sábado.\nEstacionamiento \"gratis\".");
    expect(doc.text).toContain("Uno\nDos");
    for (const gone of ["secreto", "color:red", "MENÚ-NAV", "ENVIAR-FORM", "PUBLICIDAD", "PIE-DE-PAGINA", "activa JS", "Inicio"]) {
      expect(doc.text).not.toContain(gone);
    }
  });

  it("HTML sin <main> usa el cuerpo; sin texto es 'empty'", async () => {
    expect(await extractText("html", utf8("<html><body><p>Hola</p><p>mundo</p></body></html>"))).toBe("Hola\nmundo");
    expect((await reason(extractText("html", utf8("<html><body><script>x()</script></body></html>")))).reason).toBe("knowledge_empty");
  });

  it("HTML con juego de caracteres declarado en <meta>", async () => {
    const bytes = Buffer.from('<html><head><meta charset="iso-8859-1"></head><body><p>Dirección: Avenida Ñuñoa</p></body></html>', "latin1");
    expect(await extractText("html", bytes, "text/html")).toBe("Dirección: Avenida Ñuñoa");
  });

  it("topes: HTML de más de 2 MB y texto de más de 400.000 caracteres", async () => {
    expect((await reason(extractText("html", new Uint8Array(2 * 1024 * 1024 + 1).fill(97)))).reason).toBe("knowledge_too_large");
    expect((await reason(extractText("txt", utf8("a".repeat(400_001))))).reason).toBe("knowledge_too_large");
    expect((await reason(extractText("pdf", new Uint8Array(10 * 1024 * 1024 + 1)))).reason).toBe("knowledge_too_large");
  });

  it("cleanText", () => {
    expect(cleanText("a​b c\r\n\r\n\r\n\r\nd \t\ne\u0007")).toBe("ab c\n\nd\ne");
  });
});

describe("extractText: PDF y Word (en worker aislado)", () => {
  it("PDF con texto", async () => {
    const text = await extractText("pdf", fixture("carta.pdf"), "application/pdf");
    expect(text).toContain("Carta de la Trattoria Demo");
    expect(text).toContain("Horario: lunes a sabado de 12 a 23 horas.");
  });

  it("PDF sin texto (imagen escaneada)", async () => {
    const e = await reason(extractText("pdf", fixture("sin-texto.pdf")));
    expect(e).toEqual({ reason: "knowledge_empty", message: "no tiene texto (¿es una imagen escaneada?)" });
  });

  it("PDF protegido con contraseña", async () => {
    const e = await reason(extractText("pdf", fixture("protegido.pdf")));
    expect(e.message).toBe("el PDF está protegido con contraseña");
  });

  it("PDF dañado y bytes que no son PDF", async () => {
    expect((await reason(extractText("pdf", fixture("roto.pdf")))).message).toBe("el archivo no se pudo leer");
    expect((await reason(extractText("pdf", utf8("esto no es un pdf")))).message).toBe("el archivo no es un PDF");
  });

  it("Word (.docx)", async () => {
    const text = await extractText("docx", fixture("politicas.docx"));
    expect(text).toBe("Política de cancelación\n\nSe puede cancelar hasta 24 horas antes sin costo.");
  });

  it("un ZIP que no es Word, o un docx dañado, se rechaza antes de llegar a mammoth", async () => {
    expect((await reason(extractText("docx", fixture("no-es-word.zip")))).message).toMatch(/no es un documento de Word/);
    const cut = fixture("politicas.docx").subarray(0, 300);
    expect((await reason(extractText("docx", cut))).reason).toBe("knowledge_unsupported_type");
  });

  it("tamaños declarados falsos: el worker los comprueba contra los reales", async () => {
    // entrada deflate que declara 10 bytes pero que descomprime a mucho más
    const { deflateRawSync } = await import("node:zlib");
    const real = Buffer.from("a".repeat(100_000));
    const comp = deflateRawSync(real);
    const forged = makeZip([{ name: "word/document.xml", data: comp, method: 8, declaredUncompressed: 10_000, declaredCompressed: comp.length }]);
    const e = await reason(extractText("docx", forged));
    expect(e).toEqual({ reason: "knowledge_too_large", message: "el archivo es demasiado grande para procesarse" });
  });
});

describe("aislamiento del análisis (worker con tiempo y memoria acotados)", () => {
  it("un análisis que pasa del tiempo máximo se corta con un mensaje amable", async () => {
    const e = await reason(extractText("pdf", fixture("carta.pdf"), "application/pdf", { timeoutMs: 1 }));
    expect(e).toEqual({ reason: "knowledge_too_large", message: "el archivo tardó demasiado en leerse" });
  });

  // HTML patológico: 150.000 elementos anidados (sin tope tarda muchos segundos y come memoria)
  const nested = "<div>".repeat(150_000) + "texto" + "</div>".repeat(150_000);

  it("un HTML patológico se corta por tiempo y el proceso sigue libre", async () => {
    const t0 = Date.now();
    const e = await reason(extractText("html", utf8(nested), "text/html", { timeoutMs: 1500 }));
    expect(e.message).toBe("el archivo tardó demasiado en leerse");
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("un análisis que pasa del tope de memoria se corta", async () => {
    const e = await reason(extractText("html", utf8(nested), "text/html", { memoryMb: 8, timeoutMs: 20_000 }));
    expect(e).toEqual({ reason: "knowledge_too_large", message: "el archivo es demasiado grande para procesarse" });
  });

  it("después de cortar uno, el siguiente análisis funciona", async () => {
    await reason(extractText("pdf", fixture("carta.pdf"), "application/pdf", { timeoutMs: 1 }));
    expect(await extractText("docx", fixture("politicas.docx"))).toContain("Política");
  });
});

// El worker usa código en una cadena (eval) y rutas resueltas desde el módulo: tiene que funcionar igual
// desde el JavaScript compilado de dist/ (producción) y con otro directorio de trabajo.
const distEntry = join(import.meta.dirname, "..", "dist", "knowledge", "extract.js");
describe.skipIf(!existsSync(distEntry))("el worker desde dist/ (JavaScript compilado)", () => {
  it("lee PDF, Word y HTML con otro directorio de trabajo y corta por tiempo", async () => {
    const script = `
      const { extractText } = await import(${JSON.stringify(pathToFileURL(distEntry).href)});
      const fs = await import("node:fs");
      const dir = ${JSON.stringify(join(import.meta.dirname, "fixtures"))};
      const out = {
        pdf: await extractText("pdf", fs.readFileSync(dir + "/carta.pdf")),
        docx: await extractText("docx", fs.readFileSync(dir + "/politicas.docx")),
        html: await extractText("html", Buffer.from("<html><body><nav>menu</nav><p>Hola desde dist</p></body></html>")),
      };
      try { await extractText("pdf", fs.readFileSync(dir + "/carta.pdf"), null, { timeoutMs: 1 }); } catch (e) { out.timeout = e.message; }
      console.log(JSON.stringify(out));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: tmpdir(), timeout: 60_000 });
    const out = JSON.parse(stdout.trim().split("\n").pop()!);
    expect(out.pdf).toContain("Carta de la Trattoria Demo");
    expect(out.docx).toContain("Política de cancelación");
    expect(out.html).toBe("Hola desde dist");
    expect(out.timeout).toBe("el archivo tardó demasiado en leerse");
  });
});
