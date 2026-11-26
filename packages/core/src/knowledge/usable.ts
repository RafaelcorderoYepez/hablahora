/**
 * Qué fuentes sirven para responder: las listas y, de un enlace que ya se había leído bien, la última
 * lectura buena aunque la siguiente haya fallado o esté en curso (conserva sus fragmentos, `chunk_count > 0`).
 * Un archivo o un texto que falló nunca llega a tener fragmentos, y un enlace nuevo que falla, tampoco.
 * Es un fragmento de SQL sin parámetros: `alias` es el de la tabla knowledge_sources en la consulta.
 */
export const usableSourceSql = (alias = "knowledge_sources"): string =>
  `(${alias}.status = 'ready' OR (${alias}.kind = 'link' AND ${alias}.chunk_count > 0 AND ${alias}.status IN ('failed', 'processing')))`;
