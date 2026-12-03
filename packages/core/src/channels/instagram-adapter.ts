import { verifySignature } from "../whatsapp/webhook.js";
import { INSTAGRAM_LAST_ERRORS } from "./instagram-connect.js";
import { META_GRAPH_FACEBOOK_BASE } from "./meta-bases.js";
import { asId, asRecord, first, MAX_INBOUND_CHARS, safeAttachmentType, type Headers } from "./meta-parse.js";
import { splitByBytes, type ChannelAccount, type ChannelAdapter, type ChannelInboundMessage } from "./adapter.js";

/**
 * Instagram (mensajes directos) sobre el adaptador común, con "inicio de sesión unificado" (Unified Login). Hechos de la
 * documentación de Meta (revisarlos de nuevo antes de pedir la revisión de la app):
 *
 * - Envío: `POST https://graph.facebook.com/{version}/{ig-user-id}/messages` con `Authorization: Bearer <token>` y el
 *   cuerpo `{ recipient: { id: <IGSID> }, message: { text } }`. Los tokens de Unified Login no sirven en
 *   `graph.instagram.com`: la base por defecto es la de Facebook (configurable solo para tests).
 * - Se puede responder hasta 24 h después del último mensaje del cliente. La etiqueta Human Agent NO está implementada:
 *   pasadas las 24 h el equipo no puede responder (`reply_window_expired`) y el agente nunca escribe primero.
 * - Permisos de la configuración: `instagram_basic` e `instagram_manage_messages`.
 * - Webhook (a nivel de app, objeto `instagram`): `entry[].id` = id de la cuenta profesional, `entry[].messaging[]` con
 *   `{ sender: { id }, recipient: { id }, timestamp (ms), message: { mid, text, is_echo?, attachments?, reply_to? } }`.
 *   Firma `X-Hub-Signature-256` = HMAC-SHA256 del cuerpo crudo con el App Secret. La verificación inicial es un GET con
 *   `hub.mode`, `hub.verify_token` y `hub.challenge`.
 * - Los ecos (lo que envía la propia cuenta, `is_echo` o `sender.id` = la cuenta) no son mensajes del cliente.
 *
 * SIN VERIFICAR con Meta real (se confirma en la primera prueba): (1) el cuerpo exacto y los límites de `POST .../messages`
 * en Unified Login (se mantienen 1000 bytes UTF-8 por prudencia); (2) el código de error de la ventana de 24 h (se asume
 * código 10, subcódigo 2534022); (3) [resuelto: la prueba real de Meta usa
 * `entry[].changes[]` con `field: "messages"`; se aceptan las dos formas, y de otros campos solo se registra el NOMBRE]; (4) que la cuenta tenga su página de
 * Facebook vinculada y comparta ese permiso: si no, puede no recibir `messages`.
 *
 * El análisis es defensivo: una forma desconocida se ignora o se marca "no soportada"; nunca lanza.
 */

/** 1000 bytes UTF-8 por mensaje de Instagram. */
export const INSTAGRAM_MAX_BYTES = 1000;
export const INSTAGRAM_DEFAULT_BASE = META_GRAPH_FACEBOOK_BASE;

/** Tipos de adjunto que se reconocen; cualquier otro se guarda como "archivo" (el valor llega al historial del agente). */
const ATTACHMENT_TYPES = new Set(["image", "video", "audio", "file", "share", "story_mention", "ig_reel", "reel", "like_heart", "sticker", "location", "fallback", "template"]);
const attachmentType = (v: unknown): string => safeAttachmentType(v, ATTACHMENT_TYPES);

const STORY_REPLY_NOTE = "[respuesta a una historia] ";
const STORY_MENTION_NOTE = "[mención en una historia]";

/** Meta rechazó el envío. `tokenProblem`: el token del sitio ya no sirve; `transient`: reintentar más tarde puede funcionar. */
export class ChannelApiError extends Error {
  constructor(
    message: string,
    readonly info: {
      httpStatus: number;
      code?: number;
      subcode?: number;
      tokenProblem: boolean;
      expired: boolean;
      transient: boolean;
      /** fuera de la ventana de 24 h para responder (código 10, subcódigo 2534022) */
      outsideWindow?: boolean;
    },
  ) {
    super(message);
    this.name = "ChannelApiError";
  }
}

export interface InstagramAdapterOptions {
  /** App Secret de la app de Meta (firma de los webhooks) */
  appSecret: string;
  /** versión de la Graph API, p. ej. "v23.0" */
  graphVersion?: string;
  /** base de la Graph API (por defecto graph.facebook.com) */
  graphBase?: string;
  fetchImpl?: typeof fetch;
  /** registro de diagnóstico (solo nombres de campos de formas no reconocidas, nunca contenido de Meta) */
  log?: { info(message: string): void };
  /** tiempo máximo de cada envío (ms) */
  timeoutMs?: number;
  /**
   * El token del sitio fue rechazado por Meta: quien conecta las cuentas marca la conexión (vencida o con error)
   * para que la consola lo muestre. Un fallo aquí no tapa el error original. `detail` es un texto FIJO (nunca el de Meta:
   * se guarda y la consola lo muestra); el estado HTTP y los códigos de Meta van en `info`, solo para el log del servidor.
   */
  onTokenProblem?: (accountId: string, status: "expired" | "error", detail: string, info: ChannelApiError["info"]) => Promise<void> | void;
}

export class InstagramAdapter implements ChannelAdapter {
  readonly provider = "instagram" as const;
  /** Instagram no da teléfono: el contacto se pide en la conversación y queda sin verificar */
  readonly hasPhone = false;
  readonly replyWindowHours = 24;

  private version: string;
  private base: string;
  private timeoutMs: number;

  constructor(private opts: InstagramAdapterOptions) {
    this.version = opts.graphVersion ?? "v23.0";
    this.base = (opts.graphBase ?? INSTAGRAM_DEFAULT_BASE).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  split(text: string): string[] {
    return splitByBytes(text, INSTAGRAM_MAX_BYTES);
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
    if (!root || root.object !== "instagram" || !Array.isArray(root.entry)) return [];
    const out: ChannelInboundMessage[] = [];
    for (const rawEntry of root.entry) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const entryId = asId(entry.id);
      const items: unknown[] = [];
      if (Array.isArray(entry.messaging)) items.push(...entry.messaging);
      // Unified Login entrega los mensajes en `changes[]` (campo `messages`), con `value` con la forma de un item de `messaging`
      if (Array.isArray(entry.changes)) {
        const other: unknown[] = [];
        for (const c of entry.changes) {
          const f = asRecord(c)?.field;
          if (f === "messages" || f === "message_echoes") items.push(asRecord(c)?.value);
          else other.push(c);
        }
        if (other.length) this.noteUnrecognized(other);
      }
      for (const rawEvent of items) {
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

  /** Cambios que no son mensajes (comentarios, menciones...): se cuenta y se registra SOLO el nombre del campo (sin contenido) para diagnosticar. */
  unrecognizedChanges = 0;
  private noteUnrecognized(changes: unknown[]): void {
    this.unrecognizedChanges++;
    const fields = new Set<string>();
    for (const c of changes.slice(0, 50)) {
      const f = asRecord(c)?.field;
      if (typeof f === "string" && /^[a-z_]{1,40}$/.test(f)) fields.add(f);
      else fields.add("?");
    }
    try {
      this.opts.log?.info(`[instagram] changes ignorados (campos: ${[...fields].slice(0, 10).join(", ")})`);
    } catch {
      // el diagnóstico nunca rompe el webhook
    }
  }

  private parseEvent(rawEvent: unknown, entryId: string | null): ChannelInboundMessage | null {
    const event = asRecord(rawEvent);
    const message = asRecord(event?.message);
    if (!event || !message) return null; // lecturas, reacciones, postbacks, ediciones...
    const senderId = asId(asRecord(event.sender)?.id);
    const accountId = entryId ?? asId(asRecord(event.recipient)?.id);
    const mid = asId(message.mid);
    if (!senderId || !accountId || !mid) return null;
    // eco: lo escribió la propia cuenta (el negocio u otra herramienta), no el cliente
    if (message.is_echo === true || senderId === accountId) return null;
    if (message.is_deleted === true) return null;

    const ts = Number(event.timestamp); // número o texto numérico (changes lo manda como texto)
    const timestamp = Number.isFinite(ts) && ts > 0 ? new Date(ts) : new Date();
    const typed = typeof message.text === "string" ? message.text.trim().slice(0, MAX_INBOUND_CHARS) : "";
    const attachments = (Array.isArray(message.attachments) ? message.attachments : []).map((a) => asRecord(a)).filter((a) => a);
    const attachmentTypes = attachments.map((a) => attachmentType(a!.type));
    const storyReply = !!asRecord(asRecord(message.reply_to)?.story);
    const storyMention = attachmentTypes.includes("story_mention");

    const base = { providerMessageId: mid, accountId, senderId, timestamp };
    if (storyReply || storyMention) {
      // el texto del cliente (si lo hay) con una nota corta del contexto
      const note = storyReply ? STORY_REPLY_NOTE : STORY_MENTION_NOTE;
      const text = storyReply ? `${note}${typed}`.trim() : typed ? `${note} ${typed}` : note;
      return { ...base, kind: "text", text, originalType: storyReply ? "story_reply" : "story_mention" };
    }
    if (typed) return { ...base, kind: "text", text: typed, originalType: "text" };
    // sin texto y con adjuntos que son TODOS `template`: lo genera Instagram (p. ej. tras datos de contacto); un cliente no puede enviar plantillas.
    // Se ignora en silencio (sin mensaje guardado, sin aviso fijo, sin modelo). Con cualquier otro tipo de adjunto presente, se avisa como siempre.
    if (attachmentTypes.length > 0 && attachmentTypes.every((t) => t === "template")) return null;
    // sin texto: audio, imagen, video, archivo, publicación compartida, sticker...
    return { ...base, kind: "unsupported", originalType: attachmentTypes[0] ?? "unknown" };
  }

  async send(account: ChannelAccount, recipientId: string, text: string): Promise<void> {
    if (!account.token) throw new Error("La cuenta de Instagram no tiene token para enviar");
    const url = `${this.base}/${this.version}/${encodeURIComponent(account.id)}/messages`;
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${account.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ recipient: { id: recipientId }, message: { text } }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error", // la petición lleva el token: jamás se sigue una redirección
      });
    } catch (err) {
      // red, tiempo agotado: transitorio (el token no tiene la culpa)
      throw new ChannelApiError(`Instagram API: sin respuesta (${err instanceof Error ? err.name : "error"})`, {
        httpStatus: 0,
        tokenProblem: false,
        expired: false,
        transient: true,
      });
    }
    if (res.ok) return;
    const detail = await res.text().catch(() => "");
    // un error de permisos (p. ej. #200 por "Permitir acceso a los mensajes" apagado) falla ese envío sin sacar al sitio de servicio
    const error = classifyError(res.status, detail, { label: "Instagram API", windowSubcodes: [2534022], permissionIsTokenProblem: false });
    if (error.info.tokenProblem && this.opts.onTokenProblem) {
      try {
        const expired = error.info.expired;
        await this.opts.onTokenProblem(account.id, expired ? "expired" : "error", expired ? INSTAGRAM_LAST_ERRORS.tokenExpired : INSTAGRAM_LAST_ERRORS.tokenRejected, error.info);
      } catch {
        // no tapar el error original
      }
    }
    throw error;
  }
}

/**
 * Errores de la Graph API (`{ error: { code, error_subcode, message } }`):
 *  - token: HTTP 401, código 190 (token inválido o vencido; subcódigos 459/463/467 = vencido o sesión cerrada) o 102;
 *    permisos revocados (10, 200-299) también dejan la conexión en error;
 *  - transitorios: HTTP 429 y 5xx, y los códigos de límite de uso (4, 17, 32, 613) y 1/2 (fallo temporal de Meta);
 *  - con `permissionIsTokenProblem: false` (Messenger) los permisos (10, 200-299) NO tocan la conexión: un envío rechazado
 *    no debe dejar de enrutar toda la página; solo 401, 190 y 102 son problema de token;
 *  - el resto (p. ej. 100 parámetro inválido, 10 con subcódigo 2534022 = fuera de la ventana de 24 h) no
 *    reintenta ni toca la conexión.
 */
export function classifyError(
  httpStatus: number,
  body: string,
  /** nombre del canal en el mensaje de error y subcódigos de "fuera de la ventana" (código 10); por defecto Instagram */
  channel: { label: string; windowSubcodes: readonly number[]; permissionIsTokenProblem?: boolean; /** códigos que por sí solos significan "fuera de la ventana" (WhatsApp: 131047) */ windowCodes?: readonly number[] } = { label: "Instagram API", windowSubcodes: [2534022], permissionIsTokenProblem: true },
): ChannelApiError {
  let code: number | undefined;
  let subcode: number | undefined;
  try {
    const e = asRecord(JSON.parse(body))?.error;
    const rec = asRecord(e);
    if (rec) {
      code = typeof rec.code === "number" ? rec.code : undefined;
      subcode = typeof rec.error_subcode === "number" ? rec.error_subcode : undefined;
    }
  } catch {
    // cuerpo que no es JSON: se clasifica solo por el estado HTTP
  }
  const outsideWindow = (code === 10 && subcode !== undefined && channel.windowSubcodes.includes(subcode)) || (code !== undefined && !!channel.windowCodes?.includes(code));
  const permission = (channel.permissionIsTokenProblem ?? true) && !outsideWindow && code !== undefined && (code === 10 || (code >= 200 && code <= 299));
  const tokenProblem = httpStatus === 401 || code === 190 || code === 102 || permission;
  const expired = code === 190 && (subcode === undefined || [458, 459, 460, 463, 467].includes(subcode)) ? true : httpStatus === 401 && code === undefined;
  const transient = !tokenProblem && (httpStatus === 429 || httpStatus >= 500 || (code !== undefined && [1, 2, 4, 17, 32, 613].includes(code)));
  // el texto que manda Meta no se conserva (ni en el error ni, por tanto, en la base ni en la consola): solo estado y códigos
  return new ChannelApiError(`${channel.label} ${httpStatus}${code !== undefined ? ` (${code}${subcode ? `/${subcode}` : ""})` : ""}`, {
    httpStatus,
    code,
    subcode,
    tokenProblem,
    expired,
    transient,
    outsideWindow,
  });
}
