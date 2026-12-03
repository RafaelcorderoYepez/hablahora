import { createHmac } from "node:crypto";

/** Webhook de Instagram (API de mensajería de Instagram con Unified Login): formas que usan los tests. */
export interface IgEvent {
  account?: string;
  from?: string;
  mid?: string;
  text?: string;
  /** adjuntos: tipos ('audio', 'image', 'story_mention'...) */
  attachments?: string[];
  echo?: boolean;
  story?: boolean;
  timestamp?: number;
}

let seq = 0;
export const igMessaging = (e: IgEvent = {}) => ({
  sender: { id: e.echo ? (e.account ?? "ig-1") : (e.from ?? "igsid-1") },
  recipient: { id: e.echo ? (e.from ?? "igsid-1") : (e.account ?? "ig-1") },
  timestamp: e.timestamp ?? 1791810000000,
  message: {
    mid: e.mid ?? `mid.${++seq}`,
    ...(e.text !== undefined ? { text: e.text } : {}),
    ...(e.echo ? { is_echo: true } : {}),
    ...(e.story ? { reply_to: { story: { url: "https://cdn.example/story.jpg", id: "story-1" } } } : {}),
    ...(e.attachments ? { attachments: e.attachments.map((type) => ({ type, payload: { url: `https://cdn.example/${type}` } })) } : {}),
  },
});

export const igPayload = (events: IgEvent[] | IgEvent, account = "ig-1") => ({
  object: "instagram",
  entry: [{ id: account, time: 1791810000000, messaging: (Array.isArray(events) ? events : [events]).map((e) => igMessaging({ account, ...e })) }],
});

/** Forma de Unified Login: los mensajes llegan en `entry[].changes[]` (campo `messages`), con `timestamp` como texto. */
export const igPayloadChanges = (events: IgEvent[] | IgEvent, account = "ig-1", entryId: string = account) => ({
  object: "instagram",
  entry: [
    {
      id: entryId,
      time: 1791810000,
      changes: (Array.isArray(events) ? events : [events]).map((e) => {
        const m = igMessaging({ account, ...e });
        return { field: "messages", value: { ...m, timestamp: String(m.timestamp) } };
      }),
    },
  ],
});

export const igSign = (raw: string | Buffer, secret: string) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
