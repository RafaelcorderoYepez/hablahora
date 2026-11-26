// Normalización para buscar: la misma función se aplica al texto indexado y a la pregunta,
// así "menú", "MENU" y "menu" son lo mismo y la ñ queda como n en los dos lados.

/** Minúsculas, sin acentos (NFD sin marcas combinantes) y con los espacios colapsados. */
export function normalizeForSearch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lo que se indexa en `norm`: lo anterior y, además, todo lo que no sea letra o dígito pasa a espacio.
 * Así "info@sitio.cl" o "check-in" se parten en palabras, igual que las de la pregunta (`searchTerms`).
 */
export function normalizeForIndex(text: string): string {
  return normalizeForSearch(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export const MAX_SEARCH_TERMS = 12;

/**
 * Términos de una pregunta: letras y dígitos (ya normalizados), de 2 caracteres o más, sin repetir y
 * hasta 12. No quita palabras vacías: Postgres las descarta según el diccionario de cada idioma.
 * Es lo único que llega a la consulta de búsqueda, así que nada de la pregunta puede ser un operador.
 */
export function searchTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const token of normalizeForIndex(query).split(" ")) {
    if (token.length >= 2 && token.length <= 60) seen.add(token);
    if (seen.size >= MAX_SEARCH_TERMS) break;
  }
  return [...seen];
}
