import { DateTime } from "luxon";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { consentOkSql } from "../channels/whatsapp-consent.js";
import { MAX_ATTEMPTS, REMINDER_MIN_LEAD_MS, nextAllowedSend, reminderBackoffMs } from "../channels/whatsapp-reminders.js";
import { reminderEmail } from "./booking-notice.js";
import type { EmailMessage, EmailSender } from "./sender.js";

/**
 * Recordatorios de citas por correo.
 *
 * Mismo diseño que los avisos de WhatsApp (`channels/whatsapp-reminders.ts`): un RECONCILIADOR sin ganchos en las
 * reservas deriva lo que hay que avisar del estado de las reservas, deja una fila única por reserva
 * (`booking_email_reminders`) y la envía REVALIDANDO todo al momento de enviar. Así cubre cualquier camino de reserva (chat,
 * consola, mover, cancelar) y es idempotente (reclamo de a una fila: dos pasadas o dos procesos no duplican).
 *
 * Reglas:
 *  - Va al correo que el cliente dejó al reservar (verificado o no): un solo correo por reserva, que dice cómo actuar si no
 *    fue él. El negocio lo enciende por sitio (apagado por defecto) y elige las horas de anticipación.
 *  - WHATSAPP PRIMERO: si el recordatorio de WhatsApp del sitio está activo y el cliente puede recibirlo, el correo no se
 *    manda; espera a ver qué pasó con el de WhatsApp y solo si no llegó a enviarse (falló, se omitió o se canceló) va por correo.
 *  - Solo entre las 08:00 y las 21:00 hora local del sitio (fuera, espera) y nunca con menos de 30 minutos de anticipación.
 *  - Un fallo de envío reintenta con retroceso, hasta `EMAIL_MAX_ATTEMPTS` intentos. A diferencia de WhatsApp aquí no hay costo
 *    por mensaje ni consentimiento por plantilla: en el peor caso un correo llega repetido.
 *  - `last_error` y `skip_reason` son códigos fijos; en logs solo ids, estados y `err.name` (nunca correos, nombres ni el
 *    texto del proveedor).
 */

export const EMAIL_REMINDER_STATES = ["pending", "sending", "sent", "failed", "skipped", "cancelled"] as const;
export type EmailReminderState = (typeof EMAIL_REMINDER_STATES)[number];

export const EMAIL_MAX_ATTEMPTS = Math.min(3, MAX_ATTEMPTS);
export const EMAIL_RECONCILE_BATCH = 25;
/** Una fila "sending" que lleva más de esto se considera abandonada (el proceso murió): vuelve a "pending". */
export const EMAIL_STALE_SENDING_MS = 10 * 60_000;
/** Si el recordatorio de WhatsApp aún no se resuelve, el correo vuelve a mirar pasado este tiempo. */
export const EMAIL_WHATSAPP_WAIT_MS = 15 * 60_000;

export type EmailReminderReason = "location_not_found" | "invalid_input";

export class EmailReminderError extends Error {
  constructor(
    public reason: EmailReminderReason,
    message: string,
  ) {
    super(message);
    this.name = "EmailReminderError";
  }
}

export interface EmailReminderSetting {
  /** false = aún no se ha guardado nada para este sitio */
  configured: boolean;
  enabled: boolean;
  hoursBefore: number;
}

export interface EmailReminderSettingInput {
  enabled?: boolean;
  hoursBefore?: number;
}

/** Un aviso tal como lo ve la consola: sin correo ni nombre del cliente. */
export interface EmailReminderRow {
  id: string;
  bookingId: string;
  locationId: string;
  state: EmailReminderState;
  attempts: number;
  skipReason: string | null;
  lastError: string | null;
  /** inicio de la reserva en la hora local del sitio ("2026-10-15T10:30"), o null si la reserva ya no existe */
  bookingStart: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailReconcileResult {
  created: number;
  sent: number;
  /** no corresponden (sin correo, ya se avisó por WhatsApp, reservó dentro de la ventana...) */
  skipped: number;
  /** la reserva cambió y el aviso ya no aplica */
  cancelled: number;
  failed: number;
  /** quedan para después (horario de descanso, WhatsApp sin resolver, fallo pasajero) */
  deferred: number;
}

/** Sitios con avisos por revisar (solo ids): la función SECURITY DEFINER `email_reminders_due`. */
export async function emailRemindersDue(db: Db, now: Date, limit: number): Promise<{ tenantId: string; locationId: string }[]> {
  const { rows } = await db.query("SELECT tenant_id, location_id FROM email_reminders_due($1, $2)", [now, limit]);
  return rows.map((r) => ({ tenantId: r.tenant_id as string, locationId: r.location_id as string }));
}

export interface EmailReminderOptions {
  db: Db;
  email: EmailSender;
  clock?: () => Date;
  /** solo ids, códigos y estados: jamás correos, nombres ni el texto del proveedor */
  log?: Pick<Console, "info" | "warn" | "error">;
}

type Verdict =
  | { kind: "send"; message: EmailMessage }
  | { kind: "done"; state: "skipped" | "cancelled"; reason: string }
  | { kind: "wait"; until: Date; reason: string | null };

const settingFrom = (r: any | undefined): EmailReminderSetting => ({
  configured: !!r,
  enabled: r?.enabled ?? false,
  hoursBefore: r?.hours_before ?? 24,
});

function localStart(startsAt: Date, timezone: string | null): string {
  const probe = DateTime.fromJSDate(startsAt, { zone: timezone ?? "UTC" });
  return (probe.isValid ? probe : DateTime.fromJSDate(startsAt, { zone: "UTC" })).toFormat("yyyy-MM-dd'T'HH:mm");
}

const LOCAL = (at: string, zone: string, as: [string, string]) =>
  `to_char(${at} AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS ${as[0]}, to_char(${at} AT TIME ZONE ${zone}, 'HH24:MI') AS ${as[1]}`;

export class EmailReminderService {
  private readonly clock: () => Date;
  private readonly log: Pick<Console, "info" | "warn" | "error">;

  constructor(private o: EmailReminderOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.log = o.log ?? console;
  }

  // ---------- ajustes (para la consola) ----------

  async settings(tenantId: string, locationId: string): Promise<EmailReminderSetting> {
    return withTenant(this.o.db, tenantId, async (tx) => {
      if (!(await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId])).rowCount) throw new EmailReminderError("location_not_found", "Sitio no encontrado");
      return settingFrom((await tx.query("SELECT * FROM email_reminder_settings WHERE location_id = $1", [locationId])).rows[0]);
    });
  }

  /** Guarda el ajuste del sitio. Las horas de anticipación van de 1 a 168 (7 días). */
  async saveSettings(tenantId: string, locationId: string, input: EmailReminderSettingInput): Promise<EmailReminderSetting> {
    return withTenant(this.o.db, tenantId, async (tx) => {
      if (!(await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId])).rowCount) throw new EmailReminderError("location_not_found", "Sitio no encontrado");
      const ex = (await tx.query("SELECT * FROM email_reminder_settings WHERE location_id = $1", [locationId])).rows[0];
      const enabled = input.enabled ?? ex?.enabled ?? false;
      const hours = input.hoursBefore ?? ex?.hours_before ?? 24;
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new EmailReminderError("invalid_input", "Las horas de anticipación van de 1 a 168");
      const { rows } = await tx.query(
        `INSERT INTO email_reminder_settings (tenant_id, location_id, enabled, hours_before)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (location_id) DO UPDATE SET enabled = EXCLUDED.enabled, hours_before = EXCLUDED.hours_before, updated_at = now()
         RETURNING *`,
        [tenantId, locationId, enabled, hours],
      );
      return settingFrom(rows[0]);
    });
  }

  /** Los últimos avisos del negocio o de un sitio (sin correos ni nombres). */
  async recent(tenantId: string, opts: { locationId?: string; limit?: number } = {}): Promise<EmailReminderRow[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    return withTenant(this.o.db, tenantId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT r.id, r.booking_id, r.location_id, r.state, r.attempts, r.skip_reason, r.last_error, r.created_at, r.updated_at, b.starts_at, l.timezone
           FROM booking_email_reminders r
           LEFT JOIN bookings b ON b.id = r.booking_id
           LEFT JOIN locations l ON l.id = r.location_id
          WHERE ($1::uuid IS NULL OR r.location_id = $1) ORDER BY r.updated_at DESC, r.id LIMIT $2`,
        [opts.locationId ?? null, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        bookingId: r.booking_id,
        locationId: r.location_id,
        state: r.state,
        attempts: r.attempts,
        skipReason: r.skip_reason,
        lastError: r.last_error,
        bookingStart: r.starts_at ? localStart(r.starts_at, r.timezone) : null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    });
  }

  // ---------- el reconciliador ----------

  /**
   * Una pasada acotada sobre un sitio: devuelve a "pending" lo abandonado, crea las filas que faltan y envía las que ya
   * tocan, revalidando todo antes de cada envío. Idempotente.
   */
  async reconcile(tenantId: string, locationId: string, nowArg?: Date, opts: { limit?: number } = {}): Promise<EmailReconcileResult> {
    const now = nowArg ?? this.clock();
    const limit = Math.max(1, Math.min(opts.limit ?? EMAIL_RECONCILE_BATCH, 100));
    const result: EmailReconcileResult = { created: 0, sent: 0, skipped: 0, cancelled: 0, failed: 0, deferred: 0 };

    const setting = await withTenant(this.o.db, tenantId, async (tx) => {
      const s = (await tx.query("SELECT * FROM email_reminder_settings WHERE location_id = $1 AND enabled", [locationId])).rows[0];
      if (s) await tx.query("UPDATE email_reminder_settings SET last_reconciled_at = $2 WHERE location_id = $1", [locationId, now]);
      return s;
    });
    if (!setting) return result;

    // 1. lo que se quedó "sending" (el proceso murió con el envío en curso) vuelve a pendiente, contando el intento
    await withTenant(this.o.db, tenantId, (tx) =>
      tx.query(
        `UPDATE booking_email_reminders SET state = 'pending', attempts = attempts + 1, last_error = 'interrupted', updated_at = $2
          WHERE location_id = $1 AND state = 'sending' AND updated_at < $2::timestamptz - make_interval(secs => $3::float8)`,
        [locationId, now, EMAIL_STALE_SENDING_MS / 1000],
      ),
    );

    // 2. derivar las filas del estado de las reservas
    result.created = await withTenant(this.o.db, tenantId, (tx) => this.createReminders(tx, locationId, now, limit, setting.hours_before));

    // 3. enviar lo que ya toca (acotado), de a una fila
    const due = await withTenant(this.o.db, tenantId, async (tx) =>
      (await tx.query("SELECT id FROM booking_email_reminders WHERE location_id = $1 AND state = 'pending' AND next_attempt_at <= $2 ORDER BY next_attempt_at, id LIMIT $3", [locationId, now, limit])).rows,
    );
    for (const d of due) {
      try {
        const r = await this.process(tenantId, locationId, d.id, now);
        if (r) result[r]++;
      } catch (err) {
        this.log.error(`[email-reminders] el aviso ${d.id} falló`, err instanceof Error ? err.name : "");
        result.failed++;
      }
    }
    return result;
  }

  private async createReminders(tx: Tx, locationId: string, now: Date, limit: number, hours: number): Promise<number> {
    // solo reservas cuyo cliente dejó un correo (sin correo no hay nada que avisar ni que mostrar en la lista).
    // Quien reservó DENTRO de la ventana ya se enteró al reservar: se deja registrado como omitido
    const { rowCount } = await tx.query(
      `INSERT INTO booking_email_reminders (tenant_id, booking_id, location_id, state, next_attempt_at, skip_reason)
       SELECT b.tenant_id, b.id, b.location_id,
              CASE WHEN conf.at > b.starts_at - make_interval(hours => $4::int) THEN 'skipped' ELSE 'pending' END, $2::timestamptz,
              CASE WHEN conf.at > b.starts_at - make_interval(hours => $4::int) THEN 'booked_inside_window' END
         FROM bookings b
         JOIN customers c ON c.id = b.customer_id AND c.email IS NOT NULL
         CROSS JOIN LATERAL (SELECT coalesce((SELECT max(e.created_at) FROM booking_events e WHERE e.booking_id = b.id AND e.event IN ('confirmed', 'rescheduled_from')), b.created_at) AS at) conf
        WHERE b.location_id = $1 AND b.status = 'confirmed'
          AND b.starts_at >= $2::timestamptz + make_interval(secs => $5::float8) AND b.starts_at <= $2::timestamptz + make_interval(hours => $4::int)
          AND NOT EXISTS (SELECT 1 FROM booking_email_reminders r WHERE r.booking_id = b.id)
        ORDER BY b.starts_at, b.id LIMIT $3
       ON CONFLICT (booking_id) DO NOTHING`,
      [locationId, now, limit, hours, REMINDER_MIN_LEAD_MS / 1000],
    );
    return rowCount ?? 0;
  }

  /** Reclama una fila, la revalida y, si corresponde, la envía. Devuelve qué pasó con ella (null = otro proceso la tomó). */
  private async process(tenantId: string, locationId: string, id: string, now: Date): Promise<"sent" | "skipped" | "cancelled" | "failed" | "deferred" | null> {
    const claimed = await withTenant(this.o.db, tenantId, async (tx) => {
      const row = (await tx.query("UPDATE booking_email_reminders SET state = 'sending', updated_at = $2 WHERE id = $1 AND state = 'pending' AND next_attempt_at <= $2 RETURNING *", [id, now])).rows[0];
      if (!row) return null;
      const verdict = await this.revalidate(tx, row, now);
      if (verdict.kind === "done") {
        await tx.query("UPDATE booking_email_reminders SET state = $2, skip_reason = $3, updated_at = $4 WHERE id = $1", [id, verdict.state, verdict.reason, now]);
      } else if (verdict.kind === "wait") {
        await tx.query("UPDATE booking_email_reminders SET state = 'pending', next_attempt_at = $2, skip_reason = $3, updated_at = $4 WHERE id = $1", [id, verdict.until, verdict.reason, now]);
      }
      return { row, verdict };
    });
    if (!claimed) return null;
    const { row, verdict } = claimed;
    if (verdict.kind === "done") return verdict.state;
    if (verdict.kind === "wait") return "deferred";

    // el envío por red va FUERA de la transacción: no se mantiene una conexión de la base mientras el proveedor responde
    let failure: unknown = null;
    try {
      await this.o.email.send(verdict.message);
    } catch (err) {
      failure = err;
    }
    try {
      return await withTenant(this.o.db, tenantId, (tx) => this.record(tx, row, locationId, now, failure));
    } catch (err) {
      // no se pudo anotar el resultado: la fila queda "sending" y la pasada siguiente la devuelve a "pending"
      this.log.error(`[email-reminders] no se pudo anotar el resultado del aviso ${id}`, err instanceof Error ? err.name : "");
      return "failed";
    }
  }

  /** Todo lo que tiene que seguir siendo cierto al momento de enviar. */
  private async revalidate(tx: Tx, row: any, now: Date): Promise<Verdict> {
    // el negocio suspendido o dado de baja no envía nada (tenants no tiene RLS)
    const tenant = (await tx.query("SELECT status FROM tenants WHERE id = current_setting('app.tenant_id')::uuid")).rows[0];
    if (!tenant || tenant.status !== "active") return { kind: "done", state: "skipped", reason: "tenant_inactive" };
    const setting = (await tx.query("SELECT * FROM email_reminder_settings WHERE location_id = $1", [row.location_id])).rows[0];
    if (!setting || !setting.enabled) return { kind: "done", state: "skipped", reason: "reminders_disabled" };

    const b = (
      await tx.query(
        `SELECT b.status, b.starts_at, b.guest_name, b.party_size, b.nights, b.customer_id, b.conversation_id,
                ${LOCAL("b.starts_at", "l.timezone", ["date", "time"])}, ${LOCAL("b.ends_at", "l.timezone", ["end_date", "end_time"])},
                s.name AS service_name, s.name_en, s.resource_kind, l.timezone, l.default_locale, cv.locale AS conv_locale,
                coalesce(l.public_name, t.name) AS business, coalesce(l.public_name, l.name) AS site_name,
                (SELECT count(*) FROM locations) > 1 AS multi_site,
                c.name AS customer_name, c.email, c.phone_e164,
                (SELECT string_agg(r.name, ', ' ORDER BY r.name) FROM booking_resources br JOIN resources r ON r.id = br.resource_id WHERE br.booking_id = b.id) AS staff_name
           FROM bookings b
           JOIN services s ON s.id = b.service_id
           JOIN locations l ON l.id = b.location_id
           JOIN tenants t ON t.id = b.tenant_id
           LEFT JOIN customers c ON c.id = b.customer_id
           LEFT JOIN conversations cv ON cv.id = b.conversation_id
          WHERE b.id = $1`,
        [row.booking_id],
      )
    ).rows[0];
    if (!b) return { kind: "done", state: "cancelled", reason: "booking_missing" };
    const startsAt: Date = b.starts_at;
    if (b.status !== "confirmed") return { kind: "done", state: "cancelled", reason: "booking_not_confirmed" };
    if (startsAt.getTime() < now.getTime() + REMINDER_MIN_LEAD_MS) return { kind: "done", state: "cancelled", reason: "too_late" };
    // la reserva se movió más lejos: el recordatorio espera a su nueva hora
    const dueAt = startsAt.getTime() - setting.hours_before * 3600_000;
    if (dueAt > now.getTime()) return { kind: "wait", until: new Date(dueAt), reason: null };

    if (!b.email) return { kind: "done", state: "skipped", reason: "no_email" };

    // WhatsApp primero: si el recordatorio de WhatsApp del sitio le llega a este cliente, el correo no se manda
    const wa = await this.whatsappVerdict(tx, row, b, now);
    if (wa) return wa;

    const quiet = nextAllowedSend(now, b.timezone);
    if (quiet) return { kind: "wait", until: quiet, reason: "quiet_hours" };

    const en = (b.conv_locale ?? b.default_locale) === "en";
    const stay = b.resource_kind === "room";
    return {
      kind: "send",
      message: reminderEmail({
        to: b.email,
        name: b.guest_name ?? b.customer_name,
        locale: en ? "en" : "es",
        business: b.business,
        // con varios sitios, el correo dice de cuál es la reserva (puede no ser el de la conversación)
        siteName: b.multi_site ? b.site_name : null,
        serviceName: en && b.name_en ? b.name_en : b.service_name,
        date: b.date,
        time: b.time,
        staffName: b.resource_kind === "staff" ? b.staff_name : null,
        partySize: b.party_size ?? undefined,
        ...(stay ? { endDate: b.end_date, endTime: b.end_time, nights: b.nights ?? undefined, guests: b.party_size ?? undefined } : {}),
      }),
    };
  }

  /**
   * null = el correo sigue (WhatsApp no le va a avisar, o ya no pudo). Si el recordatorio de WhatsApp le llega al cliente:
   * enviado, entregado, leído o sin confirmar → se omite (`whatsapp_covers`); aún sin resolver → el correo espera.
   */
  private async whatsappVerdict(tx: Tx, row: any, b: any, now: Date): Promise<Verdict | null> {
    if (!b.phone_e164) return null;
    const eligible = (
      await tx.query(
        `SELECT EXISTS (SELECT 1 FROM whatsapp_template_settings s WHERE s.location_id = $1 AND s.event = 'booking_reminder' AND s.enabled AND s.status = 'approved')
            AND EXISTS (SELECT 1 FROM channel_connections cc WHERE cc.location_id = $1 AND cc.provider = 'whatsapp' AND cc.mode = 'own' AND cc.status = 'ok')
            AND coalesce((SELECT ${consentOkSql("$3")} FROM customers c WHERE c.id = $2), false) AS covered`,
        [row.location_id, b.customer_id, now],
      )
    ).rows[0];
    if (!eligible?.covered) return null;
    const wa = (await tx.query("SELECT state FROM booking_reminders WHERE booking_id = $1 AND event = 'booking_reminder'", [row.booking_id])).rows[0];
    if (!wa || wa.state === "pending" || wa.state === "sending") return { kind: "wait", until: new Date(now.getTime() + EMAIL_WHATSAPP_WAIT_MS), reason: "whatsapp_pending" };
    if (["sent", "delivered", "read", "unconfirmed"].includes(wa.state)) return { kind: "done", state: "skipped", reason: "whatsapp_covers" };
    return null; // failed, skipped o cancelled: WhatsApp no avisó, va por correo
  }

  /** Anota el resultado de un envío: éxito, o fallo con reintento acotado. */
  private async record(tx: Tx, row: any, locationId: string, now: Date, failure: unknown): Promise<"sent" | "failed" | "deferred"> {
    const id: string = row.id;
    if (!failure) {
      await tx.query("UPDATE booking_email_reminders SET state = 'sent', attempts = attempts + 1, last_error = NULL, skip_reason = NULL, updated_at = $2 WHERE id = $1", [id, now]);
      return "sent";
    }
    const attempts = (row.attempts as number) + 1;
    this.log.warn(`[email-reminders] aviso ${id} del sitio ${locationId}: el envío falló (intento ${attempts}, ${failure instanceof Error ? failure.name : "error"})`);
    if (attempts >= EMAIL_MAX_ATTEMPTS) {
      await tx.query("UPDATE booking_email_reminders SET state = 'failed', attempts = $2, last_error = 'send_failed', updated_at = $3 WHERE id = $1", [id, attempts, now]);
      return "failed";
    }
    await tx.query("UPDATE booking_email_reminders SET state = 'pending', attempts = $2, last_error = 'send_failed', skip_reason = NULL, next_attempt_at = $3, updated_at = $4 WHERE id = $1", [
      id,
      attempts,
      new Date(now.getTime() + reminderBackoffMs(attempts - 1)),
      now,
    ]);
    return "deferred";
  }
}
