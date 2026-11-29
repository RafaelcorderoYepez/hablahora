import { verifySignature } from "../whatsapp/webhook.js";
import { splitByChars, type ChannelAccount, type ChannelAdapter, type ChannelInboundMessage } from "./adapter.js";
import { ChannelApiError, classifyError } from "./instagram-adapter.js";
import { META_GRAPH_FACEBOOK_BASE } from "./meta-bases.js";

/**
 * Messenger (páginas de Facebook) sobre el adaptador común. Hechos de la documentación de Meta (revisarlos de nuevo
 * antes de pedir la revisión de la app):
 *
 * - Webhook: `object: "page"`, `entry[].id` = id de la PÁGINA, `entry[].messaging[]` con
 *   `{ sender: { id: PSID }, recipient: { id: id de la página }, timestamp (ms), message: { mid, text, is_echo?,
 *   attachments?, quick_reply? }, postback?, delivery?, read?, reaction?, referral? }`. Firma `X-Hub-Signature-256` =
 *   HMAC-SHA256 del cuerpo crudo con el App Secret, y verificación inicial por GET (`hub.mode`, `hub.verify_token`,
 *   `hub.challenge`): igual que WhatsApp e Instagram. El campo a suscribir en la página es `messages`.
 * - Envío: `POST https://graph.facebook.com/{version}/{page-id}/messages` con `Authorization: Bearer <token de la
 *   página>` y el cuerpo `{ recipient: { id: PSID }, messaging_type: "RESPONSE", message: { text } }`.
 * - El texto es UTF-8 y de MENOS de 2000 caracteres (no bytes, a diferencia de Instagram): se parte en trozos de a lo
 *   más 1900 con un margen conservador.
 * - Solo se puede responder hasta 24 h después del último mensaje del cliente. La etiqueta Human Agent (7 días) NO está
 *   implementada: pasadas las 24 h el equipo no puede responder (`reply_window_expired`) y el agente nunca escribe primero.
 * - Errores de token: HTTP 400/401 con OAuthException código 190 (subcódigos 458/459/460/463/467: app desautorizada,
 *   sesión o contraseña cambiada, vencido, inválido). Fuera de la ventana: código 10, subcódigo 2018278.
 * - El token de página que sale de un token de usuario de larga duración no tiene vencimiento conocido: la conexión
 *   `messenger` guarda `token_expires_at` NULL y no hay renovación (solo se avisa si Meta lo rechaza).
 * - Los ecos (`is_echo` o `sender.id` = la página) no son mensajes del cliente. Entregas, lecturas, reacciones,
 *   postbacks y referidos no son mensajes: se ignoran.
 *
 * El análisis es defensivo: una forma desconocida se ignora o se marca "no soportada"; nunca lanza.
 */

/** Tope por mensaje (Messenger acepta menos de 2000 caracteres; margen conservador). */
export const MESSENGER_MAX_CHARS = 1900;

/** Textos fijos que quedan en `channel_connections.last_error` (nunca texto de Meta). */
export const MESSENGER_LAST_ERRORS = {
  tokenExpired: "El acceso de Messenger venció: vuelve a conectar la página",
  tokenRejected: "Messenger rechazó el acceso de la página: vuelve a conectar Messenger",
} as const;

/** Tipos de adjunto que se reconocen; cualquier otro se guarda como "archivo" (el valor llega al historial del agente). */
const ATTACHMENT_TYPES = new Set(["image", "video", "audio", "file", "location", "fallback", "template", "sticker", "share"]);
const safeAttachmentType = (v: unknown): string => (typeof v === "string" && v.length <= 32 && ATTACHMENT_TYPES.has(v) ? v : "archivo");

/** Un mensaje de texto de un cliente no pasa de esto (Meta manda ≤ 2000 caracteres; es un tope de seguridad). */
const MAX_INBOUND_CHARS = 2000;

type Headers = Record<string, string | string[] | undefined>;

export interface MessengerAdapterOptions {
  /** App Secret de la app de Meta (firma de los webhooks) */
  appSecret: string;
  /** versión de la Graph API, p. ej. "v23.0" */
  graphVersion?: string;
  /** base de la Graph API (por defecto graph.facebook.com) */
  graphBase?: string;
  fetchImpl?: typeof fetch;
  /** tiempo máximo de cada envío (ms) */
  timeoutMs?: number;
  /**
   * Meta rechazó el token de la página: quien conecta las cuentas marca la conexión (vencida o con error). `detail` es un
   * texto FIJO (nunca el de Meta); el estado HTTP y los códigos van en `info`, solo para el log del servidor.
   */
  onTokenProblem?: (accountId: string, status: "expired" | "error", detail: string, info: ChannelApiError["info"]) => Promise<void> | void;
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const asRecord = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
const asId = (v: unknown): string | null => {
  if (typeof v === "string" && v.length > 0 && v.length <= 200) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
};

export class MessengerAdapter implements ChannelAdapter {
  readonly provider = "messenger" as const;
  /** Messenger no da teléfono (el cliente es un PSID): el contacto se pide en la conversación y queda sin verificar */
  readonly hasPhone = false;
  readonly replyWindowHours = 24;

  private version: string;
  private base: string;
  private timeoutMs: number;

  constructor(private opts: MessengerAdapterOptions) {
    this.version = opts.graphVersion ?? "v23.0";
    this.base = (opts.graphBase ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  split(text: string): string[] {
    return splitByChars(text, MESSENGER_MAX_CHARS);
  }

  verifySignature(rawBody: Buffer, headers: Headers): boolean {
    return !!this.opts.appSecret && verifySignature(rawBody, first(headers["x-hub-signature-256"]), this.opts.appSecret);
  }

  parseWebhook(rawBody: Buffer): ChannelInboundMessage[] {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return [];
    }
    const root = asRecord(body);
    if (!root || root.object !== "page" || !Array.isArray(root.entry)) return [];
    const out: ChannelInboundMessage[] = [];
    for (const rawEntry of root.entry) {
      const entry = asRecord(rawEntry);
      if (!entry || !Array.isArray(entry.messaging)) continue; // comentarios, feed y otros campos: fuera de esta versión
      const entryId = asId(entry.id);
      for (const rawEvent of entry.messaging) {
        try {
          const m = this.parseEvent(rawEvent, entryId);
          if (m) out.push(m);
        } catch {
          // una forma inesperada se ignora; el resto del lote sigue
        }
      }
    }
    return out;
  }

  private parseEvent(rawEvent: unknown, entryId: string | null): ChannelInboundMessage | null {
    const event = asRecord(rawEvent);
    const message = asRecord(event?.message);
    if (!event || !message) return null; // entregas, lecturas, reacciones, postbacks, referidos...
    const senderId = asId(asRecord(event.sender)?.id);
    const accountId = entryId ?? asId(asRecord(event.recipient)?.id);
    const mid = asId(message.mid);
    if (!senderId || !accountId || !mid) return null;
    // eco: lo escribió la propia página (el negocio u otra herramienta), no el cliente
    if (message.is_echo === true || senderId === accountId) return null;
    if (message.is_deleted === true) return null;

    const ts = Number(event.timestamp);
    const timestamp = Number.isFinite(ts) && ts > 0 ? new Date(ts) : new Date();
    // el texto de una respuesta rápida llega en `message.text` (y la carga en `quick_reply.payload`, que no se usa)
    const typed = typeof message.text === "string" ? message.text.trim().slice(0, MAX_INBOUND_CHARS) : "";
    const base = { providerMessageId: mid, accountId, senderId, timestamp };
    if (typed) return { ...base, kind: "text", text: typed, originalType: "text" };
    // sin texto: audio, imagen, video, archivo, ubicación, sticker...
    const attachments = (Array.isArray(message.attachments) ? message.attachments : []).map((a) => asRecord(a)).filter((a) => a);
    return { ...base, kind: "unsupported", originalType: attachments.length ? safeAttachmentType(attachments[0]!.type) : "unknown" };
  }

  async send(account: ChannelAccount, recipientId: string, text: string): Promise<void> {
    if (!account.token) throw new Error("La página de Messenger no tiene token para enviar");
    const url = `${this.base}/${this.version}/${encodeURIComponent(account.id)}/messages`;
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${account.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ recipient: { id: recipientId }, messaging_type: "RESPONSE", message: { text } }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error", // la petición lleva el token: jamás se sigue una redirección
      });
    } catch (err) {
      // red, tiempo agotado: transitorio (el token no tiene la culpa)
      throw new ChannelApiError(`Messenger API: sin respuesta (${err instanceof Error ? err.name : "error"})`, {
        httpStatus: 0,
        tokenProblem: false,
        expired: false,
        transient: true,
      });
    }
    if (res.ok) return;
    const detail = await res.text().catch(() => "");
    const error = classifyError(res.status, detail, { label: "Messenger API", windowSubcodes: [2018278, 2534022] });
    if (error.info.tokenProblem && this.opts.onTokenProblem) {
      try {
        const expired = error.info.expired;
        await this.opts.onTokenProblem(account.id, expired ? "expired" : "error", expired ? MESSENGER_LAST_ERRORS.tokenExpired : MESSENGER_LAST_ERRORS.tokenRejected, error.info);
      } catch {
        // no tapar el error original
      }
    }
    throw error;
  }
}
