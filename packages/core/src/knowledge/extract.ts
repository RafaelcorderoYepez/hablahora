import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { MAX_KNOWLEDGE_CHARS, MAX_KNOWLEDGE_FILE_BYTES, MAX_KNOWLEDGE_HTML_BYTES } from "@hablahora/contracts";
import { KnowledgeError } from "./errors.js";
import { assertDocx, looksLikeZip, readZipEntries, type ZipEntry } from "./zip.js";

// Extracción de texto de PDF, Word (.docx), HTML y texto plano. El formato se verifica por sus
// primeros bytes (nunca solo por el content-type) y el análisis de PDF, Word y HTML corre en un
// worker aislado con memoria acotada y tiempo máximo: un archivo hostil no puede congelar ni agotar
// el único proceso de la API.

export type ExtractKind = "pdf" | "docx" | "html" | "txt" | "md";

export interface ExtractOptions {
  /** tiempo máximo del análisis (por defecto 30 s) */
  timeoutMs?: number;
  /** tope de memoria del worker, en MB (por defecto 256) */
  memoryMb?: number;
}

export interface ExtractedDocument {
  text: string;
  /** solo HTML: el <title> de la página */
  title?: string;
}

export const DEFAULT_PARSE_TIMEOUT_MS = 30_000;
export const DEFAULT_PARSE_MEMORY_MB = 256;

const unsupported = (msg = "formato no soportado") => new KnowledgeError("knowledge_unsupported_type", msg);
const unreadable = () => new KnowledgeError("knowledge_unsupported_type", "el archivo no se pudo leer");

// ---------- Formato ----------

const isPdf = (b: Uint8Array) => b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;

const TEXT_EXT: Record<string, ExtractKind> = {
  txt: "txt",
  text: "txt",
  csv: "txt",
  md: "md",
  markdown: "md",
  html: "html",
  htm: "html",
  xhtml: "html",
};
const TEXT_MIME: Record<string, ExtractKind> = {
  "text/plain": "txt",
  "text/csv": "txt",
  "text/markdown": "md",
  "text/x-markdown": "md",
  "text/html": "html",
  "application/xhtml+xml": "html",
};
export const mimeEssence = (mime: string | null | undefined) => (mime ?? "").split(";")[0].trim().toLowerCase();

/**
 * Qué es un archivo. Los primeros bytes mandan para PDF y Word (el contenido real, no el nombre ni
 * el content-type); el texto se reparte entre txt, md y html por el tipo o la extensión.
 */
export function detectKnowledgeFormat(input: { filename?: string | null; mime?: string | null; bytes: Uint8Array }): ExtractKind {
  const { bytes } = input;
  if (isPdf(bytes)) return "pdf";
  if (looksLikeZip(bytes)) return "docx"; // se confirma al leer el ZIP (debe traer word/document.xml)
  const ext = (input.filename ?? "").toLowerCase().split(".").pop() ?? "";
  const kind = TEXT_MIME[mimeEssence(input.mime)] ?? TEXT_EXT[ext];
  if (!kind) throw unsupported();
  return kind;
}

/** ¿Pasa por tipo y extensión como algo que sabemos leer? (antes de tener los bytes) */
export function isSupportedUpload(filename: string | null | undefined, mime: string | null | undefined): boolean {
  const m = mimeEssence(mime);
  const ext = (filename ?? "").toLowerCase().split(".").pop() ?? "";
  if (m === "application/pdf" || ext === "pdf") return true;
  if (m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || ext === "docx") return true;
  return m in TEXT_MIME || ext in TEXT_EXT;
}

/** Decodifica texto: UTF-8 estricto; si no lo es, el juego declarado o windows-1252. Rechaza binarios (bytes NUL). */
function decodeText(bytes: Uint8Array, mime: string | null | undefined, sniffMeta: boolean): string {
  if (bytes.subarray(0, 8192).includes(0)) throw unsupported("el archivo no es de texto");
  let label: string | null = /charset\s*=\s*["']?([\w:.-]+)/i.exec(mime ?? "")?.[1] ?? null;
  if (!label && sniffMeta) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    label = /<meta[^>]+charset\s*=\s*["']?([\w:.-]+)/i.exec(head)?.[1] ?? null;
  }
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (label && !bom) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      /* juego de caracteres desconocido: se intenta UTF-8 */
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Texto limpio: sin NUL ni controles, saltos de línea unificados, sin espacios al final y sin líneas en blanco de más. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/ /g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​﻿]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------- Worker aislado ----------

// Código CommonJS del worker (eval): funciona igual desde el TypeScript de los tests y desde dist/.
// Las rutas de las librerías las resuelve el hilo principal y llegan en workerData.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const zlib = require("node:zlib");

function failure(e) {
  const name = (e && e.name) || "";
  const msg = String((e && e.message) || "");
  if (name === "PasswordException" || /password|encrypted/i.test(msg)) return "password";
  if (e && e.code === "ERR_BUFFER_TOO_LARGE") return "too_large";
  return "unreadable";
}

// Los tamaños declarados en el ZIP se comprueban contra los reales: sin esto un ZIP podría
// declarar poco y descomprimir muchísimo.
function verifyZip(bytes, entries) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const e of entries) {
    if (dv.getUint32(e.localOffset, true) !== 0x04034b50) throw Object.assign(new Error("zip"), { name: "ZipError" });
    const start = e.localOffset + 30 + dv.getUint16(e.localOffset + 26, true) + dv.getUint16(e.localOffset + 28, true);
    const data = bytes.subarray(start, start + e.compressedSize);
    if (e.method === 0) continue;
    const out = zlib.inflateRawSync(data, { maxOutputLength: e.uncompressedSize + 1 });
    if (out.length !== e.uncompressedSize) throw Object.assign(new Error("zip"), { name: "ZipError" });
  }
}

const BLOCKS = "p,div,section,article,main,li,ul,ol,tr,table,h1,h2,h3,h4,h5,h6,blockquote,pre,dt,dd,figcaption,address";

(async () => {
  const { kind, bytes, html, paths, entries } = workerData;
  if (kind === "pdf") {
    const unpdf = await import(paths.unpdf);
    const pdf = await unpdf.getDocumentProxy(new Uint8Array(bytes));
    const { text } = await unpdf.extractText(pdf, { mergePages: true });
    return { text };
  }
  if (kind === "docx") {
    verifyZip(bytes, entries);
    const mammoth = (await import(paths.mammoth)).default;
    const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    return { text: value };
  }
  if (kind === "html") {
    const cheerio = await import(paths.cheerio);
    const $ = cheerio.load(html);
    $("script,style,noscript,nav,footer,aside,form,iframe,svg,canvas,template,select,button,[hidden],body > header").remove();
    const title = $("title").first().text().replace(/\s+/g, " ").trim();
    $("br").replaceWith("\n");
    $(BLOCKS).each((_, el) => { $(el).append("\n"); });
    let root = $("main").first();
    if (!root.length || root.text().trim().length < 200) root = $("article").first();
    if (!root.length || root.text().trim().length < 200) root = $("body").first();
    const body = (root.length ? root : $.root()).text();
    const lines = body.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
    return { text: (title ? title + "\n\n" : "") + lines.join("\n"), title };
  }
  throw new Error("kind");
})().then(
  (r) => parentPort.postMessage({ ok: true, text: r.text, title: r.title || undefined }),
  (e) => parentPort.postMessage({ ok: false, code: failure(e) }),
);
`;

const require_ = createRequire(import.meta.url);
let cachedPaths: { unpdf: string; mammoth: string; cheerio: string } | null = null;
/** Rutas absolutas de las librerías, resueltas aquí (no en el worker) para que sirvan igual en tests y en dist/. */
function libraryPaths() {
  cachedPaths ??= {
    unpdf: pathToFileURL(require_.resolve("unpdf")).href,
    mammoth: pathToFileURL(require_.resolve("mammoth")).href,
    cheerio: pathToFileURL(require_.resolve("cheerio")).href,
  };
  return cachedPaths;
}

interface WorkerJob {
  kind: "pdf" | "docx" | "html";
  bytes?: Uint8Array;
  html?: string;
  entries?: ZipEntry[];
}

function runInWorker(job: WorkerJob, opts: ExtractOptions): Promise<ExtractedDocument> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
  const memoryMb = opts.memoryMb ?? DEFAULT_PARSE_MEMORY_MB;
  const tooSlow = () => new KnowledgeError("knowledge_too_large", "el archivo tardó demasiado en leerse");
  const tooBig = () => new KnowledgeError("knowledge_too_large", "el archivo es demasiado grande para procesarse");

  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { ...job, paths: libraryPaths() },
      resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      env: {}, // el análisis no ve las variables de entorno del servidor
      stdout: true, // lo que imprima el worker no sale por la consola del servidor
      stderr: true,
      execArgv: [],
    });
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(tooSlow())), timeoutMs);
    worker.once("message", (m: { ok: boolean; text?: string; title?: string; code?: string }) =>
      finish(() => {
        if (m.ok) return resolve({ text: m.text ?? "", title: m.title });
        if (m.code === "password") return reject(new KnowledgeError("knowledge_unsupported_type", "el PDF está protegido con contraseña"));
        if (m.code === "too_large") return reject(tooBig());
        reject(unreadable());
      }),
    );
    worker.once("error", (err: NodeJS.ErrnoException) =>
      finish(() => reject(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? tooBig() : unreadable())),
    );
    worker.once("exit", () => finish(() => reject(unreadable())));
  });
}

// ---------- Extracción ----------

/** Extrae el texto (y el título, si es HTML) ya limpio. Lanza KnowledgeError con un mensaje para el negocio. */
export async function extractDocument(
  kind: ExtractKind,
  bytes: Uint8Array,
  mime?: string | null,
  opts: ExtractOptions = {},
): Promise<ExtractedDocument> {
  if (bytes.length === 0) throw new KnowledgeError("knowledge_empty", "el archivo está vacío");
  if (bytes.length > MAX_KNOWLEDGE_FILE_BYTES) {
    throw new KnowledgeError("knowledge_too_large", "el archivo es demasiado grande (máximo 10 MB)");
  }

  let doc: ExtractedDocument;
  if (kind === "pdf") {
    if (!isPdf(bytes)) throw unsupported("el archivo no es un PDF");
    doc = await runInWorker({ kind: "pdf", bytes }, opts);
  } else if (kind === "docx") {
    const entries = readZipEntries(bytes); // lanza si no es un ZIP sano
    assertDocx(entries);
    doc = await runInWorker({ kind: "docx", bytes, entries }, opts);
  } else {
    if (isPdf(bytes) || looksLikeZip(bytes)) throw unsupported("el contenido no coincide con el tipo de archivo");
    if (kind === "html") {
      if (bytes.length > MAX_KNOWLEDGE_HTML_BYTES) throw new KnowledgeError("knowledge_too_large", "la página es demasiado grande (máximo 2 MB)");
      doc = await runInWorker({ kind: "html", html: decodeText(bytes, mime, true) }, opts);
    } else {
      doc = { text: decodeText(bytes, mime, false) };
    }
  }

  const text = cleanText(doc.text);
  if (text.length > MAX_KNOWLEDGE_CHARS) {
    throw new KnowledgeError("knowledge_too_large", "el texto es demasiado largo (máximo 400.000 caracteres)");
  }
  if (!text) {
    throw new KnowledgeError(
      "knowledge_empty",
      kind === "pdf" ? "no tiene texto (¿es una imagen escaneada?)" : "no tiene texto que se pueda leer",
    );
  }
  return { text, title: doc.title };
}

/** Igual que extractDocument, pero solo devuelve el texto. */
export async function extractText(kind: ExtractKind, bytes: Uint8Array, mime?: string | null, opts: ExtractOptions = {}): Promise<string> {
  return (await extractDocument(kind, bytes, mime, opts)).text;
}
