import type { AgentRunner } from "../agent/runner.js";
import type { Db } from "../db/tenant.js";
import { WhatsAppAdapter } from "../channels/whatsapp-adapter.js";
import { ChannelInbound, type ChannelInboundOptions } from "../channels/inbound.js";
import type { WhatsAppSender } from "./sender.js";
import type { InboundMessage } from "./webhook.js";

export interface InboundProcessorOptions {
  db: Db;
  runner: AgentRunner;
  sender: WhatsAppSender;
  clock?: () => Date;
  log?: Pick<Console, "info" | "warn" | "error">;
  /** credenciales por sitio, límite por cliente y aviso de uso: ver `ChannelInboundOptions` */
  connections?: ChannelInboundOptions["connections"];
  rateLimit?: ChannelInboundOptions["rateLimit"];
  onUsageWarning?: ChannelInboundOptions["onUsageWarning"];
}

/**
 * Lleva un mensaje entrante de WhatsApp hasta la respuesta. Es el pipeline común de canales
 * (`ChannelInbound`: negocio → deduplicación → compuertas → conversación → agente → envío) con el
 * adaptador de WhatsApp; se queda como fachada para no cambiar a quien ya lo usa.
 */
export class InboundProcessor {
  readonly adapter: WhatsAppAdapter;
  private pipeline: ChannelInbound;

  constructor(opts: InboundProcessorOptions) {
    const { sender, ...rest } = opts;
    this.adapter = new WhatsAppAdapter({ sender });
    this.pipeline = new ChannelInbound(rest);
  }

  process(msg: InboundMessage): Promise<void> {
    return this.pipeline.process(this.adapter, {
      providerMessageId: msg.waMessageId,
      accountId: msg.phoneNumberId,
      senderId: msg.from,
      senderName: msg.profileName,
      timestamp: msg.timestamp,
      kind: msg.kind,
      text: msg.text,
      originalType: msg.originalType,
    });
  }
}
