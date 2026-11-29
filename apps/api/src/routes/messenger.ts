import type { FastifyInstance } from "fastify";
import { channelWebhookRoutes, type InstagramRoutesOptions } from "./instagram.js";

export const MESSENGER_WEBHOOK_PATH = "/api/webhooks/messenger";

export type MessengerRoutesOptions = InstagramRoutesOptions;

/**
 * Webhook de Messenger (objeto `page` de Meta): el mismo webhook firmado que Instagram sobre el adaptador común
 * (GET de verificación con META_VERIFY_TOKEN, POST firmado con META_APP_SECRET, 200 inmediato y proceso en segundo plano).
 * En el panel de Meta: producto Messenger → Webhooks → Página, campo `messages`.
 */
export function messengerRoutes(app: FastifyInstance, opts: MessengerRoutesOptions): void {
  channelWebhookRoutes(app, { ...opts, path: MESSENGER_WEBHOOK_PATH });
}
