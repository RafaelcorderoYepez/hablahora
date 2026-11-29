import { withTenant, type Db } from "../db/tenant.js";
import { ChannelConnectionError, type ChannelConnectionService, type ChannelConnectionStatus } from "./connections.js";
import { InstagramAccountError, type InstagramAccountClient } from "./instagram-account.js";

/** Textos fijos que quedan en `channel_connections.last_error` (la consola los traduce; nunca texto de Meta). */
export const INSTAGRAM_LAST_ERRORS = {
  subscribe: "No se pudo suscribir a los mensajes de la cuenta: vuelve a conectar Instagram",
  refresh: "No se pudo renovar el acceso: vuelve a conectar Instagram",
  unreadable: "No se pudo leer la conexión guardada: vuelve a conectar Instagram",
  tokenExpired: "El acceso de Instagram venció: vuelve a conectar la cuenta",
  tokenRejected: "Instagram rechazó el acceso de la cuenta: vuelve a conectar Instagram",
} as const;

/** Un token que vence en menos de esto muestra aviso en la consola. */
export const INSTAGRAM_EXPIRING_SOON_MS = 7 * 24 * 3600_000;
/** Meta solo renueva tokens de 24 h o más. */
export const INSTAGRAM_MIN_REFRESH_AGE_MS = 24 * 3600_000;
/** Ventana del trabajo de renovación: tokens que vencen en los próximos 10 días. */
export const INSTAGRAM_REFRESH_WINDOW_DAYS = 10;

export type InstagramConnectReason =
  | "location_not_found"
  | "not_professional"
  | "account_in_use"
  | "exchange_failed"
  | "subscribe_failed"
  | "not_connected"
  | "needs_reconnect"
  | "refresh_too_early"
  | "refresh_failed"
  | "unavailable";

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
  /** 'expired' también cuando el token ya venció por fecha aunque nadie lo haya notado */
  status: ChannelConnectionStatus | null;
  username: string | null;
  expiresAt: string | null;
  /** vence en menos de 7 días (y sigue vivo) */
  expiringSoon: boolean;
  lastError: string | null;
}

export interface InstagramConnectOptions {
  db: Db;
  connections: ChannelConnectionService;
  client: InstagramAccountClient;
  clock?: () => Date;
  log?: { warn(message: string): void };
}

const PROFESSIONAL = new Set(["business", "media_creator", "creator"]);

/** Tipos de cuenta que dan mensajería: profesionales (negocio o creador). */
export const isProfessionalAccount = (type: string | null) => type !== null && PROFESSIONAL.has(type.toLowerCase());

/** Conexión de Instagram por sitio: alta (OAuth ya hecho por la ruta), renovación, baja y estado. */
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
      if (!c) return { locationId: s.id, locationName: s.name, connected: false, status: null, username: null, expiresAt: null, expiringSoon: false, lastError: null };
      const exp = c.tokenExpiresAt?.getTime() ?? null;
      const dead = exp !== null && exp <= now;
      return {
        locationId: s.id,
        locationName: s.name,
        connected: true,
        status: c.status === "ok" && dead ? "expired" : c.status,
        username: c.displayName,
        expiresAt: c.tokenExpiresAt?.toISOString() ?? null,
        expiringSoon: c.status === "ok" && exp !== null && !dead && exp - now < INSTAGRAM_EXPIRING_SOON_MS,
        lastError: c.lastError,
      };
    });
  }

  /** ¿El sitio es de este negocio? (bajo RLS: un sitio ajeno no existe). */
  async siteExists(tenantId: string, locationId: string): Promise<boolean> {
    return withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId])).rowCount === 1);
  }

  /**
   * Termina la conexión de un sitio con el código del OAuth: código → token corto → token largo → datos de la cuenta →
   * guardar (cifrado) → suscribir los webhooks. Si la suscripción falla la conexión queda guardada en 'error'.
   */
  async complete(tenantId: string, locationId: string, code: string, redirectUri: string): Promise<{ username: string | null }> {
    if (!(await this.siteExists(tenantId, locationId))) throw new InstagramConnectError("location_not_found", "Sitio no encontrado");
    const { client, connections } = this.o;
    let issued, profile;
    try {
      const { shortToken } = await client.exchangeCode(code, redirectUri);
      issued = await client.longLived(shortToken);
      profile = await client.me(issued.token);
    } catch (err) {
      throw new InstagramConnectError("exchange_failed", err instanceof InstagramAccountError ? err.message : "No se pudo completar la conexión");
    }
    if (!isProfessionalAccount(profile.accountType)) {
      throw new InstagramConnectError("not_professional", "La cuenta de Instagram no es profesional");
    }
    let connection;
    try {
      connection = await connections.upsert(tenantId, {
        locationId,
        provider: "instagram",
        accountId: profile.userId,
        displayName: profile.username,
        token: issued.token,
        tokenExpiresAt: issued.expiresAt,
        tokenIssuedAt: this.clock(),
      });
    } catch (err) {
      // una cuenta pertenece a un solo sitio del mundo: el motivo no dice de quién es
      if (err instanceof ChannelConnectionError && err.reason === "account_taken") throw new InstagramConnectError("account_in_use", "Esa cuenta ya está conectada");
      throw err;
    }
    try {
      await client.subscribe(profile.userId, issued.token);
    } catch {
      await connections.markStatus(tenantId, connection.id, "error", INSTAGRAM_LAST_ERRORS.subscribe);
      throw new InstagramConnectError("subscribe_failed", "No se pudo suscribir a los mensajes");
    }
    return { username: profile.username };
  }

  /** Renovación pedida por el administrador. */
  async refreshSite(tenantId: string, locationId: string): Promise<void> {
    const c = await this.o.connections.get(tenantId, locationId, "instagram");
    if (!c) throw new InstagramConnectError("not_connected", "Este sitio no tiene Instagram conectado");
    await this.refreshConnection(tenantId, c.id, { manual: true });
  }

  /**
   * Renueva el token de una conexión (60 días más). Un rechazo de Meta deja la conexión en 'expired' o 'error' y no se
   * vuelve a intentar hasta reconectar; un fallo transitorio (red, 5xx) la deja como estaba para la próxima pasada.
   */
  async refreshConnection(tenantId: string, connectionId: string, opt: { manual?: boolean } = {}): Promise<{ expiresAt: Date }> {
    const { connections, client } = this.o;
    const c = await connections.getById(tenantId, connectionId);
    if (!c || c.provider !== "instagram") throw new InstagramConnectError("not_connected", "Conexión no encontrada");
    if (c.status !== "ok") throw new InstagramConnectError("needs_reconnect", "Hay que volver a conectar la cuenta");
    const now = this.clock();
    if (opt.manual && c.tokenIssuedAt && now.getTime() - c.tokenIssuedAt.getTime() < INSTAGRAM_MIN_REFRESH_AGE_MS) {
      throw new InstagramConnectError("refresh_too_early", "El acceso es muy reciente para renovarlo");
    }
    let token: string | null = null;
    try {
      token = await connections.readTokenById(tenantId, connectionId);
    } catch {
      token = null;
    }
    if (!token) {
      await connections.markStatus(tenantId, connectionId, "error", INSTAGRAM_LAST_ERRORS.unreadable);
      throw new InstagramConnectError("needs_reconnect", "No se pudo leer el acceso guardado");
    }
    try {
      const issued = await client.refresh(token);
      await connections.replaceToken(tenantId, connectionId, issued.token, issued.expiresAt, now);
      return { expiresAt: issued.expiresAt };
    } catch (err) {
      if (err instanceof InstagramAccountError && err.info.transient) {
        throw new InstagramConnectError("unavailable", "Instagram no respondió");
      }
      const dead = c.tokenExpiresAt !== null && c.tokenExpiresAt.getTime() <= now.getTime();
      await connections.markStatus(tenantId, connectionId, dead ? "expired" : "error", INSTAGRAM_LAST_ERRORS.refresh);
      throw new InstagramConnectError("refresh_failed", "Instagram rechazó la renovación");
    }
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

/** Conexiones de Instagram cuyo token toca renovar (función SECURITY DEFINER: solo ids). */
export async function instagramTokensDue(db: Db, now: Date, limit: number): Promise<{ tenantId: string; connectionId: string }[]> {
  const { rows } = await db.query("SELECT tenant_id, connection_id FROM channel_tokens_due('instagram', $1, make_interval(days => $2), $3)", [
    now,
    INSTAGRAM_REFRESH_WINDOW_DAYS,
    limit,
  ]);
  return rows.map((r) => ({ tenantId: r.tenant_id as string, connectionId: r.connection_id as string }));
}
