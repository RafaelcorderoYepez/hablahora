import { CalendarSyncService, GoogleIntegrationService, googleClientFactory, type CalendarLogger, type Db } from "@hablahora/core";
import type { GoogleConfig } from "./config.js";
import { GoogleOAuthState } from "./google-oauth.js";
import type { GoogleRoutesDeps } from "./routes/google.js";

export interface GoogleRuntime {
  /** lo que necesitan las rutas de /api/merchant/integrations/google */
  routes: GoogleRoutesDeps;
  /** motor de sincronización (lo usan las rutas y los trabajos periódicos) */
  sync: CalendarSyncService;
  integration: GoogleIntegrationService;
}

/**
 * Arma la integración con Google Calendar desde la configuración validada (`config.google`). Un solo juego de
 * servicios para las rutas y los trabajos. `fetchImpl` solo lo usan los tests (un Google falso); las URL base
 * sobrescritas solo llegan aquí si config.ts las permitió (nunca en un entorno desplegado).
 */
export function createGoogle(o: {
  db: Db;
  config: Extract<GoogleConfig, { enabled: true }>;
  consoleURL: string;
  brandName?: string;
  logger?: CalendarLogger;
  fetchImpl?: typeof fetch;
  clock?: () => Date;
}): GoogleRuntime {
  const { config: c } = o;
  const client = {
    clientId: c.clientId,
    clientSecret: c.clientSecret,
    fetchImpl: o.fetchImpl,
    apiBase: c.apiBase,
    tokenUrl: c.tokenUrl,
    revokeUrl: c.revokeUrl,
  };
  const clientFor = googleClientFactory({ db: o.db, key: c.key, ...client });
  const sync = new CalendarSyncService({
    db: o.db,
    clientFor: (tenantId) => clientFor(tenantId),
    clock: o.clock,
    logger: o.logger,
    consoleUrl: o.consoleURL,
    brandName: o.brandName,
  });
  const integration = new GoogleIntegrationService({ db: o.db, key: c.key, client, clientFor, sync, clock: o.clock });
  return {
    routes: {
      service: integration,
      oauth: new GoogleOAuthState(c.key, o.clock ? () => o.clock!().getTime() : undefined),
      clientId: c.clientId,
      redirectUri: c.redirectUri,
      authUrl: c.authUrl,
    },
    sync,
    integration,
  };
}
