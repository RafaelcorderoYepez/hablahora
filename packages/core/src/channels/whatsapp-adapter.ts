import type { WhatsAppSender } from "../whatsapp/sender.js";
import { parseWebhook, splitForWhatsApp, verifySignature } from "../whatsapp/webhook.js";
import type { ChannelAccount, ChannelAdapter, ChannelInboundMessage } from "./adapter.js";

/**
 * WhatsApp sobre el adaptador común: envuelve lo que ya existía (`parseWebhook`, `verifySignature`,
 * `splitForWhatsApp`, el emisor) sin cambiar su comportamiento. Con `account.token` (la conexión del sitio) envía
 * con ese token; sin él, el emisor resuelve el suyo por número (el del sitio si lo hay, si no el global del entorno).
 */
export class WhatsAppAdapter implements ChannelAdapter {
  readonly provider = "whatsapp" as const;
  readonly hasPhone = true;
  /** la ventana de servicio de WhatsApp: 24 h desde el último mensaje del cliente */
  readonly replyWindowHours = 24;

  constructor(private opts: { sender: WhatsAppSender; appSecret?: string }) {}

  split(text: string): string[] {
    return splitForWhatsApp(text);
  }

  parseWebhook(rawBody: Buffer): ChannelInboundMessage[] {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return [];
    }
    return parseWebhook(body).map((m) => ({
      providerMessageId: m.waMessageId,
      accountId: m.phoneNumberId,
      senderId: m.from,
      senderName: m.profileName,
      timestamp: m.timestamp,
      kind: m.kind,
      text: m.text,
      originalType: m.originalType,
    }));
  }

  verifySignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    const h = headers["x-hub-signature-256"];
    return !!this.opts.appSecret && verifySignature(rawBody, Array.isArray(h) ? h[0] : h, this.opts.appSecret);
  }

  send(account: ChannelAccount, recipientId: string, text: string): Promise<void> {
    return this.opts.sender.sendText(account.id, recipientId, text, account.token);
  }

  acknowledge(account: ChannelAccount, message: ChannelInboundMessage): Promise<void> {
    return this.opts.sender.markRead(account.id, message.providerMessageId, account.token);
  }
}
