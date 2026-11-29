import { randomUUID } from "node:crypto";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { decryptSecret, encryptSecret } from "../integrations/crypto.js";
import type { ChannelProvider } from "./adapter.js";

export type ChannelConnectionStatus = "ok" | "expired" | "error" | "disabled";

/** Lo que se sabe de una conexión; el token nunca sale de aquí salvo por `readToken`. */
/**
 * AAD de lo cifrado en `channel_connections`. Las conexiones propias de WhatsApp guardan tres secretos en la misma fila y
 * cada uno lleva su propio AAD (`<id>:token`, `:secret`, `:verify`): un blob copiado de una columna a otra no se descifra.
 * Las filas del camino de siempre (Instagram, Messenger, WhatsApp de plataforma) conservan el AAD = id.
 */
export type OwnSecretKind = "token" | "secret" | "verify";
export const ownSecretAad = (id: string, kind: OwnSecretKind) => `${id}:${kind}`;
/** AAD del token de una fila según su modo. */
export const tokenAad = (id: string, mode: string) => (mode === "own" ? ownSecretAad(id, "token") : id);

export interface ChannelConnection {
  id: string;
  locationId: string;
  provider: ChannelProvider;
  accountId: string;
  displayName: string | null;
  status: ChannelConnectionStatus;
  lastError: string | null;
  tokenExpiresAt: Date | null;
  /** cuándo se obtuvo o renovó el token */
  tokenIssuedAt: Date | null;
  hasToken: boolean;
  /** 'own' = conexión propia de WhatsApp (app de Meta, secreto y webhook propios); 'platform' = el camino de siempre */
  mode: "platform" | "own";
  /** datos públicos de la cuenta (WhatsApp propia: waba_id, display_phone_number, verified_name, quality_rating) */
  meta: Record<string, unknown>;
}

export class ChannelConnectionError extends Error {
  constructor(
    public reason: "encryption_unavailable" | "account_taken" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "ChannelConnectionError";
  }
}

function map(r: any): ChannelConnection {
  return {
    id: r.id,
    locationId: r.location_id,
    provider: r.provider,
    accountId: r.external_account_id,
    displayName: r.display_name,
    status: r.status,
    lastError: r.last_error,
    tokenExpiresAt: r.token_expires_at,
    tokenIssuedAt: r.token_issued_at ?? null,
    hasToken: r.token_enc != null,
    mode: r.mode ?? "platform",
    meta: r.meta && typeof r.meta === "object" ? r.meta : {},
  };
}

/**
 * Credenciales por sitio de los canales de mensajería. El token se guarda cifrado con AES-256-GCM
 * (`integrations/crypto.ts`) y AAD = id de la conexión: un blob copiado a otra fila no se descifra.
 *
 * Necesita `INTEGRATIONS_KEY` (`key`). Sin ella el modo por sitio no existe: no se pueden guardar tokens
 * (`encryption_unavailable`) y WhatsApp sigue con el token global del entorno, igual que siempre.
 */
export class ChannelConnectionService {
  constructor(
    private db: Db,
    private key?: string | Buffer | null,
  ) {}

  /** ¿Hay clave para guardar tokens por sitio? */
  get available(): boolean {
    return !!this.key;
  }

  /**
   * Crea o reemplaza la conexión del sitio en ese canal (una por sitio y canal). Con `token` lo cifra; sin él
   * conserva el que ya hubiera. Siempre queda en estado 'ok'. Devuelve el id.
   */
  async upsert(
    tenantId: string,
    a: {
      locationId: string;
      provider: ChannelProvider;
      accountId: string;
      displayName?: string | null;
      token?: string | null;
      tokenExpiresAt?: Date | null;
      /** cuándo se obtuvo el token (por defecto, ahora) */
      tokenIssuedAt?: Date | null;
    },
  ): Promise<ChannelConnection> {
    if (a.token && !this.key) {
      throw new ChannelConnectionError("encryption_unavailable", "Falta INTEGRATIONS_KEY: no se pueden guardar tokens por sitio");
    }
    try {
      return await withTenant(this.db, tenantId, async (tx) => {
        // serializa los reemplazos del mismo sitio y canal: el id (y por tanto el AAD) no puede cambiar a medias
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`channel_conn:${a.locationId}:${a.provider}`]);
        const existing = await tx.query("SELECT id, token_enc, token_issued_at FROM channel_connections WHERE location_id = $1 AND provider = $2", [
          a.locationId,
          a.provider,
        ]);
        const id: string = existing.rows[0]?.id ?? randomUUID();
        const blob = a.token ? encryptSecret(a.token, this.key!, id) : (existing.rows[0]?.token_enc ?? null);
        const issuedAt = a.token ? (a.tokenIssuedAt ?? new Date()) : (existing.rows[0]?.token_issued_at ?? null);
        const { rows } = await tx.query(
          `INSERT INTO channel_connections
             (id, tenant_id, location_id, provider, external_account_id, display_name, token_enc, token_expires_at, token_issued_at, status, last_error)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ok', NULL)
           ON CONFLICT (location_id, provider) DO UPDATE
             SET external_account_id = EXCLUDED.external_account_id, display_name = EXCLUDED.display_name,
                 token_enc = EXCLUDED.token_enc, token_expires_at = EXCLUDED.token_expires_at, token_issued_at = EXCLUDED.token_issued_at,
                 -- este alta es del camino de siempre: si el sitio tenía una conexión propia, deja de serlo (y pierde su clave y secretos)
                 mode = 'platform', webhook_key = NULL, secret_enc = NULL, verify_token_enc = NULL, meta = '{}',
                 status = 'ok', last_error = NULL, updated_at = now()
           RETURNING *`,
          [id, tenantId, a.locationId, a.provider, a.accountId, a.displayName ?? null, blob, a.tokenExpiresAt ?? null, issuedAt],
        );
        return map(rows[0]);
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new ChannelConnectionError("account_taken", "Esa cuenta ya está conectada a otro sitio");
      }
      throw err;
    }
  }

  async get(tenantId: string, locationId: string, provider: ChannelProvider): Promise<ChannelConnection | null> {
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT * FROM channel_connections WHERE location_id = $1 AND provider = $2", [locationId, provider]);
      return rows[0] ? map(rows[0]) : null;
    });
  }

  async getById(tenantId: string, id: string): Promise<ChannelConnection | null> {
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT * FROM channel_connections WHERE id = $1", [id]);
      return rows[0] ? map(rows[0]) : null;
    });
  }

  /** Las conexiones de un canal en todos los sitios del negocio (sin tokens). */
  async list(tenantId: string, provider: ChannelProvider): Promise<ChannelConnection[]> {
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT * FROM channel_connections WHERE provider = $1 ORDER BY created_at, id", [provider]);
      return rows.map(map);
    });
  }

  /** El token descifrado de una conexión por su id (para renovarlo o darlo de baja), o null. */
  async readTokenById(tenantId: string, id: string): Promise<string | null> {
    if (!this.key) return null;
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT id, mode, token_enc FROM channel_connections WHERE id = $1", [id]);
      return rows[0]?.token_enc ? decryptSecret(rows[0].token_enc, this.key!, tokenAad(rows[0].id, rows[0].mode)) : null;
    });
  }

  /** Guarda un token renovado (cifrado con el AAD de la misma fila) y deja la conexión 'ok'. */
  async replaceToken(tenantId: string, id: string, token: string, expiresAt: Date, issuedAt: Date): Promise<void> {
    if (!this.key) throw new ChannelConnectionError("encryption_unavailable", "Falta INTEGRATIONS_KEY: no se pueden guardar tokens por sitio");
    const blob = encryptSecret(token, this.key, id);
    const { rowCount } = await withTenant(this.db, tenantId, (tx) =>
      tx.query(
        // solo filas del camino de siempre (AAD = id): una conexión propia de WhatsApp no se renueva por aquí
        "UPDATE channel_connections SET token_enc = $2, token_expires_at = $3, token_issued_at = $4, status = 'ok', last_error = NULL, updated_at = now() WHERE id = $1 AND mode = 'platform'",
        [id, blob, expiresAt, issuedAt],
      ),
    );
    if (!rowCount) throw new ChannelConnectionError("not_found", "Conexión no encontrada");
  }

  /** Borra la conexión (y con ella el token cifrado). Devuelve si existía. */
  async remove(tenantId: string, id: string): Promise<boolean> {
    const { rowCount } = await withTenant(this.db, tenantId, (tx) => tx.query("DELETE FROM channel_connections WHERE id = $1", [id]));
    return !!rowCount;
  }

  /** Cambia el estado (un token vencido o rechazado por Meta deja la conexión visible en error). */
  async markStatus(tenantId: string, id: string, status: ChannelConnectionStatus, lastError?: string | null): Promise<void> {
    const { rowCount } = await withTenant(this.db, tenantId, (tx) =>
      tx.query("UPDATE channel_connections SET status = $2, last_error = $3, updated_at = now() WHERE id = $1", [
        id,
        status,
        status === "ok" || !lastError ? null : lastError.slice(0, 500),
      ]),
    );
    if (!rowCount) throw new ChannelConnectionError("not_found", "Conexión no encontrada");
  }

  /**
   * Marca el estado de la conexión de una cuenta externa cuando el canal rechaza su token (el envío no conoce
   * el negocio: se resuelve con `resolve_channel_location`, que solo ve conexiones 'ok'). Si la cuenta ya no
   * está 'ok' (otra falla la marcó antes, o se desconectó) no hace nada. Devuelve si cambió algo.
   */
  async markAccountStatus(provider: ChannelProvider, accountId: string, status: Exclude<ChannelConnectionStatus, "ok">, lastError: string): Promise<boolean> {
    const { rows } = await this.db.query("SELECT * FROM resolve_channel_location($1, $2)", [provider, accountId]);
    const loc = rows[0];
    if (!loc) return false;
    const { rowCount } = await withTenant(this.db, loc.tenant_id, (tx) =>
      tx.query(
        `UPDATE channel_connections SET status = $4, last_error = $5, updated_at = now()
          WHERE provider = $1 AND external_account_id = $2 AND location_id = $3 AND status = 'ok'`,
        [provider, accountId, loc.location_id, status, lastError.slice(0, 500)],
      ),
    );
    return !!rowCount;
  }

  /** El token descifrado de la conexión de ese sitio y canal, o null si no tiene (o no hay clave). */
  async readToken(tenantId: string, locationId: string, provider: ChannelProvider): Promise<string | null> {
    return withTenant(this.db, tenantId, (tx) => readConnectionToken(tx, locationId, provider, this.key));
  }

  /**
   * El token por sitio de una cuenta externa (lo que recibe el emisor sin conocer el negocio): resuelve el sitio
   * con `resolve_channel_location` (solo conexiones 'ok') y descifra. null si la cuenta no tiene token propio.
   */
  async tokenForAccount(provider: ChannelProvider, accountId: string): Promise<string | null> {
    if (!this.key) return null;
    const { rows } = await this.db.query("SELECT * FROM resolve_channel_location($1, $2)", [provider, accountId]);
    const loc = rows[0];
    if (!loc) return null;
    return withTenant(this.db, loc.tenant_id, async (tx) => {
      const r = await tx.query(
        "SELECT id, mode, token_enc FROM channel_connections WHERE provider = $1 AND external_account_id = $2 AND location_id = $3",
        [provider, accountId, loc.location_id],
      );
      return r.rows[0]?.token_enc ? decryptSecret(r.rows[0].token_enc, this.key!, tokenAad(r.rows[0].id, r.rows[0].mode)) : null;
    });
  }
}

/** Token descifrado dentro de una transacción de negocio; null si no hay conexión, token o clave. */
export async function readConnectionToken(
  tx: Tx,
  locationId: string,
  provider: ChannelProvider,
  key?: string | Buffer | null,
): Promise<string | null> {
  if (!key) return null;
  const { rows } = await tx.query("SELECT id, mode, token_enc FROM channel_connections WHERE location_id = $1 AND provider = $2", [
    locationId,
    provider,
  ]);
  return rows[0]?.token_enc ? decryptSecret(rows[0].token_enc, key, tokenAad(rows[0].id, rows[0].mode)) : null;
}

/**
 * Token para el emisor de WhatsApp: el del sitio si lo tiene; si no, el global del entorno (`WA_ACCESS_TOKEN`).
 * Una cuenta con conexión que no está 'ok' no resuelve sitio, así que cae al global: el camino por sitio es
 * adicional, no reemplaza al de siempre.
 */
export function whatsappAccessToken(connections: ChannelConnectionService | undefined, envToken: string) {
  return async (phoneNumberId: string): Promise<string> => (await connections?.tokenForAccount("whatsapp", phoneNumberId)) ?? envToken;
}
