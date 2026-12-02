import {
  ChannelInbound,
  FacebookPagesClient,
  MessengerAdapter,
  MessengerConnectService,
  type AgentRunner,
  type ChannelConnectionService,
  type ChannelInboundOptions,
  type Db,
} from "@hablahora/core";
import { PendingSelections } from "./messenger-selection.js";
import { MetaOAuthState } from "./meta-oauth.js";
import type { MessengerConnectDeps } from "./routes/messenger-connect.js";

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
 * `createMessengerConnect` (Facebook Login desde la consola) o, a mano, con `ChannelConnectionService.upsert` (proveedor
 * `messenger`, cuenta = id de la página).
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

export interface MessengerConnectSetupOptions {
  db: Db;
  connections: ChannelConnectionService;
  /** de la configuración (`config.messenger`, con META_APP_ID) o, en tests y e2e, armado a mano */
  config: { appId: string; appSecret: string; key: string; redirectUri: string; graphVersion?: string; graphBase?: string; oauthBase?: string };
  /** el almacén de selecciones compartido con Instagram (mismos topes); si falta, uno propio */
  selections?: PendingSelections;
  clock?: () => Date;
  fetchImpl?: typeof fetch;
}

/**
 * Conectar Messenger desde la consola (Facebook Login): el cliente de páginas, el servicio por sitio, el `state` firmado
 * (con su propio dominio: uno de Instagram no vale) y la selección pendiente de página (memoria, cifrada, 10 min).
 * Las bases sobrescritas solo llegan aquí si config.ts las permitió (nunca en un entorno desplegado).
 */
export function createMessengerConnect(o: MessengerConnectSetupOptions): { routes: MessengerConnectDeps; service: MessengerConnectService; client: FacebookPagesClient } {
  const client = new FacebookPagesClient({
    appId: o.config.appId,
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    oauthBase: o.config.oauthBase,
    apiBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
  });
  const service = new MessengerConnectService({ db: o.db, connections: o.connections, client, clock: o.clock });
  const now = o.clock ? () => o.clock!().getTime() : undefined;
  return {
    routes: {
      service,
      client,
      oauth: new MetaOAuthState(o.config.key, now, "messenger"),
      selections: (o.selections ?? new PendingSelections(o.config.key, now)).for("messenger"),
      redirectUri: o.config.redirectUri,
    },
    service,
    client,
  };
}
