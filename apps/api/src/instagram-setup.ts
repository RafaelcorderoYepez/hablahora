import { ChannelInbound, InstagramAdapter, type AgentRunner, type ChannelConnectionService, type ChannelInboundOptions, type Db } from "@hablahora/core";

export interface InstagramSetupOptions {
  db: Db;
  runner: AgentRunner;
  connections: ChannelConnectionService;
  /** de la configuración (`config.instagram`) o, en tests y e2e, armado a mano */
  config: { appSecret: string; verifyToken: string; graphVersion?: string; graphBase?: string };
  log?: ChannelInboundOptions["log"];
  clock?: () => Date;
  onUsageWarning?: ChannelInboundOptions["onUsageWarning"];
  rateLimit?: ChannelInboundOptions["rateLimit"];
  fetchImpl?: typeof fetch;
}

/**
 * Instagram listo para `buildServer`: el adaptador (con el aviso de token rechazado que marca la conexión del sitio
 * como vencida o con error, para que la consola lo muestre) y el pipeline común de entrada. Las conexiones se crean
 * con `ChannelConnectionService.upsert` (la pantalla y el inicio de sesión de Instagram son de M3).
 */
export function createInstagram(o: InstagramSetupOptions) {
  const log = o.log ?? console;
  const adapter = new InstagramAdapter({
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    graphBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
    onTokenProblem: async (accountId, status, detail) => {
      const changed = await o.connections.markAccountStatus("instagram", accountId, status, detail);
      if (changed) log.warn(`[instagram] la conexión de la cuenta ${accountId} quedó en ${status}: ${detail}`);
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
