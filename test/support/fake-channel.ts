import { createHmac } from "node:crypto";
import { splitByBytes, type ChannelAccount, type ChannelAdapter, type ChannelInboundMessage, type ChannelProvider } from "../../packages/core/src/channels/adapter.js";

/**
 * Canal falso para probar el pipeline común sin Meta: firma HMAC en `x-fake-signature`, cuerpo JSON
 * `{ messages: [{ id, account, from, name?, type?, text? }] }` y envío que se anota (con el token recibido).
 */
export class FakeChannelAdapter implements ChannelAdapter {
  readonly hasPhone = false;
  sent: { account: ChannelAccount; to: string; text: string }[] = [];
  acked: string[] = [];
  /** el próximo envío falla con este error */
  failNext: Error | null = null;

  constructor(
    readonly provider: ChannelProvider = "instagram",
    readonly replyWindowHours: number | null = 24,
    private secret = "fake-secret",
    private maxBytes = 1000,
  ) {}

  split(text: string): string[] {
    return splitByBytes(text, this.maxBytes);
  }

  sign(raw: string): string {
    return "sha256=" + createHmac("sha256", this.secret).update(raw).digest("hex");
  }

  verifySignature(raw: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    return headers["x-fake-signature"] === this.sign(raw.toString("utf8"));
  }

  parseWebhook(raw: Buffer): ChannelInboundMessage[] {
    const body = JSON.parse(raw.toString("utf8"));
    return (body.messages ?? []).map((m: any) => ({
      providerMessageId: m.id,
      accountId: m.account,
      senderId: m.from,
      senderName: m.name,
      timestamp: new Date(0),
      kind: (m.type ?? "text") === "text" ? "text" : "unsupported",
      text: m.text,
      originalType: m.type ?? "text",
    }));
  }

  /** si se define, cada envío espera a esta promesa (para probar qué pasa MIENTRAS el canal responde) */
  gate: Promise<void> | null = null;
  /** se llama al empezar cada envío, antes de esperar la compuerta */
  onSendStart: (() => void) | null = null;

  async send(account: ChannelAccount, to: string, text: string): Promise<void> {
    this.onSendStart?.();
    if (this.gate) await this.gate;
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.sent.push({ account, to, text });
  }

  async acknowledge(_account: ChannelAccount, message: ChannelInboundMessage): Promise<void> {
    this.acked.push(message.providerMessageId);
  }

  /** un mensaje de texto ya leído, para llamar al pipeline directamente */
  static text(id: string, from: string, text: string, account = "ig-1"): ChannelInboundMessage {
    return { providerMessageId: id, accountId: account, senderId: from, timestamp: new Date(0), kind: "text", text, originalType: "text" };
  }
}
