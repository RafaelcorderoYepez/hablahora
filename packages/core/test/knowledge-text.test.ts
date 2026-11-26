import { describe, expect, it } from "vitest";
import { chunkText } from "../src/knowledge/chunk.js";
import { normalizeForIndex, normalizeForSearch, searchTerms } from "../src/knowledge/normalize.js";

describe("normalizeForSearch / searchTerms", () => {
  it("quita acentos, pasa a minúsculas y colapsa espacios", () => {
    expect(normalizeForSearch("  Menú   DEL\tDía\n")).toBe("menu del dia");
    expect(normalizeForSearch("Piñata")).toBe("pinata");
    expect(normalizeForSearch("PIÑATA")).toBe(normalizeForSearch("pinata"));
    expect(normalizeForSearch("")).toBe("");
  });

  it("normalizeForIndex parte correos, guiones y precios en palabras", () => {
    expect(normalizeForIndex("Escríbenos a Info@Sitio.cl (check-in: 15:00)")).toBe("escribenos a info sitio cl check in 15 00");
  });

  it("searchTerms: letras y dígitos, 2+ caracteres, sin repetir, hasta 12", () => {
    expect(searchTerms("¿Tienen estacionamiento? Estacionamiento!")).toEqual(["tienen", "estacionamiento"]);
    expect(searchTerms("a b cd")).toEqual(["cd"]);
    expect(searchTerms("   ")).toEqual([]);
    expect(searchTerms("")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => `palabra${i}`).join(" ");
    expect(searchTerms(many)).toHaveLength(12);
  });

  it("searchTerms no deja pasar operadores de tsquery", () => {
    expect(searchTerms("' | & ! ( ) :* <-> \\ \"; DROP TABLE x;--")).toEqual(["drop", "table"]);
    for (const t of searchTerms("a' | b:* & !c (d) <2>")) expect(t).toMatch(/^[\p{L}\p{N}]+$/u);
  });

  it("searchTerms: ñ y acentos iguales a los del texto indexado", () => {
    expect(searchTerms("niño ÑANDÚ")).toEqual(["nino", "nandu"]);
  });
});

/** Reconstruye el original a partir de los fragmentos (como getText). */
function rebuild(text: string, chunks: ReturnType<typeof chunkText>): string {
  let out = "";
  for (const c of chunks) {
    expect(text.slice(c.start, c.start + c.text.length)).toBe(c.text);
    if (c.start > out.length) throw new Error("hueco entre fragmentos");
    out += c.text.slice(out.length - c.start);
  }
  return out;
}

describe("chunkText", () => {
  it("texto vacío o en blanco: sin fragmentos", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("  \n\n ")).toEqual([]);
  });

  it("texto corto: un solo fragmento", () => {
    expect(chunkText("Hola mundo")).toEqual([{ position: 0, start: 0, text: "Hola mundo" }]);
  });

  it("corta en párrafo cuando puede", () => {
    const p1 = "a".repeat(500);
    const p2 = "b".repeat(500);
    const chunks = chunkText(`${p1}\n\n${p2}`, { size: 800, overlap: 0 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].text).toBe(`${p1}\n\n`);
    expect(rebuild(`${p1}\n\n${p2}`, chunks)).toBe(`${p1}\n\n${p2}`);
  });

  it("corta en oración y deja solape, sin pasar del tamaño", () => {
    const text = Array.from({ length: 60 }, (_, i) => `Esta es la oración número ${i}.`).join(" ");
    const chunks = chunkText(text, { size: 300, overlap: 60 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(300);
    expect(chunks[0].text.trimEnd().endsWith(".")).toBe(true);
    // hay solape real entre vecinos
    expect(chunks[1].start).toBeLessThan(chunks[0].start + chunks[0].text.length);
    expect(rebuild(text, chunks)).toBe(text);
    expect(chunks.map((c) => c.position)).toEqual(chunks.map((_, i) => i));
  });

  it("texto largo sin espacios ni cortes: corte duro y siempre avanza", () => {
    const text = "x".repeat(10_000);
    const chunks = chunkText(text, { size: 800, overlap: 100 });
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(800);
    expect(rebuild(text, chunks)).toBe(text);
    expect(chunks.length).toBeLessThan(40);
  });

  it("texto enorme: termina rápido y cubre todo", () => {
    const text = "Palabra ".repeat(60_000); // ~480.000 caracteres
    const t0 = Date.now();
    const chunks = chunkText(text.trim());
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(rebuild(text.trim(), chunks)).toBe(text.trim());
  });

  it("unicode: no parte pares sustitutos (emoji)", () => {
    const text = "😀".repeat(2000);
    const chunks = chunkText(text, { size: 801, overlap: 101 });
    for (const c of chunks) {
      expect(c.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
    expect(rebuild(text, chunks)).toBe(text);
  });

  it("acentos y ñ se conservan tal cual", () => {
    const text = "El niño comió piñas en la pastelería. ".repeat(100);
    const chunks = chunkText(text.trim(), { size: 200, overlap: 20 });
    expect(rebuild(text.trim(), chunks)).toBe(text.trim());
  });

  it("parámetros extremos no cuelgan ni repiten", () => {
    const text = "palabra ".repeat(500);
    expect(chunkText(text, { size: 1, overlap: 1000 }).length).toBeGreaterThan(0);
    expect(chunkText(text, { size: 100, overlap: 100 }).length).toBeGreaterThan(0);
    expect(chunkText(text, { size: 100, overlap: 0 }).length).toBeGreaterThan(0);
  });
});
