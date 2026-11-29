import { withTenant, type Db } from "../db/tenant.js";
import { ChannelConnectionError, type ChannelConnectionService, type ChannelConnectionStatus } from "./connections.js";
import { FacebookPagesError, type FacebookPage, type FacebookPagesClient } from "./messenger-account.js";

/** Texto fijo que queda en `channel_connections.last_error` (la consola lo traduce; nunca texto de Meta). */
export const MESSENGER_CONNECT_ERRORS = {
  subscribe: "No se pudo suscribir a los mensajes de la página: vuelve a conectar Messenger",
} as const;

export type MessengerConnectReason = "location_not_found" | "no_pages" | "account_in_use" | "exchange_failed" | "subscribe_failed" | "not_connected";

export class MessengerConnectError extends Error {
  constructor(
    public reason: MessengerConnectReason,
    message: string,
  ) {
    super(message);
    this.name = "MessengerConnectError";
  }
}

export interface MessengerSiteStatus {
  locationId: string;
  locationName: string;
  connected: boolean;
  status: ChannelConnectionStatus | null;
  pageName: string | null;
  lastError: string | null;
}

export interface MessengerConnectOptions {
  db: Db;
  connections: ChannelConnectionService;
  client: FacebookPagesClient;
  clock?: () => Date;
}

/**
 * Conexión de Messenger por sitio: Facebook Login ya hecho por la ruta (que guarda la selección si hay varias páginas),
 * alta de la página elegida, baja y estado. El token de usuario vive solo dentro de `complete`; de la persona solo se
 * conserva el de la página elegida, cifrado por `ChannelConnectionService` con el id de la conexión como AAD.
 */
export class MessengerConnectService {
  private readonly clock: () => Date;

  constructor(private o: MessengerConnectOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** Los sitios del negocio con el estado de su conexión (sin tokens). */
  async status(tenantId: string): Promise<MessengerSiteStatus[]> {
    const sites = await withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT id, name FROM locations ORDER BY created_at, id")).rows);
    const conns = new Map((await this.o.connections.list(tenantId, "messenger")).map((c) => [c.locationId, c]));
    return sites.map((s: { id: string; name: string }) => {
      const c = conns.get(s.id);
      return { locationId: s.id, locationName: s.name, connected: !!c, status: c?.status ?? null, pageName: c?.displayName ?? null, lastError: c?.lastError ?? null };
    });
  }

  /** ¿El sitio es de este negocio? (bajo RLS: un sitio ajeno no existe). */
  async siteExists(tenantId: string, locationId: string): Promise<boolean> {
    return (await this.siteName(tenantId, locationId)) !== null;
  }

  async siteName(tenantId: string, locationId: string): Promise<string | null> {
    return withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT name FROM locations WHERE id = $1", [locationId])).rows[0]?.name ?? null);
  }

  /** La dirección del diálogo de Facebook para (negocio, sitio). El `state` lo firma la ruta. */
  async begin(tenantId: string, locationId: string, a: { redirectUri: string; state: string }): Promise<string> {
    if (!(await this.siteExists(tenantId, locationId))) throw new MessengerConnectError("location_not_found", "Sitio no encontrado");
    return this.o.client.authorizeUrl(a);
  }

  /**
   * Termina el consentimiento: código → token de usuario corto → largo → páginas con su token. El token de usuario no
   * sale de aquí. Una lista vacía significa que la persona no autorizó ninguna página (la ruta decide qué hacer).
   */
  async complete(tenantId: string, locationId: string, code: string, redirectUri: string): Promise<FacebookPage[]> {
    if (!(await this.siteExists(tenantId, locationId))) throw new MessengerConnectError("location_not_found", "Sitio no encontrado");
    const { client } = this.o;
    try {
      const { shortToken } = await client.exchangeCode(code, redirectUri);
      const { userToken } = await client.longLivedToken(shortToken);
      return await client.listPages(userToken);
    } catch (err) {
      throw new MessengerConnectError("exchange_failed", err instanceof FacebookPagesError ? err.message : "No se pudo completar la conexión");
    }
  }

  /**
   * Conecta la página elegida al sitio: guarda la conexión (token cifrado, sin vencimiento) y suscribe los mensajes. Si el
   * sitio tenía otra página, se le quita la suscripción (sin que un fallo impida el cambio). Si la suscripción falla la
   * conexión queda guardada en 'error' con un texto fijo.
   */
  async select(tenantId: string, locationId: string, page: FacebookPage): Promise<{ pageName: string }> {
    if (!(await this.siteExists(tenantId, locationId))) throw new MessengerConnectError("location_not_found", "Sitio no encontrado");
    const { client, connections } = this.o;
    const previous = await connections.get(tenantId, locationId, "messenger");
    let previousToken: string | null = null;
    if (previous && previous.accountId !== page.id) {
      previousToken = await connections.readTokenById(tenantId, previous.id).catch(() => null);
    }
    let connection;
    try {
      connection = await connections.upsert(tenantId, {
        locationId,
        provider: "messenger",
        accountId: page.id,
        displayName: page.name,
        token: page.token,
        tokenExpiresAt: null,
        tokenIssuedAt: this.clock(),
      });
    } catch (err) {
      // una página pertenece a un solo sitio del mundo: el motivo no dice de quién es
      if (err instanceof ChannelConnectionError && err.reason === "account_taken") throw new MessengerConnectError("account_in_use", "Esa página ya está conectada");
      throw err;
    }
    if (previous && previousToken) {
      // la página anterior deja de mandar mensajes a esta app (si el token ya no sirve, no importa)
      await client.unsubscribePage(previous.accountId, previousToken).catch(() => undefined);
    }
    try {
      await client.subscribePage(page.id, page.token);
    } catch {
      await connections.markStatus(tenantId, connection.id, "error", MESSENGER_CONNECT_ERRORS.subscribe);
      throw new MessengerConnectError("subscribe_failed", "No se pudo suscribir a los mensajes");
    }
    return { pageName: page.name };
  }

  /** Da de baja la conexión de un sitio: quita la suscripción (si se puede), el token y la fila. */
  async disconnect(tenantId: string, locationId: string): Promise<void> {
    const { connections, client } = this.o;
    const c = await connections.get(tenantId, locationId, "messenger");
    if (!c) throw new MessengerConnectError("not_connected", "Este sitio no tiene Messenger conectado");
    try {
      const token = await connections.readTokenById(tenantId, c.id);
      if (token) await client.unsubscribePage(c.accountId, token);
    } catch {
      // el token puede estar vencido o revocado: la baja local sigue
    }
    await connections.remove(tenantId, c.id);
  }
}
