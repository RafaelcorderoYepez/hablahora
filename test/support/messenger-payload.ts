import { createHmac } from "node:crypto";

/** Webhook de Messenger (objeto `page`): formas que usan los tests. */
export interface MsgrEvent {
  /** id de la página (entry.id) */
  page?: string;
  /** PSID del cliente */
  from?: string;
  mid?: string;
  text?: string;
  /** adjuntos: tipos ('audio', 'image', 'location'...) */
  attachments?: string[];
  echo?: boolean;
  quickReply?: boolean;
  timestamp?: number;
}

let seq = 0;
export const msgrMessaging = (e: MsgrEvent = {}) => ({
  sender: { id: e.echo ? (e.page ?? "page-1") : (e.from ?? "psid-1") },
  recipient: { id: e.echo ? (e.from ?? "psid-1") : (e.page ?? "page-1") },
  timestamp: e.timestamp ?? 1791810000000,
  message: {
    mid: e.mid ?? `m_${++seq}`,
    ...(e.text !== undefined ? { text: e.text } : {}),
    ...(e.echo ? { is_echo: true } : {}),
    ...(e.quickReply ? { quick_reply: { payload: "OPCION_1" } } : {}),
    ...(e.attachments ? { attachments: e.attachments.map((type) => ({ type, payload: { url: `https://cdn.example/${type}` } })) } : {}),
  },
});

export const msgrPayload = (events: MsgrEvent[] | MsgrEvent, page = "page-1") => ({
  object: "page",
  entry: [{ id: page, time: 1791810000000, messaging: (Array.isArray(events) ? events : [events]).map((e) => msgrMessaging({ page, ...e })) }],
});

export const msgrSign = (raw: string | Buffer, secret: string) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
