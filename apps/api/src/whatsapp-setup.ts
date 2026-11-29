import {
  ChannelInbound,
  GraphWhatsAppSender,
  WHATSAPP_LAST_ERRORS,
  WhatsAppAdapter,
  WhatsAppConnectionService,
  WhatsAppGraphClient,
  WhatsAppReminderService,
  type AgentRunner,
  type ChannelConnectionService,
  type ChannelInboundOptions,
  type Db,
} from "@hablahora/core";

export interface WhatsAppOwnSetupOptions {
  db: Db;
  runner: AgentRunner;
  /** credenciales por sitio (el mismo servicio que usan los demás canales) */
  connections: ChannelConnectionService;
  /** de la configuración (`config.whatsappOwn`) o, en tests y e2e, armado a mano */
  config: { key: string; graphVersion?: string; graphBase?: string };
  log?: ChannelInboundOptions["log"];
  clock?: () => Date;
  onUsageWarning?: ChannelInboundOptions["onUsageWarning"];
  rateLimit?: ChannelInboundOptions["rateLimit"];
  connectionCap?: ChannelInboundOptions["connectionCap"];
  fetchImpl?: typeof fetch;
}

/**
 * WhatsApp por sitio listo para `buildServer`: el servicio de conexión (valida contra Meta y guarda cifrado), el emisor de
 * la Graph API (solo con el token de la conexión: nunca cae a un token global; uno rechazado por Meta marca la conexión
 * del número como vencida o con error, con un texto fijo) y el pipeline común de entrada.
 */
export function createWhatsAppOwn(o: WhatsAppOwnSetupOptions) {
  const log = o.log ?? console;
  const graphVersion = o.config.graphVersion ?? "v23.0";
  const graph = new WhatsAppGraphClient({ graphVersion, graphBase: o.config.graphBase, fetchImpl: o.fetchImpl });
  const service = new WhatsAppConnectionService({ db: o.db, key: o.config.key, graph, clock: o.clock });
  const sender = new GraphWhatsAppSender({
    graphVersion,
    graphBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
    // el pipeline y el equipo siempre pasan el token de la conexión; si falta, no hay con qué enviar
    accessToken: async () => {
      throw new Error("El número de WhatsApp no tiene token propio para enviar");
    },
    onTokenProblem: async (phoneNumberId, status, info) => {
      const changed = await o.connections.markAccountStatus(
        "whatsapp",
        phoneNumberId,
        status,
        status === "expired" ? WHATSAPP_LAST_ERRORS.tokenExpired : WHATSAPP_LAST_ERRORS.tokenRejected,
      );
      // solo estado y códigos de Meta: ni su texto ni tokens
      if (changed) log.warn(`[whatsapp] la conexión del número ${phoneNumberId} quedó en ${status} (http ${info.httpStatus}, código ${info.code ?? "-"})`);
    },
  });
  const pipeline = new ChannelInbound({
    db: o.db,
    runner: o.runner,
    connections: o.connections,
    clock: o.clock,
    log,
    rateLimit: o.rateLimit,
    connectionCap: o.connectionCap,
    onUsageWarning: o.onUsageWarning,
  });
  /** para las respuestas del equipo (`ChannelDelivery`) cuando no hay canal global de WhatsApp */
  const adapter = new WhatsAppAdapter({ sender });
  /** recordatorios y avisos por plantilla (reconciliador, comprobación de plantillas y estados de entrega) */
  const reminders = new WhatsAppReminderService({ db: o.db, key: o.config.key, sender, graph, clock: o.clock, log });
  return { service, sender, pipeline, adapter, reminders };
}

/**
 * La URL completa del webhook que se pega en la app de Meta: el origen público de la API (el de CONSOLE_URL, que sirve
 * también `/api`) más el camino con la clave de la conexión. En desarrollo ese origen es localhost: para probar con Meta
 * hace falta un túnel público y poner su dirección en CONSOLE_URL (o cambiar el dominio a mano al pegarla).
 */
export function whatsappWebhookUrl(base: string, webhookPath: string): string {
  const origin = new URL(base).origin;
  return `${origin}${webhookPath.startsWith("/") ? "" : "/"}${webhookPath}`;
}
