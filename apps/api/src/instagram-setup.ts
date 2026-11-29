import {
  ChannelInbound,
  InstagramAccountClient,
  InstagramAdapter,
  InstagramConnectService,
  type AgentRunner,
  type ChannelConnectionService,
  type ChannelInboundOptions,
  type Db,
} from "@hablahora/core";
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
 * desde la consola con `createInstagramConnect` (inicio de sesión de Instagram) o, a mano, con `ChannelConnectionService.upsert`.
 */
export function createInstagram(o: InstagramSetupOptions) {
  const log = o.log ?? console;
  const adapter = new InstagramAdapter({
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    graphBase: o.config.graphBase,
    fetchImpl: o.fetchImpl,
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
  /** de la configuración (`config.instagram`, con META_APP_ID) o, en tests y e2e, armado a mano */
  config: { appId: string; appSecret: string; key: string; redirectUri: string; graphVersion?: string; oauthBase?: string; apiBase?: string };
  log?: { warn(message: string): void };
  clock?: () => Date;
  fetchImpl?: typeof fetch;
}

/**
 * Conectar Instagram desde la consola: el cliente de la cuenta (OAuth, token de larga duración, renovación, /me y
 * suscripción), el servicio por sitio y el `state` firmado. Un solo juego para las rutas y el trabajo de renovación.
 * Las bases sobrescritas solo llegan aquí si config.ts las permitió (nunca en un entorno desplegado).
 */
export function createInstagramConnect(o: InstagramConnectSetupOptions): { routes: InstagramConnectDeps; service: InstagramConnectService; client: InstagramAccountClient } {
  const client = new InstagramAccountClient({
    appId: o.config.appId,
    appSecret: o.config.appSecret,
    graphVersion: o.config.graphVersion,
    oauthBase: o.config.oauthBase,
    apiBase: o.config.apiBase,
    fetchImpl: o.fetchImpl,
    clock: o.clock,
  });
  const service = new InstagramConnectService({ db: o.db, connections: o.connections, client, clock: o.clock, log: o.log });
  return {
    routes: { service, client, oauth: new MetaOAuthState(o.config.key, o.clock ? () => o.clock!().getTime() : undefined), redirectUri: o.config.redirectUri },
    service,
    client,
  };
}
