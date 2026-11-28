import { withTenant, type Db } from "../db/tenant.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { GoogleCalendarClient, type GoogleClientOptions } from "./google.js";

/**
 * Conexión de un negocio con su cuenta de Google (una por negocio). El refresh token se guarda
 * cifrado (AES-256-GCM, `crypto.ts`); la clave (`INTEGRATIONS_KEY`) la pone quien llama.
 */
export async function saveConnection(
  db: Db,
  tenantId: string,
  input: { accountEmail: string | null; refreshToken: string },
  key: string | Buffer,
): Promise<void> {
  const blob = encryptSecret(input.refreshToken, key);
  await withTenant(db, tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO calendar_connections (tenant_id, provider, account_email, refresh_token_enc, status, last_error)
       VALUES ($1, 'google', $2, $3, 'ok', NULL)
       ON CONFLICT (tenant_id) DO UPDATE
         SET account_email = EXCLUDED.account_email, refresh_token_enc = EXCLUDED.refresh_token_enc,
             status = 'ok', last_error = NULL, updated_at = now()`,
      [tenantId, input.accountEmail, blob],
    );
  });
}

/** El refresh token descifrado, o null si el negocio no tiene conexión. Nunca lo escribe en logs. */
export async function readRefreshToken(db: Db, tenantId: string, key: string | Buffer): Promise<string | null> {
  const blob = await withTenant(db, tenantId, async (tx) => {
    const { rows } = await tx.query("SELECT refresh_token_enc FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
    return (rows[0]?.refresh_token_enc as Buffer | undefined) ?? null;
  });
  return blob ? decryptSecret(blob, key) : null;
}

export interface GoogleFactoryOptions extends Omit<GoogleClientOptions, "refreshToken"> {
  db: Db;
  key: string | Buffer;
}

/**
 * Fábrica de clientes de Google por negocio: lee y descifra el token de su conexión y reutiliza el cliente
 * (con su access token en memoria) mientras el token guardado no cambie.
 */
export function googleClientFactory(o: GoogleFactoryOptions): (tenantId: string) => Promise<GoogleCalendarClient> {
  const { db, key, ...clientOpts } = o;
  const cache = new Map<string, { blob: string; client: GoogleCalendarClient }>();
  return async (tenantId) => {
    const blob = await withTenant(db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT refresh_token_enc FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
      return (rows[0]?.refresh_token_enc as Buffer | undefined) ?? null;
    });
    if (!blob) throw new Error("El negocio no tiene una cuenta de Google conectada");
    const stamp = blob.toString("base64");
    const hit = cache.get(tenantId);
    if (hit && hit.blob === stamp) return hit.client;
    const client = new GoogleCalendarClient({ ...clientOpts, refreshToken: decryptSecret(blob, key) });
    cache.set(tenantId, { blob: stamp, client });
    return client;
  };
}
