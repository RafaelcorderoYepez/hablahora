import { ChannelInbound, MessengerAdapter, type AgentRunner, type ChannelConnectionService, type ChannelInboundOptions, type Db } from "@hablahora/core";

export interface MessengerSetupOptions {
  db: Db;
  runner: AgentRunner;
  connections: ChannelConnectionService;
  /** de la configuración (`config.messenger`) o, en tests y e2e, armado a mano */
  config: { appSecret: string; verifyToken: string; graphVersion?: string; graphBase?: string };
  log?: ChannelInboundOptions["log"];
  clock?: () => Date;
  onUsageWarning?: ChannelInboundOptions["onUsageWarning"];
  rateLimit?: ChannelInboundOptions["rateLimit"];
  fetchImpl?: typeof fetch;
}

/**
 * Messenger listo para `buildServer`: el adaptador (con el aviso de token rechazado que marca la conexión del sitio
 * como vencida o con error) y el pipeline común de entrada. Las conexiones (página y token) se crean con
 * `ChannelConnectionService.upsert` (proveedor `messenger`, cuenta = id de la página); la conexión desde la consola
 * es de una fase posterior.
 */
export function createMessenger(o: MessengerSetupOptions) {
  const log = o.log ?? console;
  const adapter = new MessengerAdapter({
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    graphBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
    onTokenProblem: async (accountId, status, detail, info) => {
      const changed = await o.connections.markAccountStatus("messenger", accountId, status, detail);
      // solo estado y códigos de Meta: ni su texto ni tokens
      if (changed) log.warn(`[messenger] la conexión de la página ${accountId} quedó en ${status} (http ${info.httpStatus}, código ${info.code ?? "-"}/${info.subcode ?? "-"})`);
    },
  });
  const pipeline = new ChannelInbound({
    db: o.db,
    runner: o.runner,
    connections: o.connections,
    clock: o.clock,
    log,
    rateLimit: o.rateLimit,
    onUsageWarning: o.onUsageWarning,
  });
  return { adapter, pipeline, verifyToken: o.config.verifyToken };
}
