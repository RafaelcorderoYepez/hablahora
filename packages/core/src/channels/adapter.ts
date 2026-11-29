/**
 * Adaptador de canal de mensajería (WhatsApp hoy; Instagram y Messenger después). Lo único que cambia de un canal
 * a otro: cómo se firma y se lee el webhook, cómo se envía, cuánto cabe en un mensaje y si el cliente trae teléfono.
 * Todo lo demás (negocio, compuertas, deduplicación, conversación, agente) es el pipeline común (`ChannelInbound`).
 */
export type ChannelProvider = "whatsapp" | "instagram" | "messenger";

export const CHANNEL_PROVIDERS: readonly ChannelProvider[] = ["whatsapp", "instagram", "messenger"];

export type ChannelInboundKind = "text" | "unsupported";

/** Un mensaje del cliente ya leído del webhook, igual para todos los canales. */
export interface ChannelInboundMessage {
  /** id del mensaje en el canal: la clave de deduplicación (junto con el proveedor) */
  providerMessageId: string;
  /** la cuenta del negocio que lo recibió (phone_number_id, id de la cuenta de Instagram, id de la página) */
  accountId: string;
  /** el cliente en el canal (WhatsApp: teléfono E.164; Instagram: id propio): es el id externo de la conversación */
  senderId: string;
  senderName?: string;
  timestamp: Date;
  kind: ChannelInboundKind;
  text?: string;
  /** tipo original (audio, image...) para el aviso de "no soportado" */
  originalType: string;
}

/** La cuenta con la que se envía: su id y, si el canal usa token por sitio, el token ya descifrado. */
export interface ChannelAccount {
  id: string;
  token: string | null;
}

export interface ChannelAdapter {
  readonly provider: ChannelProvider;
  /** el canal identifica al cliente con un teléfono (WhatsApp); si no, el contacto se pide en la conversación */
  readonly hasPhone: boolean;
  /** horas desde el último mensaje del cliente en que se puede responder; null = sin límite */
  readonly replyWindowHours: number | null;
  /** parte un texto en trozos que el canal acepta (cada canal con su límite: caracteres o bytes UTF-8) */
  split(text: string): string[];
  /** lee el cuerpo crudo; ignora lo que no es un mensaje del cliente (estados, ecos) */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ChannelInboundMessage[];
  verifySignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  /** envía un texto (ya partido) al cliente; lanza si el canal lo rechaza */
  send(account: ChannelAccount, recipientId: string, text: string): Promise<void>;
  /** opcional: acuse de lectura (WhatsApp "visto"); un fallo solo se registra */
  acknowledge?(account: ChannelAccount, message: ChannelInboundMessage): Promise<void>;
}

/** Parte por párrafos, líneas o espacios sin pasar de `maxBytes` bytes UTF-8 (Instagram: 1000) por trozo. */
export function splitByBytes(text: string, maxBytes: number): string[] {
  const size = (s: string) => Buffer.byteLength(s, "utf8");
  if (size(text) <= maxBytes) return [text];
  const parts: string[] = [];
  let rest = text;
  while (size(rest) > maxBytes) {
    // el mayor prefijo (en unidades de código) que cabe en maxBytes, sin cortar un par sustituto
    let lo = 0;
    let hi = rest.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(rest.slice(0, mid)) <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    let limit = lo;
    const code = rest.charCodeAt(limit - 1);
    if (code >= 0xd800 && code <= 0xdbff) limit--; // no dejar medio emoji
    const head = rest.slice(0, limit);
    let cut = head.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = head.lastIndexOf("\n");
    if (cut < limit / 2) cut = head.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

/**
 * Parte por párrafos, líneas o espacios sin pasar de `maxChars` caracteres por trozo (Messenger: menos de 2000).
 * Cuenta unidades de código UTF-16 (un emoji vale 2): es más estricto que contar caracteres y nunca queda por
 * encima del límite. Jamás corta un par sustituto; una palabra más larga que el tope se corta en seco.
 */
export function splitByChars(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    let limit = maxChars;
    const code = rest.charCodeAt(limit - 1);
    if (code >= 0xd800 && code <= 0xdbff) limit--; // el corte caería en medio de un emoji
    const head = rest.slice(0, limit);
    let cut = head.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = head.lastIndexOf("\n");
    if (cut < limit / 2) cut = head.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    const part = rest.slice(0, cut).trim();
    if (part) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}
