import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { BackgroundTasks, ChannelAdapter, ChannelInbound } from "@hablahora/core";

export const INSTAGRAM_WEBHOOK_PATH = "/api/webhooks/instagram";

export interface ChannelWebhookOptions {
  /** camino del webhook (el mismo para GET de verificación y POST de eventos) */
  path: string;
  adapter: ChannelAdapter;
  pipeline: ChannelInbound;
  /** el que se configura en el panel de Meta al suscribir el webhook */
  verifyToken: string;
  background: BackgroundTasks;
}

const sameSecret = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * Webhook de un canal de Meta sobre el adaptador común (hoy Instagram; Messenger después). Mismo esquema que
 * WhatsApp: cuerpo crudo (la firma se calcula sobre los bytes exactos), GET de verificación, POST firmado que
 * responde 200 de inmediato y procesa en segundo plano por el pipeline común. Va en su propio contexto de
 * Fastify: el parser de cuerpo crudo no afecta al resto de la API.
 */
export function channelWebhookRoutes(app: FastifyInstance, opts: ChannelWebhookOptions): void {
  // el cuerpo llega como Buffer sin interpretar: el adaptador lo lee (y una firma inválida se rechaza antes de mirarlo)
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get(opts.path, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const token = q["hub.verify_token"];
    if (q["hub.mode"] === "subscribe" && typeof token === "string" && sameSecret(token, opts.verifyToken)) {
      return reply.type("text/plain").send(String(q["hub.challenge"] ?? ""));
    }
    return reply.code(403).send();
  });

  app.post(opts.path, async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!opts.adapter.verifySignature(raw, req.headers)) return reply.code(401).send();
    // Responder 200 de inmediato: Meta reintenta si tardamos, y el agente puede demorar segundos.
    for (const msg of opts.adapter.parseWebhook(raw, req.headers)) {
      opts.background.track(
        opts.pipeline
          .process(opts.adapter, msg)
          .catch((err) => app.log.error({ err, provider: opts.adapter.provider, mid: msg.providerMessageId }, "inbound falló")),
      );
    }
    return reply.code(200).send();
  });
}

export type InstagramRoutesOptions = Omit<ChannelWebhookOptions, "path">;

export function instagramRoutes(app: FastifyInstance, opts: InstagramRoutesOptions): void {
  channelWebhookRoutes(app, { ...opts, path: INSTAGRAM_WEBHOOK_PATH });
}
