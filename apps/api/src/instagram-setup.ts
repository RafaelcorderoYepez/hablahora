import {
  ChannelInbound,
  InstagramAdapter,
  InstagramConnectService,
  InstagramUnifiedClient,
  type AgentRunner,
  type ChannelConnectionService,
  type ChannelInboundOptions,
  type Db,
} from "@hablahora/core";
import { PendingSelections } from "./messenger-selection.js";
import { MetaOAuthState } from "./meta-oauth.js";
import type { InstagramConnectDeps } from "./routes/instagram-connect.js";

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
 * desde la consola con `createInstagramConnect` (Unified Login) o, a mano, con `ChannelConnectionService.upsert`.
 */
export function createInstagram(o: InstagramSetupOptions) {
  const log = o.log ?? console;
  const adapter = new InstagramAdapter({
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    graphBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
    log: { info: (m) => log.warn(m) },
    onTokenProblem: async (accountId, status, detail, info) => {
      const changed = await o.connections.markAccountStatus("instagram", accountId, status, detail);
      // solo estado y códigos de Meta: ni su texto ni tokens
      if (changed) log.warn(`[instagram] la conexión de la cuenta ${accountId} quedó en ${status} (http ${info.httpStatus}, código ${info.code ?? "-"}/${info.subcode ?? "-"})`);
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

export interface InstagramConnectSetupOptions {
  db: Db;
  connections: ChannelConnectionService;
  /** de la configuración (`config.instagram`, con META_APP_ID y META_IG_CONFIG_ID) o, en tests y e2e, armado a mano */
  config: { appId: string; appSecret: string; configId: string; key: string; redirectUri: string; graphVersion?: string; graphBase?: string; oauthBase?: string };
  /** el almacén de selecciones compartido con Messenger (mismos topes); si falta, uno propio */
  selections?: PendingSelections;
  clock?: () => Date;
  fetchImpl?: typeof fetch;
}

/**
 * Conectar Instagram desde la consola (Unified Login): el cliente (diálogo con `config_id`, canje, cuentas asignadas y
 * suscripción), el servicio por sitio, el `state` firmado (dominio propio: uno de Messenger no vale) y la selección
 * pendiente de cuenta (memoria, cifrada, 10 min; vista "instagram" del almacén: no se mezcla con la de Messenger).
 * Las bases sobrescritas solo llegan aquí si config.ts las permitió (nunca en un entorno desplegado).
 */
export function createInstagramConnect(o: InstagramConnectSetupOptions): { routes: InstagramConnectDeps; service: InstagramConnectService; client: InstagramUnifiedClient } {
  const client = new InstagramUnifiedClient({
    appId: o.config.appId,
    appSecret: o.config.appSecret,
    configId: o.config.configId,
    graphVersion: o.config.graphVersion,
    oauthBase: o.config.oauthBase,
    apiBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
    clock: o.clock,
  });
  const service = new InstagramConnectService({ db: o.db, connections: o.connections, client, clock: o.clock });
  const now = o.clock ? () => o.clock!().getTime() : undefined;
  return {
    routes: {
      service,
      client,
      oauth: new MetaOAuthState(o.config.key, now, "instagram"),
      selections: (o.selections ?? new PendingSelections(o.config.key, now)).for("instagram"),
      redirectUri: o.config.redirectUri,
    },
    service,
    client,
  };
}
