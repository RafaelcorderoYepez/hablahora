/** Ayudas de análisis defensivo compartidas por los adaptadores de Meta (Instagram y Messenger). */

type Headers = Record<string, string | string[] | undefined>;

export const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
export const asRecord = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
export const asId = (v: unknown): string | null => {
  if (typeof v === "string" && v.length > 0 && v.length <= 200) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
};

/** Un mensaje de texto de un cliente no pasa de esto (tope de seguridad; Meta manda menos). */
export const MAX_INBOUND_CHARS = 2000;

/** Un tipo de adjunto reconocido pasa tal cual; cualquier otro se guarda como "archivo" (el valor llega al historial del agente). */
export const safeAttachmentType = (v: unknown, known: ReadonlySet<string>): string => (typeof v === "string" && v.length <= 32 && known.has(v) ? v : "archivo");

export type { Headers };
