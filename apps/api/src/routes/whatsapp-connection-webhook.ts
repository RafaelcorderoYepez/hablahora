import type { FastifyInstance } from "fastify";
import {
  WHATSAPP_WEBHOOK_PATH,
  WhatsAppAdapter,
  parseStatuses,
  type WhatsAppReminderService,
  type BackgroundTasks,
  type ChannelInbound,
  type WhatsAppConnectionService,
  type WhatsAppSender,
  type WhatsAppWebhookConnection,
} from "@hablahora/core";
import { sameSecret } from "../same-secret.js";

export interface WhatsAppConnectionWebhookOptions {
  connections: WhatsAppConnectionService;
  /** pipeline común de canales (el mismo que usan los demás) */
  pipeline: ChannelInbound;
  /** emisor de la Graph API (envía con el token de la conexión que le pasa el pipeline) */
  sender: WhatsAppSender;
  background: BackgroundTasks;
  /** estados de entrega de los avisos por plantilla de esta conexión; sin él, los estados se ignoran */
  reminders?: Pick<WhatsAppReminderService, "applyStatuses">;
  log?: { warn(message: string): void };
}

/**
 * Webhook de WhatsApp por conexión: `GET|POST /api/webhooks/whatsapp/:key`. Cada negocio usa su propia app de Meta, así que
 * la firma y el token de verificación son los de ESA conexión:
 *   1. la clave de la URL (256 bits) encuentra la conexión (función SECURITY DEFINER que devuelve solo ids) ANTES de
 *      confiar en el cuerpo;
 *   2. la firma `X-Hub-Signature-256` se verifica sobre el cuerpo crudo con el App Secret de esa conexión;
 *   3. solo entonces se procesa, por el pipeline común, fijado a esa conexión: un mensaje firmado de otro número no se atiende.
 * Clave desconocida, conexión que no está 'ok' o firma mala: la misma respuesta (401 en POST, 403 en GET), sin procesar nada.
 * Va en su propio contexto de Fastify: el parser de cuerpo crudo no afecta al resto de la API.
 */
export function whatsappConnectionWebhookRoutes(app: FastifyInstance, opts: WhatsAppConnectionWebhookOptions): void {
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  async function load(key: string): Promise<WhatsAppWebhookConnection | null> {
    const found = await opts.connections.findByWebhookKey(key);
    return found ? opts.connections.readWebhookConnection(found.tenantId, found.connectionId) : null;
  }

  app.get(`${WHATSAPP_WEBHOOK_PATH}/:key`, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const token = q["hub.verify_token"];
    const challenge = q["hub.challenge"];
    const conn = await load((req.params as { key: string }).key);
    if (conn && q["hub.mode"] === "subscribe" && typeof token === "string" && sameSecret(token, conn.verifyToken)) {
      return reply.type("text/plain").send(typeof challenge === "string" ? challenge.slice(0, 200) : "");
    }
    return reply.code(403).send();
  });

  app.post(`${WHATSAPP_WEBHOOK_PATH}/:key`, async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const conn = await load((req.params as { key: string }).key);
    if (!conn) return reply.code(401).send();
    const adapter = new WhatsAppAdapter({ sender: opts.sender, appSecret: conn.appSecret });
    if (!adapter.verifySignature(raw, req.headers)) return reply.code(401).send();
    // Responder 200 de inmediato: Meta reintenta si tardamos, y el agente puede demorar segundos.
    const pinned = { tenantId: conn.tenantId, locationId: conn.locationId, accountId: conn.phoneNumberId };
    for (const msg of adapter.parseWebhook(raw)) {
      opts.background.track(
        opts.pipeline.process(adapter, msg, pinned).catch((err) => app.log.error({ err: err instanceof Error ? err.name : "error", provider: "whatsapp", mid: msg.providerMessageId }, "inbound falló")),
      );
    }
    // estados de entrega (sent, delivered, read, failed) de los avisos por plantilla: no son mensajes del cliente (no crean
    // conversaciones ni cuentan para ninguna compuerta) y solo se toman los del número de ESTA conexión
    if (opts.reminders) {
      let statuses: ReturnType<typeof parseStatuses> = [];
      try {
        statuses = parseStatuses(JSON.parse(raw.toString("utf8")));
      } catch {
        // cuerpo firmado pero ilegible: se ignora
      }
      if (statuses.length) {
        opts.background.track(
          opts.reminders
            .applyStatuses(conn.tenantId, conn.locationId, conn.phoneNumberId, statuses)
            .catch((err) => app.log.error({ err: err instanceof Error ? err.name : "error", provider: "whatsapp" }, "estados de entrega fallaron")),
        );
      }
    }
    return reply.code(200).send();
  });
}
