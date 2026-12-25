import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { SecretCryptoError } from "./crypto.js";
import {
  GoogleApiError,
  GoogleAuthRevokedError,
  GoogleSyncTokenExpiredError,
  GoogleTransientError,
  type GoogleEvent,
  type GoogleEventInput,
} from "./google.js";

/**
 * Sincronización con Google Calendar, en dos sentidos y siempre fuera del camino de una reserva:
 *
 *  - `syncLink` IMPORTA: las horas ocupadas del calendario del negocio pasan a `external_busy`
 *    (solo el periodo; jamás el título ni la descripción) y bloquean la disponibilidad del recurso.
 *  - `mirrorLink` ESPEJA: reconcilia las reservas del recurso contra lo ya copiado a Google
 *    (`booking_calendar_events`) y crea, corrige o borra eventos. Compara estados en vez de enganchar
 *    cada camino que cambia una reserva (cliente, equipo, vencimiento por SQL), así que es robusto a todos.
 *
 * Ninguno lanza: devuelven un resultado y guardan el estado/errores en la base. No hay transacciones
 * abiertas mientras se espera a Google.
 */

/** Lo que el motor necesita de Google (lo cumple `GoogleCalendarClient`; los tests pasan uno falso). */
export interface CalendarApi {
  listEvents(a: {
    calendarId: string;
    syncToken?: string | null;
    timeMin?: Date;
    timeMax?: Date;
  }): Promise<{ events: GoogleEvent[]; nextSyncToken: string | null }>;
  /** el evento de una reserva (por su marca privada), para no duplicarlo al reintentar */
  findEventByBooking(calendarId: string, bookingId: string): Promise<{ id: string } | null>;
  insertEvent(calendarId: string, event: GoogleEventInput): Promise<{ id: string }>;
  patchEvent(calendarId: string, eventId: string, event: GoogleEventInput): Promise<void>;
  deleteEvent(calendarId: string, eventId: string): Promise<void>;
}

export interface CalendarLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface CalendarLinkRow {
  id: string;
  tenantId: string;
  resourceId: string;
  calendarId: string;
  mirror: boolean;
  import: boolean;
  syncToken: string | null;
  fullSyncedAt: Date | null;
  attempts: number;
}

export interface CalendarSyncOptions {
  db: Db;
  /** cliente de Google del negocio (ya autenticado). Puede lanzar si no hay conexión. */
  clientFor: (tenantId: string, link: CalendarLinkRow) => Promise<CalendarApi>;
  clock?: () => Date;
  logger?: CalendarLogger;
  /** si viene, los eventos copiados incluyen "Ver en HablaHora: <url>" */
  consoleUrl?: string;
  /** nombre de la marca de la instalación en esos textos; por defecto, HablaHora */
  brandName?: string;
  /** máximo de operaciones contra Google por pasada del espejo */
  mirrorBatch?: number;
}

export type SyncStatus = "synced" | "skipped" | "retry" | "error" | "revoked";

export interface SyncResult {
  ok: boolean;
  status: SyncStatus;
  /** true si se rehízo todo el calendario (primera vez, token vencido o repaso diario) */
  full?: boolean;
  upserted?: number;
  removed?: number;
  error?: string;
}

export interface MirrorResult {
  ok: boolean;
  status: SyncStatus;
  created: number;
  patched: number;
  deleted: number;
  failed: number;
  /** operaciones que quedaron para la próxima pasada (lote acotado o en espera de reintento) */
  remaining: number;
  error?: string;
}

/** Cada cuánto se consulta Google por vínculo. */
export const SYNC_INTERVAL_MS = 2 * 60_000;
/**
 * Con `syncToken` Google no admite ventana de fechas: la que se fijó en la primera consulta no avanza.
 * Por eso se rehace la importación completa una vez al día.
 */
export const FULL_RESYNC_MS = 24 * 3600_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3600_000;
const DEFAULT_MAX_ADVANCE_DAYS = 60;
const DAY_MS = 86_400_000;
/** Reservas terminadas hace menos de esto siguen reconciliándose (un cambio de última hora). */
const MIRROR_PAST_GRACE_MS = DAY_MS;

export function backoffMs(attempts: number, retryAfterSec?: number): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts));
  return Math.max(exp, retryAfterSec ? Math.min(retryAfterSec * 1000, BACKOFF_CAP_MS) : 0);
}

/**
 * Intervalo ocupado que representa un evento de Google, o null si no debe bloquear nada:
 * cancelado, "libre" (transparent), creado por HablaHora (el espejo no se bloquea a sí mismo) o inválido.
 * Los de día completo van de la medianoche local de la zona del recurso a la del día de fin (exclusivo en Google).
 */
export function eventBusyPeriod(ev: GoogleEvent, timezone: string): { start: Date; end: Date } | null {
  if (ev.status === "cancelled") return null;
  if (ev.transparency === "transparent") return null;
  if (ev.extendedProperties?.private?.hablahoraBooking) return null;
  const s = ev.start;
  const e = ev.end;
  if (!s) return null;
  if (s.dateTime) {
    const start = new Date(s.dateTime);
    const end = new Date(e?.dateTime ?? "");
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;
    return { start, end };
  }
  if (s.date) {
    const start = DateTime.fromISO(s.date, { zone: timezone }).startOf("day");
    if (!start.isValid) return null;
    let end = e?.date ? DateTime.fromISO(e.date, { zone: timezone }).startOf("day") : start.plus({ days: 1 });
    if (!end.isValid || end <= start) end = start.plus({ days: 1 });
    return { start: start.toJSDate(), end: end.toJSDate() };
  }
  return null;
}

const short = (s: string) => s.slice(0, 480);

export class CalendarSyncService {
  private readonly db: Db;
  private readonly clientFor: CalendarSyncOptions["clientFor"];
  private readonly clock: () => Date;
  private readonly logger?: CalendarLogger;
  private readonly consoleUrl?: string;
  private readonly brandName: string;
  private readonly mirrorBatch: number;
  /** vínculos en curso en este proceso: evita que dos pasadas se pisen (un solo proceso, como KeyedQueue) */
  private readonly running = new Set<string>();

  constructor(o: CalendarSyncOptions) {
    this.db = o.db;
    this.clientFor = o.clientFor;
    this.clock = o.clock ?? (() => new Date());
    this.logger = o.logger;
    this.consoleUrl = o.consoleUrl;
    this.brandName = o.brandName ?? "HablaHora";
    this.mirrorBatch = o.mirrorBatch ?? 25;
  }

  // ===================================================================
  // Importar: Google -> external_busy
  // ===================================================================

  async syncLink(tenantId: string, linkId: string): Promise<SyncResult> {
    const key = `sync:${linkId}`;
    if (this.running.has(key)) return { ok: true, status: "skipped" };
    this.running.add(key);
    try {
      return await this.doSync(tenantId, linkId);
    } catch (err) {
      this.logger?.error({ err: errName(err), linkId }, "Falló la sincronización del calendario");
      return { ok: false, status: "error", error: "Error interno al sincronizar" };
    } finally {
      this.running.delete(key);
    }
  }

  private async doSync(tenantId: string, linkId: string): Promise<SyncResult> {
    const now = this.clock();
    const ctx = await withTenant(this.db, tenantId, async (tx) => {
      const link = await loadLink(tx, linkId);
      if (!link) return null;
      if (!link.import) {
        // la importación se apagó: no quedan bloqueos de este vínculo
        await tx.query("DELETE FROM external_busy WHERE link_id = $1", [linkId]);
        // un vínculo solo de espejo no vuelve a tocar hasta el próximo intervalo
        await tx.query("UPDATE calendar_links SET next_sync_at = $2 WHERE id = $1", [linkId, new Date(now.getTime() + SYNC_INTERVAL_MS)]);
        return { link, skip: true as const };
      }
      if (!(await connectionOk(tx, tenantId))) return { link, skip: true as const };
      const { rows } = await tx.query(
        `SELECT l.timezone,
                coalesce((SELECT max(max_advance_days) FROM booking_policies p WHERE p.location_id = r.location_id), $2)::int AS max_advance
           FROM resources r JOIN locations l ON l.id = r.location_id
          WHERE r.id = $1`,
        [link.resourceId, DEFAULT_MAX_ADVANCE_DAYS],
      );
      if (!rows[0]) return null;
      return { link, skip: false as const, timezone: rows[0].timezone as string, maxAdvance: rows[0].max_advance as number };
    });
    if (!ctx) return { ok: false, status: "skipped", error: "El vínculo ya no existe" };
    if (ctx.skip) return { ok: true, status: "skipped" };
    const { link, timezone, maxAdvance } = ctx;

    let full = !link.syncToken || !link.fullSyncedAt || now.getTime() - link.fullSyncedAt.getTime() >= FULL_RESYNC_MS;
    try {
      const client = await this.clientFor(tenantId, link);
      const window = () => {
        const from = DateTime.fromJSDate(now, { zone: timezone }).startOf("day");
        // hasta el final del último día reservable
        return { timeMin: from.toJSDate(), timeMax: from.plus({ days: maxAdvance + 1 }).toJSDate() };
      };
      let page: { events: GoogleEvent[]; nextSyncToken: string | null };
      if (full) {
        page = await client.listEvents({ calendarId: link.calendarId, ...window() });
      } else {
        try {
          page = await client.listEvents({ calendarId: link.calendarId, syncToken: link.syncToken });
        } catch (err) {
          if (!(err instanceof GoogleSyncTokenExpiredError)) throw err;
          // el token venció (410): se rehace todo en una sola transacción
          full = true;
          page = await client.listEvents({ calendarId: link.calendarId, ...window() });
        }
      }
      return await this.applyImport(tenantId, link, page, timezone, full, now);
    } catch (err) {
      return this.importFailed(tenantId, link, err, now);
    }
  }

  private async applyImport(
    tenantId: string,
    link: CalendarLinkRow,
    page: { events: GoogleEvent[]; nextSyncToken: string | null },
    timezone: string,
    full: boolean,
    now: Date,
  ): Promise<SyncResult> {
    const upserts = new Map<string, { start: Date; end: Date }>();
    const removals = new Set<string>();
    for (const ev of page.events) {
      if (!ev.id) continue;
      const period = eventBusyPeriod(ev, timezone);
      if (period) {
        upserts.set(ev.id, period);
        removals.delete(ev.id);
      } else {
        // cancelado, "libre", propio o inválido: si estaba bloqueando, deja de hacerlo
        removals.add(ev.id);
        upserts.delete(ev.id);
      }
    }
    return withTenant(this.db, tenantId, async (tx) => {
      // mismo candado que el trigger de booking_resources: o la reserva ve este bloqueo, o este bloqueo
      // espera a que la reserva termine (ver migración 0026)
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`calendar_busy:${link.resourceId}`]);
      const current = await tx.query("SELECT sync_token, calendar_id, import FROM calendar_links WHERE id = $1 FOR UPDATE", [link.id]);
      const cur = current.rows[0];
      if (!cur) return { ok: false, status: "skipped" as const, error: "El vínculo ya no existe" };
      // mientras esperábamos a Google: otra pasada avanzó el token, cambiaron de calendario o apagaron la
      // importación. Lo traído ya no corresponde al vínculo y no se escribe nada.
      if ((cur.sync_token ?? null) !== (link.syncToken ?? null) || cur.calendar_id !== link.calendarId || cur.import !== true) {
        return { ok: true, status: "skipped" as const };
      }
      if (full) await tx.query("DELETE FROM external_busy WHERE link_id = $1", [link.id]);
      else if (removals.size) {
        await tx.query("DELETE FROM external_busy WHERE link_id = $1 AND external_event_id = ANY($2::text[])", [
          link.id,
          [...removals],
        ]);
      }
      if (upserts.size) {
        const ids = [...upserts.keys()];
        await tx.query(
          `INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period)
           SELECT $1, $2, $3, t.id, tstzrange(t.s, t.e, '[)')
             FROM unnest($4::text[], $5::timestamptz[], $6::timestamptz[]) AS t(id, s, e)
           ON CONFLICT (link_id, external_event_id)
             DO UPDATE SET period = EXCLUDED.period, resource_id = EXCLUDED.resource_id, updated_at = now()`,
          [tenantId, link.resourceId, link.id, ids, ids.map((i) => upserts.get(i)!.start), ids.map((i) => upserts.get(i)!.end)],
        );
      }
      // lo que terminó hace más de un día ya no importa
      await tx.query("DELETE FROM external_busy WHERE link_id = $1 AND upper(period) < $2", [
        link.id,
        new Date(now.getTime() - DAY_MS),
      ]);
      await tx.query(
        `UPDATE calendar_links
            SET sync_token = coalesce($2, sync_token), last_synced_at = $3,
                full_synced_at = CASE WHEN $4 THEN $3 ELSE full_synced_at END,
                status = 'ok', last_error = NULL, attempts = 0, next_sync_at = $5, updated_at = $3
          WHERE id = $1`,
        [link.id, page.nextSyncToken, now, full, new Date(now.getTime() + SYNC_INTERVAL_MS)],
      );
      return { ok: true, status: "synced" as const, full, upserted: upserts.size, removed: removals.size };
    });
  }

  private async importFailed(tenantId: string, link: CalendarLinkRow, err: unknown, now: Date): Promise<SyncResult> {
    if (err instanceof GoogleAuthRevokedError) {
      await this.markRevoked(tenantId);
      return { ok: false, status: "revoked", error: "Google revocó el acceso" };
    }
    if (err instanceof SecretCryptoError) {
      await this.markConnectionBroken(tenantId, "No se pudo leer la conexión guardada: vuelve a conectar la cuenta");
      return { ok: false, status: "error", error: "Conexión ilegible" };
    }
    const permanent = err instanceof GoogleApiError && !(err instanceof GoogleTransientError);
    if (permanent) {
      const message = describePermanent(err as GoogleApiError);
      await withTenant(this.db, tenantId, (tx) =>
        tx.query("UPDATE calendar_links SET status = 'error', last_error = $2, updated_at = $3 WHERE id = $1", [link.id, message, now]),
      );
      this.logger?.warn({ linkId: link.id, status: (err as GoogleApiError).status }, "Vínculo de calendario en error");
      return { ok: false, status: "error", error: message };
    }
    // pasajera (429, 5xx, red) o desconocida: retroceso exponencial, sin dejar de intentar
    const retryAfter = err instanceof GoogleTransientError ? err.retryAfterSec : undefined;
    const wait = backoffMs(link.attempts, retryAfter);
    const message = err instanceof GoogleTransientError ? short(err.message) : "Error inesperado al consultar Google";
    await withTenant(this.db, tenantId, (tx) =>
      tx.query(
        "UPDATE calendar_links SET attempts = attempts + 1, last_error = $2, next_sync_at = $3, updated_at = $4 WHERE id = $1",
        [link.id, message, new Date(now.getTime() + wait), now],
      ),
    );
    this.logger?.warn({ linkId: link.id, attempts: link.attempts + 1, waitMs: wait }, "Sincronización de calendario pospuesta");
    return { ok: false, status: "retry", error: message };
  }

  /** Google revocó el acceso: la conexión queda `revoked` y todos sus vínculos en error (sin reintentos). */
  private async markRevoked(tenantId: string): Promise<void> {
    await this.markConnectionBroken(tenantId, "Google revocó el acceso: vuelve a conectar la cuenta", "revoked");
  }

  private async markConnectionBroken(tenantId: string, message: string, status: "revoked" | "error" = "error"): Promise<void> {
    await withTenant(this.db, tenantId, async (tx) => {
      await tx.query("UPDATE calendar_connections SET status = $2, last_error = $3, updated_at = now() WHERE tenant_id = $1", [
        tenantId,
        status,
        message,
      ]);
      await tx.query("UPDATE calendar_links SET status = 'error', last_error = $2, updated_at = now() WHERE tenant_id = $1", [
        tenantId,
        message,
      ]);
    });
  }

  // ===================================================================
  // Espejo: reservas -> Google
  // ===================================================================

  /**
   * Reconcilia las reservas del recurso del vínculo con los eventos ya copiados. Orden: borrar, corregir, crear;
   * a lo sumo `mirrorBatch` operaciones por pasada (la copia inicial de muchas reservas se completa en varias).
   *
   * Si el negocio borra en Google un evento nuestro, el parche da 404: la fila queda `detached` y NO se
   * recrea mientras la reserva no cambie (el espejo es de una sola vía y no pelea con quien borró el
   * evento). Si la reserva cambia después (otra huella), se vuelve a crear con su estado nuevo.
   */
  async mirrorLink(tenantId: string, linkId: string): Promise<MirrorResult> {
    const empty: MirrorResult = { ok: true, status: "skipped", created: 0, patched: 0, deleted: 0, failed: 0, remaining: 0 };
    const key = `mirror:${linkId}`;
    if (this.running.has(key)) return empty;
    this.running.add(key);
    try {
      return await this.doMirror(tenantId, linkId, empty);
    } catch (err) {
      this.logger?.error({ err: errName(err), linkId }, "Falló el espejo del calendario");
      return { ...empty, ok: false, status: "error", error: "Error interno al copiar las reservas" };
    } finally {
      this.running.delete(key);
    }
  }

  private async doMirror(tenantId: string, linkId: string, empty: MirrorResult): Promise<MirrorResult> {
    const now = this.clock();
    const plan = await withTenant(this.db, tenantId, async (tx) => {
      const link = await loadLink(tx, linkId);
      if (!link || !link.mirror) return null;
      if (!(await connectionOk(tx, tenantId))) return null;
      // acuse de atención: calendar_mirror_due entrega primero al menos atendido, así que con más vínculos que el
      // lote todos acaban sirviéndose
      await tx.query("UPDATE calendar_links SET last_mirrored_at = $2 WHERE id = $1", [linkId, now]);
      return { link, ...(await this.planMirror(tx, link, now)) };
    });
    if (!plan) return empty;
    const { link } = plan;
    const ops = [
      ...plan.deletes.map((d) => ({ kind: "delete" as const, d })),
      ...plan.patches.map((p) => ({ kind: "patch" as const, p })),
      ...plan.creates.map((c) => ({ kind: "create" as const, c })),
    ];
    const result: MirrorResult = { ...empty, status: "synced" };
    if (ops.length === 0) return result;
    const batch = ops.slice(0, this.mirrorBatch);
    result.remaining = ops.length - batch.length;

    let client: CalendarApi;
    try {
      client = await this.clientFor(tenantId, link);
    } catch (err) {
      return this.mirrorAborted(tenantId, link, err, result, now);
    }
    for (const op of batch) {
      try {
        if (op.kind === "delete") {
          if (op.d.eventId) await client.deleteEvent(link.calendarId, op.d.eventId);
          await this.dbWrite(tenantId, "DELETE FROM booking_calendar_events WHERE booking_id = $1 AND link_id = $2", [op.d.bookingId, link.id]);
          result.deleted++;
        } else if (op.kind === "patch") {
          try {
            await client.patchEvent(link.calendarId, op.p.eventId, op.p.body);
            await this.saveRow(tenantId, link.id, op.p.bookingId, op.p.eventId, op.p.fingerprint, false, now);
            result.patched++;
          } catch (err) {
            if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) {
              // el negocio borró el evento en Google: se deja de tocar hasta que la reserva cambie
              await this.saveRow(tenantId, link.id, op.p.bookingId, op.p.eventId, op.p.fingerprint, true, now);
              result.patched++;
            } else throw err;
          }
        } else {
          // un intento anterior pudo crear el evento y fallar antes de anotarlo: se busca por la marca privada
          const found = await client.findEventByBooking(link.calendarId, op.c.bookingId);
          let id: string;
          if (found) {
            id = found.id;
            await client.patchEvent(link.calendarId, id, op.c.body);
          } else {
            id = (await client.insertEvent(link.calendarId, op.c.body)).id;
          }
          await this.saveRow(tenantId, link.id, op.c.bookingId, id, op.c.fingerprint, false, now);
          result.created++;
        }
      } catch (err) {
        const bookingId = op.kind === "delete" ? op.d.bookingId : op.kind === "patch" ? op.p.bookingId : op.c.bookingId;
        if (err instanceof GoogleAuthRevokedError || err instanceof SecretCryptoError) {
          return this.mirrorAborted(tenantId, link, err, result, now);
        }
        if (err instanceof GoogleApiError && !(err instanceof GoogleTransientError) && (err.status === 403 || err.status === 404)) {
          // sin permiso de escritura o el calendario ya no existe: afecta a todo el vínculo
          return this.mirrorAborted(tenantId, link, err, result, now);
        }
        result.failed++;
        await this.bumpAttempt(tenantId, link.id, bookingId, err, now);
      }
    }
    if (result.failed > 0) {
      result.ok = false;
      result.status = "retry";
    }
    return result;
  }

  private async mirrorAborted(
    tenantId: string,
    link: CalendarLinkRow,
    err: unknown,
    result: MirrorResult,
    now: Date,
  ): Promise<MirrorResult> {
    if (err instanceof GoogleAuthRevokedError) {
      await this.markRevoked(tenantId);
      return { ...result, ok: false, status: "revoked", error: "Google revocó el acceso" };
    }
    if (err instanceof SecretCryptoError) {
      await this.markConnectionBroken(tenantId, "No se pudo leer la conexión guardada: vuelve a conectar la cuenta");
      return { ...result, ok: false, status: "error", error: "Conexión ilegible" };
    }
    if (err instanceof GoogleApiError && !(err instanceof GoogleTransientError)) {
      const message = describePermanent(err);
      await this.dbWrite(tenantId, "UPDATE calendar_links SET status = 'error', last_error = $2, updated_at = $3 WHERE id = $1", [
        link.id,
        message,
        now,
      ]);
      return { ...result, ok: false, status: "error", error: message };
    }
    // sin cliente por una falla pasajera (p. ej. la base): se reintenta en la próxima pasada
    return { ...result, ok: false, status: "retry", error: "No se pudo preparar la conexión con Google" };
  }

  private async planMirror(tx: Tx, link: CalendarLinkRow, now: Date) {
    const since = new Date(now.getTime() - MIRROR_PAST_GRACE_MS);
    const { rows: eligible } = await tx.query(
      `SELECT b.id, b.status, b.starts_at, b.ends_at, b.party_size, b.nights, b.guest_name,
              s.name AS service_name, s.resource_kind, l.timezone, l.default_locale,
              c.name AS customer_name, r.name AS resource_name
         FROM bookings b
         JOIN booking_resources br ON br.booking_id = b.id AND br.is_active AND br.resource_id = $1
         JOIN resources r ON r.id = br.resource_id
         JOIN services s ON s.id = b.service_id
         JOIN locations l ON l.id = b.location_id
         LEFT JOIN customers c ON c.id = b.customer_id
        WHERE b.status IN ('confirmed', 'pending', 'seated') AND b.ends_at > $2
        ORDER BY b.starts_at, b.id`,
      [link.resourceId, since],
    );
    const { rows: existing } = await tx.query(
      `SELECT booking_id, external_event_id, fingerprint, detached, attempts, next_attempt_at
         FROM booking_calendar_events WHERE link_id = $1`,
      [link.id],
    );
    const byBooking = new Map<string, any>(existing.map((e) => [e.booking_id, e]));
    const due = (e: any) => !e?.next_attempt_at || e.next_attempt_at <= now;

    const creates: { bookingId: string; fingerprint: string; body: GoogleEventInput }[] = [];
    const patches: { bookingId: string; eventId: string; fingerprint: string; body: GoogleEventInput }[] = [];
    for (const b of eligible) {
      const row = byBooking.get(b.id);
      const fingerprint = bookingFingerprint(b);
      if (row && row.external_event_id && row.fingerprint === fingerprint) continue; // al día (o desprendido sin cambios)
      if (!due(row)) continue; // en espera de reintento
      const body = this.eventBody(b);
      if (row?.external_event_id && !row.detached) patches.push({ bookingId: b.id, eventId: row.external_event_id, fingerprint, body });
      else creates.push({ bookingId: b.id, fingerprint, body }); // nueva, aún no creada, o desprendida con cambios
    }

    // copias de reservas que ya no corresponden: canceladas, vencidas, sin asistir o movidas a otro recurso
    // (las terminadas con normalidad se dejan como historial en el calendario)
    const { rows: stale } = await tx.query(
      `SELECT e.booking_id, e.external_event_id, e.attempts, e.next_attempt_at
         FROM booking_calendar_events e JOIN bookings b ON b.id = e.booking_id
        WHERE e.link_id = $1
          AND (b.status IN ('cancelled', 'expired', 'no_show', 'hold')
               OR (b.status <> 'completed'
                   AND NOT EXISTS (SELECT 1 FROM booking_resources br
                                    WHERE br.booking_id = b.id AND br.resource_id = $2 AND br.is_active)))`,
      [link.id, link.resourceId],
    );
    const deletes = stale
      .filter(due)
      .map((e) => ({ bookingId: e.booking_id as string, eventId: (e.external_event_id as string | null) ?? null }));
    return { creates, patches, deletes };
  }

  /** Cuerpo del evento: sin teléfono ni correo del cliente. La marca privada hace que la importación lo ignore. */
  private eventBody(b: any): GoogleEventInput {
    const en = b.default_locale === "en";
    const name = (b.guest_name ?? b.customer_name ?? (en ? "Customer" : "Cliente")) as string;
    const lines: string[] = [];
    if (b.resource_kind === "room") {
      if (b.nights != null) lines.push(en ? `Nights: ${b.nights}` : `Noches: ${b.nights}`);
      lines.push(en ? `Guests: ${b.party_size}` : `Huéspedes: ${b.party_size}`);
    } else if (b.party_size > 1) {
      lines.push(en ? `Party of ${b.party_size}` : `Personas: ${b.party_size}`);
    }
    lines.push(en ? `Booked with ${this.brandName}` : `Reservada con ${this.brandName}`);
    if (this.consoleUrl) lines.push(`${en ? "View in" : "Ver en"} ${this.brandName}: ${this.consoleUrl}`);
    const tz = b.timezone as string;
    const local = (d: Date) => DateTime.fromJSDate(d, { zone: tz });
    const times: Pick<GoogleEventInput, "start" | "end"> =
      b.resource_kind === "room"
        ? // estadía: evento de día completo de la entrada a la salida (la salida es exclusiva en Google)
          { start: { date: local(b.starts_at).toISODate()! }, end: { date: local(b.ends_at).toISODate()! } }
        : {
            start: { dateTime: local(b.starts_at).toISO({ suppressMilliseconds: true })!, timeZone: tz },
            end: { dateTime: local(b.ends_at).toISO({ suppressMilliseconds: true })!, timeZone: tz },
          };
    return {
      summary: `${b.service_name} — ${name}`,
      description: lines.join("\n"),
      status: b.status === "pending" ? "tentative" : "confirmed",
      ...times,
      extendedProperties: { private: { hablahoraBooking: b.id } },
    };
  }

  private async saveRow(
    tenantId: string,
    linkId: string,
    bookingId: string,
    eventId: string,
    fingerprint: string,
    detached: boolean,
    now: Date,
  ) {
    await this.dbWrite(
      tenantId,
      `INSERT INTO booking_calendar_events (booking_id, link_id, tenant_id, external_event_id, fingerprint, detached,
                                            last_synced_at, attempts, next_attempt_at, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, NULL, NULL)
       ON CONFLICT (booking_id, link_id) DO UPDATE
         SET external_event_id = EXCLUDED.external_event_id, fingerprint = EXCLUDED.fingerprint, detached = EXCLUDED.detached,
             last_synced_at = EXCLUDED.last_synced_at, attempts = 0, next_attempt_at = NULL, last_error = NULL`,
      [bookingId, linkId, tenantId, eventId, fingerprint, detached, now],
    );
  }

  /** Una operación falló: se anota el intento y se pospone con retroceso exponencial (o el Retry-After de Google). */
  private async bumpAttempt(tenantId: string, linkId: string, bookingId: string, err: unknown, now: Date) {
    const retryAfter = err instanceof GoogleTransientError ? err.retryAfterSec : undefined;
    const message = err instanceof GoogleApiError ? short(err.message) : "Error inesperado al copiar la reserva";
    await withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT attempts FROM booking_calendar_events WHERE booking_id = $1 AND link_id = $2", [
        bookingId,
        linkId,
      ]);
      const attempts = (rows[0]?.attempts ?? 0) as number;
      await tx.query(
        `INSERT INTO booking_calendar_events (booking_id, link_id, tenant_id, attempts, next_attempt_at, last_error)
         VALUES ($1, $2, $3, 1, $4, $5)
         ON CONFLICT (booking_id, link_id) DO UPDATE
           SET attempts = booking_calendar_events.attempts + 1, next_attempt_at = $4, last_error = $5`,
        [bookingId, linkId, tenantId, new Date(now.getTime() + backoffMs(attempts, retryAfter)), message],
      );
    });
    this.logger?.warn({ linkId, bookingId }, "No se pudo copiar la reserva al calendario; se reintentará");
  }

  private async dbWrite(tenantId: string, sql: string, params: unknown[]) {
    await withTenant(this.db, tenantId, (tx) => tx.query(sql, params));
  }
}

// ---------------------------------------------------------------------

async function loadLink(tx: Tx, linkId: string): Promise<CalendarLinkRow | null> {
  const { rows } = await tx.query("SELECT * FROM calendar_links WHERE id = $1", [linkId]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    tenantId: r.tenant_id,
    resourceId: r.resource_id,
    calendarId: r.calendar_id,
    mirror: r.mirror,
    import: r.import,
    syncToken: r.sync_token ?? null,
    fullSyncedAt: r.full_synced_at ?? null,
    attempts: r.attempts,
  };
}

async function connectionOk(tx: Tx, tenantId: string): Promise<boolean> {
  const { rows } = await tx.query("SELECT status FROM calendar_connections WHERE tenant_id = $1", [tenantId]);
  return rows[0]?.status === "ok";
}

/**
 * Huella del estado copiado: si cambia algo que se ve en el evento, hay que parchearlo. Incluye el recurso
 * (si la reserva cambia de recurso, se borra de un calendario y se crea en el otro, cada uno con su huella).
 */
export function bookingFingerprint(b: {
  status: string;
  starts_at: Date;
  ends_at: Date;
  service_name: string;
  party_size: number;
  nights: number | null;
  guest_name: string | null;
  customer_name: string | null;
  resource_name: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        b.status,
        b.starts_at.toISOString(),
        b.ends_at.toISOString(),
        b.service_name,
        b.party_size,
        b.nights,
        b.guest_name ?? b.customer_name,
        b.resource_name,
      ]),
    )
    .digest("hex");
}

function describePermanent(err: GoogleApiError): string {
  if (err.status === 404) return "No se encontró el calendario: elige otro";
  if (err.status === 403) return "Sin permiso sobre el calendario: comparte su edición con la cuenta conectada";
  return short(err.message);
}

function errName(err: unknown): string {
  return err instanceof Error ? err.name : "error";
}
