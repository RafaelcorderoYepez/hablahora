import { withTenant, type Db } from "../db/tenant.js";
import { ChannelConnectionError, type ChannelConnectionService, type ChannelConnectionStatus } from "./connections.js";
import { InstagramUnifiedError, type InstagramAssignedAccount, type InstagramUnifiedClient } from "./instagram-unified.js";

/** Textos fijos que quedan en `channel_connections.last_error` (la consola los traduce; nunca texto de Meta). */
export const INSTAGRAM_LAST_ERRORS = {
  subscribe: "No se pudo suscribir a los mensajes de la cuenta: vuelve a conectar Instagram",
  tokenExpired: "El acceso de Instagram venció: vuelve a conectar la cuenta",
  tokenRejected: "Instagram rechazó el acceso de la cuenta: vuelve a conectar Instagram",
} as const;

export type InstagramConnectReason = "location_not_found" | "no_accounts" | "account_in_use" | "exchange_failed" | "subscribe_failed" | "not_connected";

export class InstagramConnectError extends Error {
  constructor(
    public reason: InstagramConnectReason,
    message: string,
  ) {
    super(message);
    this.name = "InstagramConnectError";
  }
}

export interface InstagramSiteStatus {
  locationId: string;
  locationName: string;
  connected: boolean;
  status: ChannelConnectionStatus | null;
  username: string | null;
  /** vencimiento real del token si Meta lo informó (casi siempre null: no vence por defecto) */
  expiresAt: string | null;
  /** obsoleto: siempre false, ya no hay renovación */
  expiringSoon: false;
  lastError: string | null;
}

export interface InstagramConnectOptions {
  db: Db;
  connections: ChannelConnectionService;
  client: InstagramUnifiedClient;
  clock?: () => Date;
}

/** La cuenta elegida: el vencimiento puede llegar como ISO si pasó por una selección pendiente (JSON). */
export type InstagramAccountChoice = Omit<InstagramAssignedAccount, "tokenExpiresAt"> & { tokenExpiresAt: Date | string | null };

/**
 * Conexión de Instagram por sitio (Unified Login), calcada de la de Messenger: el OAuth lo hace la ruta (que guarda la
 * selección si hay varias cuentas), alta de la cuenta elegida, baja y estado. Un token cubre todas las cuentas
 * compartidas; se guarda cifrado por `ChannelConnectionService` con el id de la conexión como AAD. Sin renovación: si
 * Meta no informa vencimiento, `token_expires_at` queda NULL.
 */
export class InstagramConnectService {
  private readonly clock: () => Date;

  constructor(private o: InstagramConnectOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** Los sitios del negocio con el estado de su conexión (sin tokens). */
  async status(tenantId: string): Promise<InstagramSiteStatus[]> {
    const sites = await withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT id, name FROM locations ORDER BY created_at, id")).rows);
    const conns = new Map((await this.o.connections.list(tenantId, "instagram")).map((c) => [c.locationId, c]));
    const now = this.clock().getTime();
    return sites.map((s: { id: string; name: string }) => {
      const c = conns.get(s.id);
      if (!c) return { locationId: s.id, locationName: s.name, connected: false, status: null, username: null, expiresAt: null, expiringSoon: false as const, lastError: null };
      const exp = c.tokenExpiresAt?.getTime() ?? null;
      return {
        locationId: s.id,
        locationName: s.name,
        connected: true,
        // un vencimiento informado por Meta que ya pasó se muestra como vencido aunque nadie lo haya notado
        status: c.status === "ok" && exp !== null && exp <= now ? ("expired" as const) : c.status,
        username: c.displayName,
        expiresAt: c.tokenExpiresAt?.toISOString() ?? null,
        expiringSoon: false as const,
        lastError: c.lastError,
      };
    });
  }

  /** ¿El sitio es de este negocio? (bajo RLS: un sitio ajeno no existe). */
  async siteExists(tenantId: string, locationId: string): Promise<boolean> {
    return (await this.siteName(tenantId, locationId)) !== null;
  }

  async siteName(tenantId: string, locationId: string): Promise<string | null> {
    return withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT name FROM locations WHERE id = $1", [locationId])).rows[0]?.name ?? null);
  }

  /**
   * Termina el consentimiento: código → token → cuentas asignadas (todas con el mismo token). Una lista vacía significa
   * que la persona no compartió ninguna cuenta (la ruta decide qué hacer).
   */
  async complete(tenantId: string, locationId: string, code: string, redirectUri: string): Promise<InstagramAssignedAccount[]> {
    if (!(await this.siteExists(tenantId, locationId))) throw new InstagramConnectError("location_not_found", "Sitio no encontrado");
    const { client } = this.o;
    try {
      const { token, expiresAt } = await client.exchangeCode(code, redirectUri);
      return await client.assignedAccounts(token, expiresAt);
    } catch (err) {
      throw new InstagramConnectError("exchange_failed", err instanceof InstagramUnifiedError ? err.message : "No se pudo completar la conexión");
    }
  }

  /**
   * Conecta la cuenta elegida al sitio: guarda la conexión (token cifrado, vencimiento solo si Meta lo informó) y suscribe
   * los mensajes. Si el sitio tenía otra cuenta, se le quita la suscripción (sin que un fallo impida el cambio). Si la
   * suscripción falla la conexión queda guardada en 'error' con un texto fijo.
   */
  async select(tenantId: string, locationId: string, account: InstagramAccountChoice): Promise<{ username: string }> {
    if (!(await this.siteExists(tenantId, locationId))) throw new InstagramConnectError("location_not_found", "Sitio no encontrado");
    const { client, connections } = this.o;
    const previous = await connections.get(tenantId, locationId, "instagram");
    let previousToken: string | null = null;
    if (previous && previous.accountId !== account.id) {
      previousToken = await connections.readTokenById(tenantId, previous.id).catch(() => null);
    }
    const expires = account.tokenExpiresAt ? new Date(account.tokenExpiresAt) : null;
    let connection;
    try {
      connection = await connections.upsert(tenantId, {
        locationId,
        provider: "instagram",
        accountId: account.id,
        displayName: account.username,
        token: account.token,
        tokenExpiresAt: expires && Number.isFinite(expires.getTime()) ? expires : null,
        tokenIssuedAt: this.clock(),
      });
    } catch (err) {
      // una cuenta pertenece a un solo sitio del mundo: el motivo no dice de quién es
      if (err instanceof ChannelConnectionError && err.reason === "account_taken") throw new InstagramConnectError("account_in_use", "Esa cuenta ya está conectada");
      throw err;
    }
    if (previous && previousToken) {
      // la cuenta anterior deja de mandar mensajes a esta app (si el token ya no sirve, no importa)
      await client.unsubscribe(previous.accountId, previousToken).catch(() => undefined);
    }
    try {
      await client.subscribe(account.id, account.token);
    } catch {
      await connections.markStatus(tenantId, connection.id, "error", INSTAGRAM_LAST_ERRORS.subscribe);
      throw new InstagramConnectError("subscribe_failed", "No se pudo suscribir a los mensajes");
    }
    return { username: account.username };
  }

  /** Da de baja la conexión de un sitio: quita la suscripción (si se puede), el token y la fila. */
  async disconnect(tenantId: string, locationId: string): Promise<void> {
    const { connections, client } = this.o;
    const c = await connections.get(tenantId, locationId, "instagram");
    if (!c) throw new InstagramConnectError("not_connected", "Este sitio no tiene Instagram conectado");
    try {
      const token = await connections.readTokenById(tenantId, c.id);
      if (token) await client.unsubscribe(c.accountId, token);
    } catch {
      // el token puede estar vencido o revocado: la baja local sigue
    }
    await connections.remove(tenantId, c.id);
  }
}
