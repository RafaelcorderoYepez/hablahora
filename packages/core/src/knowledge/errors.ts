import type { ErrorReason } from "@hablahora/contracts";

/** Motivos que puede tener un fallo al leer una fuente (un subconjunto de ErrorReason). */
export type KnowledgeReason = Extract<
  ErrorReason,
  "knowledge_too_large" | "knowledge_unsupported_type" | "knowledge_url_blocked" | "knowledge_fetch_failed" | "knowledge_empty" | "knowledge_not_found"
>;

/**
 * Error al procesar una fuente. `message` está escrito para el negocio (español, sin detalles
 * internos ni direcciones): es lo que se guarda en `knowledge_sources.error`.
 */
export class KnowledgeError extends Error {
  constructor(
    public reason: KnowledgeReason,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeError";
  }
}
