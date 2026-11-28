import type { GoogleCalendarItem, GoogleLinkInfo, GoogleLinkPatch, GoogleLinkPut, GoogleStatus } from "@hablahora/contracts";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import type { CalendarSyncService } from "./calendar-sync.js";
import { saveConnection, readRefreshToken } from "./calendar-connection.js";
import { SecretCryptoError } from "./crypto.js";
import {
  GOOGLE_SCOPES,
  GoogleApiError,
  GoogleAuthRevokedError,
  GoogleCalendarClient,
  type GoogleClientOptions,
} from "./google.js";

/**
 * Administración de la integración con Google Calendar de un negocio: estado, calendarios de la cuenta, vínculos
 * recurso -> calendario, conexión y desconexión. Todo pasa por `withTenant()`; ningún resultado incluye tokens
 * ni el título de eventos (no se guardan).
 */

export type GoogleIntegrationReason =
  | "not_found"
  | "google_not_connected"
  | "google_auth_revoked"
  | "google_calendar_not_found"
  | "google_calendar_read_only"
  | "google_unavailable"
  // solo del canje del código (la API lo traduce a un motivo del callback)
  | "no_refresh_token"
  | "missing_scopes"
  | "exchange_failed";

export class GoogleIntegrationError extends Error {
  constructor(
    readonly reason: GoogleIntegrationReason,
    message: string,
  ) {
    super(message);
    this.name = "GoogleIntegrationError";
  }
}

export interface GoogleIntegrationOptions {
  db: Db;
  /** INTEGRATIONS_KEY (base64, 32 bytes) */
  key: string | Buffer;
  /** credenciales y URL base del cliente de Google (sin token de refresco) */
  client: Omit<GoogleClientOptions, "refreshToken">;
  /** cliente autenticado del negocio (el mismo que usa el motor de sincronización) */
  clientFor: ((tenantId: string) => Promise<GoogleCalendarClient>) & {
    /** olvida el cliente en memoria del negocio (lo trae `googleClientFactory`) */
    forget?: (tenantId: string) => void;
  };
  sync: CalendarSyncService;
  clock?: () => Date;
}

/** Vínculos que toca importar (función SECURITY DEFINER: solo ids). */
export async function calendarSyncDue(db: Db, limit: number, now: Date = new Date()): Promise<{ tenantId: string; linkId: string }[]> {
  const { rows } = await db.query("SELECT tenant_id, link_id FROM calendar_sync_due($1, $2)", [now, limit]);
  return rows.map((r) => ({ tenantId: r.tenant_id as string, linkId: r.link_id as string }));
}

/** Vínculos con el espejo encendido y la cuenta en buen estado (solo ids). */
export async function calendarMirrorDue(db: Db, limit: number): Promise<{ tenantId: string; linkId: string }[]> {
  const { rows } = await db.query("SELECT tenant_id, link_id FROM calendar_mirror_due($1)", [limit]);
  return rows.map((r) => ({ tenantId: r.tenant_id as string, linkId: r.link_id as string }));
}

const WRITE_ROLES = new Set(["owner", "writer"]);
/** Vínculos que una pasada manual recorre como máximo. */
const MANUAL_SYNC_MAX_LINKS = 50;

export class GoogleIntegrationService {
  private readonly db: Db;
  private readonly key: string | Buffer;
  private readonly client: GoogleIntegrationOptions["client"];
  private readonly clientFor: GoogleIntegrationOptions["clientFor"];
  private readonly sync: CalendarSyncService;
  private readonly clock: () => Date;

  constructor(o: GoogleIntegrationOptions) {
    this.db = o.db;
    this.key = o.key;
    this.client = o.client;
    this.clientFor = o.clientFor;
    this.sync = o.sync;
    this.clock = o.clock ?? (() => new Date());
  }

  // ---------- lectura ----------

  async status(tenantId: string): Promise<Extract<GoogleStatus, { configured: true }>> {
    return withTenant(this.db, tenantId, async (tx) => {
      const conn = (await tx.query("SELECT account_email, status, last_error FROM calendar_connections WHERE tenant_id = $1", [tenantId])).rows[0];
      return {
        configured: true as const,
        connected: !!conn,
        accountEmail: (conn?.account_email as string | null) ?? null,
        status: (conn?.status as "ok" | "revoked" | "error" | undefined) ?? null,
        lastError: (conn?.last_error as string | null) ?? null,
        links: await this.linkInfos(tx, null),
      };
    });
  }

  private async linkInfos(tx: Tx, resourceId: string | null): Promise<GoogleLinkInfo[]> {
    const { rows } = await tx.query(
      `SELECT l.resource_id, r.name AS resource_name, l.calendar_id, l.calendar_name, l.mirror, l.import, l.status,
              l.last_synced_at, l.last_error
         FROM calendar_links l JOIN resources r ON r.id = l.resource_id
        WHERE ($1::uuid IS NULL OR l.resource_id = $1)
        ORDER BY r.name, l.id`,
      [resourceId],
    );
    return rows.map((r) => ({
      resourceId: r.resource_id,
      resourceName: r.resource_name,
      calendarId: r.calendar_id,
      calendarName: r.calendar_name ?? null,
      mirror: r.mirror,
      import: r.import,
      status: r.status,
      lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : null,
      lastError: r.last_error ?? null,
    }));
  }

  /** Calendarios de la cuenta conectada. */
  async listCalendars(tenantId: string): Promise<GoogleCalendarItem[]> {
    const status = await this.connectionStatus(tenantId);
    if (!status) throw new GoogleIntegrationError("google_not_connected", "No hay una cuenta de Google conectada");
    if (status !== "ok") throw new GoogleIntegrationError("google_auth_revoked", "Google revocó el acceso: vuelve a conectar la cuenta");
    try {
      const client = await this.clientFor(tenantId);
      return await client.listCalendars();
    } catch (err) {
      throw await this.translate(tenantId, err);
    }
  }

  private async connectionStatus(tenantId: string): Promise<"ok" | "revoked" | "error" | null> {
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT status FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
      return rows[0]?.status ?? null;
    });
  }

  // ---------- vínculos ----------

  /** Vincula (o cambia el calendario de) un recurso. Un recurso, un calendario; un calendario puede servir a varios. */
  async link(tenantId: string, resourceId: string, input: GoogleLinkPut): Promise<GoogleLinkInfo> {
    await this.requireResource(tenantId, resourceId);
    const calendars = await this.listCalendars(tenantId);
    const cal = calendars.find((c) => c.id === input.calendarId);
    if (!cal) throw new GoogleIntegrationError("google_calendar_not_found", "Ese calendario no está en la cuenta conectada");
    const mirror = input.mirror ?? true;
    const imp = input.import ?? true;
    if (mirror && !WRITE_ROLES.has(cal.accessRole)) {
      throw new GoogleIntegrationError("google_calendar_read_only", "Ese calendario es de solo lectura: comparte su edición con la cuenta o apaga \"copiar reservas\"");
    }
    const now = this.clock();
    await withTenant(this.db, tenantId, async (tx) => {
      const existing = (await tx.query("SELECT id, calendar_id FROM calendar_links WHERE resource_id = $1 FOR UPDATE", [resourceId])).rows[0];
      if (!existing) {
        await tx.query(
          `INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, calendar_name, mirror, import, next_sync_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [tenantId, resourceId, cal.id, cal.name.slice(0, 300), mirror, imp, now],
        );
        return;
      }
      const sameCalendar = existing.calendar_id === cal.id;
      if (!sameCalendar) {
        // otro calendario: lo importado y lo copiado del anterior ya no vale (los eventos ya creados se quedan en Google)
        await tx.query("DELETE FROM external_busy WHERE link_id = $1", [existing.id]);
        await tx.query("DELETE FROM booking_calendar_events WHERE link_id = $1", [existing.id]);
      } else if (!imp) {
        await tx.query("DELETE FROM external_busy WHERE link_id = $1", [existing.id]);
      }
      await tx.query(
        `UPDATE calendar_links
            SET calendar_id = $2, calendar_name = $3, mirror = $4, import = $5,
                sync_token = CASE WHEN $6 THEN NULL ELSE sync_token END,
                full_synced_at = CASE WHEN $6 THEN NULL ELSE full_synced_at END,
                status = 'ok', last_error = NULL, attempts = 0, next_sync_at = $7, updated_at = $7
          WHERE id = $1`,
        [existing.id, cal.id, cal.name.slice(0, 300), mirror, imp, !sameCalendar || !imp, now],
      );
    });
    return this.linkInfo(tenantId, resourceId);
  }

  /** Cambia solo las opciones. Apagar la importación borra los bloqueos; apagar el espejo conserva lo copiado. */
  async updateLink(tenantId: string, resourceId: string, patch: GoogleLinkPatch): Promise<GoogleLinkInfo> {
    const now = this.clock();
    if (patch.mirror === true) {
      // encender el espejo exige poder escribir en el calendario (la misma regla que al vincular)
      const calendarId = await withTenant(
        this.db,
        tenantId,
        async (tx) => (await tx.query("SELECT calendar_id FROM calendar_links WHERE resource_id = $1", [resourceId])).rows[0]?.calendar_id as string | undefined,
      );
      if (!calendarId) throw new GoogleIntegrationError("not_found", "Ese recurso no está vinculado a un calendario");
      const cal = (await this.listCalendars(tenantId)).find((c) => c.id === calendarId);
      if (!cal) throw new GoogleIntegrationError("google_calendar_not_found", "Ese calendario ya no está en la cuenta conectada");
      if (!WRITE_ROLES.has(cal.accessRole)) {
        throw new GoogleIntegrationError("google_calendar_read_only", "Ese calendario es de solo lectura: comparte su edición con la cuenta o apaga \"copiar reservas\"");
      }
    }
    await withTenant(this.db, tenantId, async (tx) => {
      const l = (await tx.query("SELECT id, mirror, import FROM calendar_links WHERE resource_id = $1 FOR UPDATE", [resourceId])).rows[0];
      if (!l) throw new GoogleIntegrationError("not_found", "Ese recurso no está vinculado a un calendario");
      const mirror = patch.mirror ?? l.mirror;
      const imp = patch.import ?? l.import;
      if (l.import && !imp) {
        await tx.query("DELETE FROM external_busy WHERE link_id = $1", [l.id]);
        await tx.query("UPDATE calendar_links SET sync_token = NULL, full_synced_at = NULL WHERE id = $1", [l.id]);
      }
      await tx.query("UPDATE calendar_links SET mirror = $2, import = $3, next_sync_at = $4, updated_at = $4 WHERE id = $1", [
        l.id,
        mirror,
        imp,
        now,
      ]);
    });
    return this.linkInfo(tenantId, resourceId);
  }

  /** Desvincula: borra lo importado y lo registrado del espejo. Los eventos ya creados quedan en Google. */
  async unlink(tenantId: string, resourceId: string): Promise<boolean> {
    return withTenant(this.db, tenantId, async (tx) => {
      const l = (await tx.query("SELECT id FROM calendar_links WHERE resource_id = $1 FOR UPDATE", [resourceId])).rows[0];
      if (!l) return false;
      await tx.query("DELETE FROM external_busy WHERE link_id = $1", [l.id]);
      await tx.query("DELETE FROM booking_calendar_events WHERE link_id = $1", [l.id]);
      await tx.query("DELETE FROM calendar_links WHERE id = $1", [l.id]);
      return true;
    });
  }

  private async requireResource(tenantId: string, resourceId: string): Promise<void> {
    const ok = await withTenant(this.db, tenantId, async (tx) => (await tx.query("SELECT 1 FROM resources WHERE id = $1", [resourceId])).rowCount);
    if (!ok) throw new GoogleIntegrationError("not_found", "Recurso no encontrado");
  }

  private async linkInfo(tenantId: string, resourceId: string): Promise<GoogleLinkInfo> {
    const info = await withTenant(this.db, tenantId, (tx) => this.linkInfos(tx, resourceId));
    if (!info[0]) throw new GoogleIntegrationError("not_found", "Ese recurso no está vinculado a un calendario");
    return info[0];
  }

  /** El id del vínculo de un recurso (para lanzar su sincronización), o null. */
  async linkId(tenantId: string, resourceId: string): Promise<string | null> {
    return withTenant(this.db, tenantId, async (tx) => (await tx.query("SELECT id FROM calendar_links WHERE resource_id = $1", [resourceId])).rows[0]?.id ?? null);
  }

  // ---------- conexión ----------

  /**
   * Termina el OAuth: canjea el código, exige el token de refresco y los dos alcances, y guarda la conexión
   * cifrada. Si la cuenta es otra que la anterior, los vínculos (que apuntaban a calendarios de la otra) se
   * borran; con la misma cuenta, los que estaban en error por la revocación vuelven a intentarse.
   */
  async completeConnection(tenantId: string, code: string, redirectUri: string): Promise<{ accountEmail: string | null }> {
    const exchanger = new GoogleCalendarClient(this.client);
    let tokens;
    try {
      tokens = await exchanger.exchangeCode(code, redirectUri);
    } catch {
      throw new GoogleIntegrationError("exchange_failed", "Google no aceptó el código de autorización");
    }
    if (!tokens.refreshToken) {
      throw new GoogleIntegrationError("no_refresh_token", "Google no entregó un token de acceso permanente: vuelve a conectar y acepta todos los permisos");
    }
    const granted = new Set(tokens.scope.split(/\s+/));
    if (!GOOGLE_SCOPES.every((s) => granted.has(s))) {
      throw new GoogleIntegrationError("missing_scopes", "Faltan permisos de Google Calendar: vuelve a conectar y acepta todos los permisos");
    }
    // el correo de la cuenta es el id de su calendario principal (evita pedir más alcances)
    let accountEmail: string | null = null;
    try {
      const calendars = await new GoogleCalendarClient({ ...this.client, refreshToken: tokens.refreshToken }).listCalendars();
      const primary = calendars.find((c) => c.primary)?.id;
      accountEmail = primary && primary.includes("@") ? primary.slice(0, 320) : null;
    } catch {
      accountEmail = null;
    }
    const previous = await withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT account_email FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
      return rows[0] ? { email: (rows[0].account_email as string | null) ?? null } : null;
    });
    await saveConnection(this.db, tenantId, { accountEmail, refreshToken: tokens.refreshToken }, this.key);
    this.clientFor.forget?.(tenantId); // la conexión se reemplazó: el cliente en memoria tiene el token anterior
    const now = this.clock();
    await withTenant(this.db, tenantId, async (tx) => {
      if (previous && previous.email !== accountEmail) {
        await tx.query("DELETE FROM calendar_links WHERE tenant_id = $1", [tenantId]); // cascada: bloqueos y copias
      } else {
        await tx.query(
          "UPDATE calendar_links SET status = 'ok', last_error = NULL, attempts = 0, next_sync_at = $2 WHERE tenant_id = $1 AND status = 'error'",
          [tenantId, now],
        );
      }
    });
    return { accountEmail };
  }

  /**
   * Desconecta: revoca el token en Google (mejor esfuerzo: si falla igual se borra) y elimina conexión, vínculos,
   * bloqueos y registros del espejo. Los eventos ya creados quedan en Google. false si no había conexión.
   */
  async disconnect(tenantId: string): Promise<boolean> {
    if (!(await this.connectionStatus(tenantId))) return false;
    try {
      const token = await readRefreshToken(this.db, tenantId, this.key);
      if (token) await new GoogleCalendarClient({ ...this.client, refreshToken: token }).revokeToken();
    } catch {
      // ya revocado, sin red o clave distinta: se borra igual
    }
    await withTenant(this.db, tenantId, async (tx) => {
      await tx.query("DELETE FROM calendar_links WHERE tenant_id = $1", [tenantId]); // cascada: external_busy y booking_calendar_events
      await tx.query("DELETE FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
    });
    this.clientFor.forget?.(tenantId); // ningún cliente (ni su token en memoria) sobrevive a la desconexión
    return true;
  }

  // ---------- sincronización ----------

  /** Importa y espeja un vínculo ahora (nunca lanza). */
  async syncLinkNow(tenantId: string, linkId: string): Promise<{ ok: boolean }> {
    const a = await this.sync.syncLink(tenantId, linkId);
    const b = await this.sync.mirrorLink(tenantId, linkId);
    return { ok: a.ok && b.ok };
  }

  /** Pasada manual de todos los vínculos del negocio (los que estaban en error se reintentan). Acotada. */
  async syncNow(tenantId: string): Promise<{ links: number; synced: number; failed: number }> {
    const now = this.clock();
    const ids = await withTenant(this.db, tenantId, async (tx) => {
      const conn = (await tx.query("SELECT status FROM calendar_connections WHERE tenant_id = $1", [tenantId])).rows[0];
      if (conn?.status !== "ok") return [] as string[];
      await tx.query("UPDATE calendar_links SET status = 'ok', attempts = 0, last_error = NULL, next_sync_at = $2 WHERE tenant_id = $1 AND status = 'error'", [
        tenantId,
        now,
      ]);
      // el menos reciente primero: con más vínculos que el lote, las pasadas sucesivas los recorren todos
      const { rows } = await tx.query(
        "SELECT id FROM calendar_links ORDER BY coalesce(last_manual_sync_at, 'epoch'::timestamptz), id LIMIT $1",
        [MANUAL_SYNC_MAX_LINKS],
      );
      const picked = rows.map((r) => r.id as string);
      if (picked.length) await tx.query("UPDATE calendar_links SET last_manual_sync_at = $2 WHERE id = ANY($1::uuid[])", [picked, now]);
      return picked;
    });
    let synced = 0;
    for (const id of ids) {
      if ((await this.syncLinkNow(tenantId, id)).ok) synced++;
    }
    return { links: ids.length, synced, failed: ids.length - synced };
  }

  // ---------- errores ----------

  private async translate(tenantId: string, err: unknown): Promise<GoogleIntegrationError> {
    if (err instanceof GoogleAuthRevokedError || err instanceof SecretCryptoError) {
      const revoked = err instanceof GoogleAuthRevokedError;
      const message = revoked ? "Google revocó el acceso: vuelve a conectar la cuenta" : "No se pudo leer la conexión guardada: vuelve a conectar la cuenta";
      await withTenant(this.db, tenantId, async (tx) => {
        await tx.query("UPDATE calendar_connections SET status = $2, last_error = $3, updated_at = now() WHERE tenant_id = $1", [
          tenantId,
          revoked ? "revoked" : "error",
          message,
        ]);
        await tx.query("UPDATE calendar_links SET status = 'error', last_error = $2, updated_at = now() WHERE tenant_id = $1", [tenantId, message]);
      }).catch(() => {});
      return new GoogleIntegrationError("google_auth_revoked", message);
    }
    if (err instanceof GoogleIntegrationError) return err;
    if (err instanceof GoogleApiError) return new GoogleIntegrationError("google_unavailable", "Google no respondió: intenta de nuevo en unos minutos");
    return new GoogleIntegrationError("google_unavailable", "No se pudo consultar Google");
  }
}
