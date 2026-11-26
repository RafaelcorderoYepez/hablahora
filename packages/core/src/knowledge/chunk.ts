import { KNOWLEDGE_CHUNK_OVERLAP, KNOWLEDGE_CHUNK_SIZE } from "@hablahora/contracts";

export interface TextChunk {
  position: number;
  /** el fragmento es exactamente `original.slice(start, start + text.length)` */
  start: number;
  text: string;
}

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r";

/** Fin del fragmento que empieza en `from`: párrafo, luego oración, luego palabra, y si no hay, corte duro. */
function breakPoint(text: string, from: number, size: number): number {
  const hardEnd = Math.min(from + size, text.length);
  if (hardEnd >= text.length) return text.length;
  const minEnd = from + Math.floor(size / 2); // no cortar demasiado pronto
  const window = text.slice(minEnd, hardEnd);

  const para = window.lastIndexOf("\n\n");
  if (para >= 0) return minEnd + para + 2;

  let sentence = -1;
  for (let i = window.length - 2; i >= 0; i--) {
    const c = window[i];
    if ((c === "." || c === "!" || c === "?" || c === "…" || c === "\n") && isSpace(window[i + 1])) {
      sentence = i + 1;
      break;
    }
  }
  if (sentence >= 0) return minEnd + sentence + 1;

  for (let i = window.length - 1; i >= 0; i--) {
    if (isSpace(window[i])) return minEnd + i + 1;
  }
  // sin espacios (texto muy largo sin cortes): corte duro, sin partir un par sustituto
  const code = text.charCodeAt(hardEnd - 1);
  return code >= 0xd800 && code <= 0xdbff && hardEnd - 1 > from ? hardEnd - 1 : hardEnd;
}

/**
 * Parte un texto en fragmentos de ~`size` caracteres con `overlap` de solape, cortando en párrafo u
 * oración cuando se puede. Siempre avanza, no pierde texto (los fragmentos cubren todo el original) y
 * ningún fragmento pasa de `size`. Pura: no toca la base.
 */
export function chunkText(
  text: string,
  opts: { size?: number; overlap?: number } = {},
): TextChunk[] {
  const size = Math.max(50, Math.floor(opts.size ?? KNOWLEDGE_CHUNK_SIZE));
  const overlap = Math.max(0, Math.min(Math.floor(opts.overlap ?? KNOWLEDGE_CHUNK_OVERLAP), Math.floor(size / 2)));
  const chunks: TextChunk[] = [];
  if (!text.trim()) return chunks;

  let start = 0;
  while (start < text.length) {
    const end = breakPoint(text, start, size);
    chunks.push({ position: chunks.length, start, text: text.slice(start, end) });
    if (end >= text.length) break;
    // el siguiente empieza `overlap` atrás, al comienzo de una palabra, y siempre más adelante que este
    let next = end - overlap;
    if (overlap > 0) {
      while (next < end && next > start && !isSpace(text[next - 1])) next++;
      if (next >= end) next = end - overlap;
    }
    start = Math.max(next, start + 1);
    if (overlap === 0) start = end;
    // no empezar en medio de un par sustituto
    const c = text.charCodeAt(start);
    if (c >= 0xdc00 && c <= 0xdfff) start++;
  }
  return chunks;
}
