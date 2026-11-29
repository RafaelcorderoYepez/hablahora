import { DateTime } from "luxon";
import { WHATSAPP_REMINDER_EVENTS, WHATSAPP_REMINDER_STATES, WHATSAPP_TEMPLATE_STATUSES } from "@hablahora/contracts";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { decryptSecret } from "../integrations/crypto.js";
import { normalizePhone } from "../booking/service.js";
import { UncertainSendError, type WhatsAppTemplateSender } from "../whatsapp/sender.js";
import type { DeliveryStatus } from "../whatsapp/webhook.js";
import { consentOkSql } from "./whatsapp-consent.js";
import { ChannelApiError } from "./instagram-adapter.js";
import { hasOwnConnection, ownConnection, WHATSAPP_LAST_ERRORS, WhatsAppGraphError, type WhatsAppTemplateGraph } from "./whatsapp-connection.js";
import { ownSecretAad } from "./connections.js";
import { asRecord } from "./meta-parse.js";

/**
 * Avisos de reservas por WhatsApp con plantillas (recordatorio, confirmación y cancelación).
 *
 * Reglas de WhatsApp que esto respeta (verificar contra la documentación vigente de Meta antes de operar):
 *  - Fuera de las 24 h desde el último mensaje del cliente SOLO se pueden enviar PLANTILLAS aprobadas. Los recordatorios y
 *    avisos de una reserva son categoría "utility". Las plantillas las crea y aprueba el negocio en Meta Business Manager:
 *    HablaHora NO las crea, solo las usa y comprueba su estado.
 *  - Los mensajes por plantilla los factura Meta al negocio (precio por mensaje, categoría y país): aquí no se promete ningún precio.
 *  - Los mensajes iniciados por el negocio exigen que el cliente haya aceptado recibirlos (`whatsapp-consent.ts`).
 *  - Los parámetros del cuerpo no pueden traer saltos de línea, tabulaciones ni más de 4 espacios seguidos y tienen un largo máximo:
 *    se sanean y se acotan (`sanitizeParam`).
 *  - Estado de una plantilla: `GET {base}/{versión}/{waba-id}/message_templates?name=<nombre>&fields=name,status,language,category`
 *    (APPROVED, PENDING, REJECTED, PAUSED, DISABLED...). Estados de entrega: llegan al webhook en
 *    `entry[].changes[].value.statuses[]` (sent, delivered, read, failed con `errors[]`).
 *
 * Diseño: un RECONCILIADOR (como el espejo de Google Calendar), sin ganchos en cada operación de reservas: deriva lo que hay
 * que avisar del estado de las reservas, deja una fila única por reserva y evento (`booking_reminders`) y la envía
 * REVALIDANDO todo al momento de enviar. Así cubre cualquier camino de reserva (chat, consola, mover, cancelar) y es idempotente.
 *
 * Orden fijo de los parámetros del cuerpo de las tres plantillas ({{1}}..{{5}}):
 *   1 nombre del cliente (el primero), 2 servicio, 3 fecha (hora local: "martes 12 de enero" / "Tuesday, January 12"),
 *   4 hora local (HH:mm), 5 nombre público del sitio.
 */

/** Las listas viven en `contracts` (una sola fuente); las CHECK de la migración 0029 las repiten a propósito. */
export const REMINDER_EVENTS = WHATSAPP_REMINDER_EVENTS;
export type ReminderEvent = (typeof REMINDER_EVENTS)[number];

export const TEMPLATE_STATUSES = WHATSAPP_TEMPLATE_STATUSES;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

export const REMINDER_STATES = WHATSAPP_REMINDER_STATES;
export type ReminderState = (typeof REMINDER_STATES)[number];

/** Horario permitido para escribir al cliente: de 08:00 a 21:00 hora local del sitio (fuera de él, el aviso espera). */
export const QUIET_HOURS = { startHour: 8, endHour: 21 } as const;
/** Un recordatorio no se envía si faltan menos de 30 minutos para la reserva. */
export const REMINDER_MIN_LEAD_MS = 30 * 60_000;
/** Las confirmaciones y cancelaciones solo se avisan si ocurrieron hace menos de esto (un aviso viejo ya no sirve). */
export const NOTICE_WINDOW_MS = 2 * 3600_000;
export const MAX_ATTEMPTS = 5;
/** Una fila "sending" que lleva más de esto se considera abandonada (el proceso murió): pasa a "unconfirmed", no se reenvía. */
export const STALE_SENDING_MS = 10 * 60_000;
export const RECHECK_UNAPPROVED_MS = 10 * 60_000;
export const RECHECK_APPROVED_MS = 6 * 3600_000;
export const TEMPLATE_WAIT_MS = 15 * 60_000;
export const CONNECTION_WAIT_MS = 15 * 60_000;
export const RECONCILE_BATCH = 25;
export const PARAM_MAX_CHARS = 100;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 3600_000;

export type ReminderReason = "location_not_found" | "no_connection" | "encryption_unavailable" | "invalid_input";

export class WhatsAppReminderError extends Error {
  constructor(
    public reason: ReminderReason,
    message: string,
  ) {
    super(message);
    this.name = "WhatsAppReminderError";
  }
}

export interface ReminderSetting {
  event: ReminderEvent;
  /** false = aún no se ha guardado nada para este evento */
  configured: boolean;
  templateName: string;
  language: string;
  enabled: boolean;
  hoursBefore: number;
  status: TemplateStatus;
  statusCheckedAt: Date | null;
}

export interface ReminderSettingInput {
  templateName?: string;
  language?: string;
  enabled?: boolean;
  /** solo para 'booking_reminder' */
  hoursBefore?: number;
}

/** Un aviso tal como lo ve la consola: sin teléfono ni nombre del cliente. */
export interface ReminderRow {
  id: string;
  bookingId: string;
  locationId: string;
  event: ReminderEvent;
  state: ReminderState;
  attempts: number;
  skipReason: string | null;
  lastError: string | null;
  /** inicio de la reserva en la hora local del sitio ("2026-10-15T10:30"), o null si la reserva ya no existe */
  bookingStart: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReconcileResult {
  /** filas nuevas */
  created: number;
  sent: number;
  /** no corresponden (sin consentimiento, teléfono inválido, plantilla desactivada...) */
  skipped: number;
  /** la reserva cambió y el aviso ya no aplica */
  cancelled: number;
  failed: number;
  /** quedan para después (horario de descanso, plantilla sin aprobar, error transitorio, conexión caída) */
  deferred: number;
}

const NAME_RE = /^[a-z0-9_]{1,255}$/;
const LANG_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** Códigos de error de Meta (verificar contra la documentación vigente) → motivo fijo. Nunca se guarda el texto de Meta. */
const PERMANENT: Record<number, { reason: string; template?: TemplateStatus }> = {
  131026: { reason: "recipient_unreachable" }, // el número no usa WhatsApp o no puede recibir el mensaje
  131047: { reason: "reengagement_required" },
  131049: { reason: "ecosystem_not_delivered" },
  132000: { reason: "template_params_mismatch", template: "error" },
  132001: { reason: "template_not_found", template: "error" },
  132005: { reason: "template_text_too_long", template: "error" },
  132007: { reason: "template_policy_violation", template: "error" },
  132012: { reason: "template_params_format", template: "error" },
  132015: { reason: "template_paused", template: "paused" },
  132016: { reason: "template_disabled_by_meta", template: "rejected" },
};

export function reminderBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts));
}

/** Saneado de un parámetro de plantilla: sin caracteres de control, saltos de línea ni tabulaciones; espacios colapsados; acotado. */
export function sanitizeParam(value: string | null | undefined, fallback: string, max = PARAM_MAX_CHARS): string {
  const clean = String(value ?? "")
    // control, separadores de línea y de párrafo, y caracteres invisibles que no aportan nada a un nombre
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = Array.from(clean).slice(0, max).join("").trim(); // por caracteres: nunca corta un emoji por la mitad
  return cut || fallback;
}

/** Los cinco parámetros en su orden fijo, ya saneados. `lang` sale del código de idioma de la plantilla. */
export function buildTemplateParams(a: { name: string | null; service: string; startsAt: Date; timezone: string; site: string; language: string }): string[] {
  const en = a.language.toLowerCase().startsWith("en");
  const zone = DateTime.local().setZone(a.timezone).isValid ? a.timezone : "UTC";
  const local = DateTime.fromJSDate(a.startsAt, { zone }).setLocale(en ? "en-US" : "es");
  const first = (a.name ?? "").trim().split(/\s+/)[0] ?? "";
  return [
    sanitizeParam(first, en ? "there" : "cliente"),
    sanitizeParam(a.service, en ? "your booking" : "tu reserva"),
    local.toFormat(en ? "cccc, LLLL d" : "cccc d 'de' LLLL"),
    local.toFormat("HH:mm"),
    sanitizeParam(a.site, "-"),
  ];
}

/** Inicio de una reserva en la hora local del sitio, sin zona ("2026-10-15T10:30"). */
function localStart(startsAt: Date, timezone: string | null): string {
  const probe = DateTime.fromJSDate(startsAt, { zone: timezone ?? "UTC" });
  return (probe.isValid ? probe : DateTime.fromJSDate(startsAt, { zone: "UTC" })).toFormat("yyyy-MM-dd'T'HH:mm");
}

/** null si se puede escribir ahora (08:00 a 21:00 hora local del sitio); si no, el próximo instante permitido (08:00 local). */
export function nextAllowedSend(now: Date, timezone: string): Date | null {
  const probe = DateTime.fromJSDate(now, { zone: timezone });
  const local = probe.isValid ? probe : DateTime.fromJSDate(now, { zone: "UTC" });
  if (local.hour >= QUIET_HOURS.startHour && local.hour < QUIET_HOURS.endHour) return null;
  let next = local.set({ hour: QUIET_HOURS.startHour, minute: 0, second: 0, millisecond: 0 });
  if (local.hour >= QUIET_HOURS.endHour) next = next.plus({ days: 1 }).set({ hour: QUIET_HOURS.startHour, minute: 0, second: 0, millisecond: 0 });
  return next.toJSDate();
}

/** Estado de Meta de una plantilla (mayúsculas) → el nuestro. */
export function mapTemplateStatus(metaStatus: string): TemplateStatus {
  switch (metaStatus.toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "PENDING":
    case "IN_APPEAL":
    case "PENDING_DELETION":
      return "pending";
    case "PAUSED":
      return "paused";
    case "REJECTED":
    case "DISABLED":
    case "LIMIT_EXCEEDED":
      return "rejected";
    case "DELETED":
    case "ARCHIVED":
      return "not_found";
    default:
      return "error";
  }
}

/** Sitios con avisos por revisar (solo ids): la función SECURITY DEFINER `whatsapp_reminders_due`. */
export async function whatsappRemindersDue(db: Db, now: Date, limit: number): Promise<{ tenantId: string; locationId: string }[]> {
  const { rows } = await db.query("SELECT tenant_id, location_id FROM whatsapp_reminders_due($1, $2)", [now, limit]);
  return rows.map((r) => ({ tenantId: r.tenant_id as string, locationId: r.location_id as string }));
}

export interface WhatsAppReminderOptions {
  db: Db;
  /** INTEGRATIONS_KEY: descifra el token de la conexión; sin ella no se envía nada */
  key?: string | Buffer | null;
  sender: WhatsAppTemplateSender;
  graph: WhatsAppTemplateGraph;
  clock?: () => Date;
  /** solo ids, códigos y estados: jamás teléfonos, nombres, tokens ni el texto de Meta */
  log?: Pick<Console, "info" | "warn" | "error">;
}

type Verdict =
  | { kind: "send"; to: string; phoneNumberId: string; token: string; template: { name: string; language: string; bodyParams: string[] }; connectionId: string }
  | { kind: "done"; state: "skipped" | "cancelled"; reason: string }
  | { kind: "wait"; until: Date; reason: string | null };

const settingFrom = (event: ReminderEvent, r: any | undefined): ReminderSetting => ({
  event,
  configured: !!r,
  templateName: r?.template_name ?? "",
  language: r?.language ?? "es",
  enabled: r?.enabled ?? false,
  hoursBefore: r?.hours_before ?? 24,
  status: r?.status ?? "unchecked",
  statusCheckedAt: r?.status_checked_at ?? null,
});

export class WhatsAppReminderService {
  private readonly clock: () => Date;
  private readonly log: Pick<Console, "info" | "warn" | "error">;

  constructor(private o: WhatsAppReminderOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.log = o.log ?? console;
  }

  // ---------- ajustes (para la consola) ----------

  /** Los tres eventos del sitio, en orden fijo; los que no se han guardado vienen sin configurar. */
  async settings(tenantId: string, locationId: string): Promise<ReminderSetting[]> {
    return withTenant(this.o.db, tenantId, async (tx) => {
      const rows = (await tx.query("SELECT * FROM whatsapp_template_settings WHERE location_id = $1", [locationId])).rows;
      return REMINDER_EVENTS.map((e) => settingFrom(e, rows.find((r) => r.event === e)));
    });
  }

  /**
   * Guarda un evento. Se valida el nombre (minúsculas, dígitos y guion bajo), el idioma (es, es_CL, en_US...) y las horas
   * (1 a 168); activarlo exige una conexión propia del sitio. Cambiar el nombre o el idioma vuelve el estado a "sin comprobar".
   */
  async saveSettings(tenantId: string, locationId: string, event: ReminderEvent, input: ReminderSettingInput): Promise<ReminderSetting> {
    if (!(REMINDER_EVENTS as readonly string[]).includes(event)) throw new WhatsAppReminderError("invalid_input", "Evento desconocido");
    return withTenant(this.o.db, tenantId, async (tx) => {
      if (!(await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId])).rowCount) throw new WhatsAppReminderError("location_not_found", "Sitio no encontrado");
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`wa_templates:${locationId}`]);
      const ex = (await tx.query("SELECT * FROM whatsapp_template_settings WHERE location_id = $1 AND event = $2", [locationId, event])).rows[0];
      const name = (input.templateName ?? ex?.template_name ?? "").trim();
      const language = (input.language ?? ex?.language ?? "es").trim();
      const enabled = input.enabled ?? ex?.enabled ?? false;
      const hours = event === "booking_reminder" ? (input.hoursBefore ?? ex?.hours_before ?? 24) : 24;
      if (!NAME_RE.test(name)) throw new WhatsAppReminderError("invalid_input", "El nombre de la plantilla solo lleva minúsculas, números y guion bajo");
      if (!LANG_RE.test(language)) throw new WhatsAppReminderError("invalid_input", "Código de idioma no válido (por ejemplo es, es_CL o en_US)");
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new WhatsAppReminderError("invalid_input", "Las horas de anticipación van de 1 a 168");
      if (enabled && !(await hasOwnConnection(tx, locationId))) {
        throw new WhatsAppReminderError("no_connection", "Conecta primero el WhatsApp propio de este sitio");
      }
      const changed = !ex || ex.template_name !== name || ex.language !== language;
      const { rows } = await tx.query(
        `INSERT INTO whatsapp_template_settings (tenant_id, location_id, event, template_name, language, enabled, hours_before)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (location_id, event) DO UPDATE
           SET template_name = EXCLUDED.template_name, language = EXCLUDED.language, enabled = EXCLUDED.enabled,
               hours_before = EXCLUDED.hours_before, updated_at = now(),
               status = CASE WHEN $8 THEN 'unchecked' ELSE whatsapp_template_settings.status END,
               status_checked_at = CASE WHEN $8 THEN NULL ELSE whatsapp_template_settings.status_checked_at END
         RETURNING *`,
        [tenantId, locationId, event, name, language, enabled, hours, changed],
      );
      return settingFrom(event, rows[0]);
    });
  }

  /** Los últimos avisos del negocio o de un sitio (sin teléfonos ni nombres). */
  async recent(tenantId: string, opts: { locationId?: string; limit?: number } = {}): Promise<ReminderRow[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    return withTenant(this.o.db, tenantId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT r.id, r.booking_id, r.location_id, r.event, r.state, r.attempts, r.skip_reason, r.last_error, r.created_at, r.updated_at,
                b.starts_at, l.timezone
           FROM booking_reminders r
           LEFT JOIN bookings b ON b.id = r.booking_id
           LEFT JOIN locations l ON l.id = r.location_id
          WHERE ($1::uuid IS NULL OR r.location_id = $1) ORDER BY r.updated_at DESC, r.id LIMIT $2`,
        [opts.locationId ?? null, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        bookingId: r.booking_id,
        locationId: r.location_id,
        event: r.event,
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

  // ---------- estado de las plantillas ----------

  /**
   * Pregunta a Meta por cada evento configurado del sitio y guarda su estado. Un fallo (token rechazado, Meta caído, sin
   * conexión) deja el evento en "error": nunca se guarda el texto de Meta.
   */
  async checkTemplates(tenantId: string, locationId: string): Promise<ReminderSetting[]> {
    await this.refresh(tenantId, locationId, this.clock(), { auto: false });
    return this.settings(tenantId, locationId);
  }

  private async refresh(tenantId: string, locationId: string, now: Date, o: { auto: boolean }): Promise<void> {
    const key = this.o.key;
    const ctx = await withTenant(this.o.db, tenantId, async (tx) => {
      const rows = (await tx.query("SELECT * FROM whatsapp_template_settings WHERE location_id = $1", [locationId])).rows;
      const conn = await ownConnection(tx, locationId, "id, token_enc, meta");
      return { rows, conn };
    });
    const due = ctx.rows.filter((r) => {
      if (!o.auto) return true;
      if (!r.enabled) return false;
      const at: Date | null = r.status_checked_at;
      return r.status === "approved" ? !!at && now.getTime() - at.getTime() >= RECHECK_APPROVED_MS : !at || now.getTime() - at.getTime() >= RECHECK_UNAPPROVED_MS;
    });
    if (!due.length) return;
    const waba = asRecord(ctx.conn?.meta)?.waba_id;
    let token: string | null = null;
    try {
      token = key && ctx.conn?.token_enc ? decryptSecret(ctx.conn.token_enc, key, ownSecretAad(ctx.conn.id, "token")) : null;
    } catch {
      token = null;
    }
    const results: { id: string; status: TemplateStatus; keepIfApproved: boolean }[] = [];
    for (const r of due) {
      if (!token || typeof waba !== "string" || !waba) {
        results.push({ id: r.id, status: "error", keepIfApproved: true });
        continue;
      }
      try {
        const found = await this.o.graph.templates(waba, r.template_name, token);
        const same = found.find((t) => t.name === r.template_name && t.language === r.language);
        results.push({ id: r.id, status: same ? mapTemplateStatus(same.status) : "not_found", keepIfApproved: false });
      } catch (err) {
        // solo estado y códigos; un fallo pasajero no tumba una plantilla ya aprobada en una pasada automática
        const transient = err instanceof WhatsAppGraphError ? err.info.transient || err.info.httpStatus === 0 || err.info.httpStatus >= 500 : true;
        this.log.warn(`[whatsapp] no se pudo comprobar la plantilla ${r.id} (${err instanceof WhatsAppGraphError ? `http ${err.info.httpStatus}, código ${err.info.code ?? "-"}` : "error"})`);
        results.push({ id: r.id, status: "error", keepIfApproved: transient });
      }
    }
    await withTenant(this.o.db, tenantId, async (tx) => {
      for (const res of results) {
        await tx.query(
          `UPDATE whatsapp_template_settings
              SET status = CASE WHEN $4::boolean AND status = 'approved' THEN status ELSE $3::text END,
                  status_checked_at = $2::timestamptz, updated_at = now()
            WHERE id = $1`,
          [res.id, now, res.status, res.keepIfApproved && o.auto],
        );
      }
    });
  }

  // ---------- el reconciliador ----------

  /**
   * Una pasada acotada sobre un sitio: devuelve a "pending" lo abandonado, crea las filas que faltan (recordatorios por
   * venir, confirmaciones y cancelaciones recientes) y envía las que ya tocan, revalidando todo antes de cada envío.
   * Idempotente: dos pasadas (o dos procesos) a la vez no duplican nada (fila única por reserva y evento + reclamo).
   */
  async reconcile(tenantId: string, locationId: string, nowArg?: Date, opts: { limit?: number } = {}): Promise<ReconcileResult> {
    const now = nowArg ?? this.clock();
    const limit = Math.max(1, Math.min(opts.limit ?? RECONCILE_BATCH, 100));
    const result: ReconcileResult = { created: 0, sent: 0, skipped: 0, cancelled: 0, failed: 0, deferred: 0 };

    const info = await withTenant(this.o.db, tenantId, async (tx) => {
      const settings = (await tx.query("SELECT * FROM whatsapp_template_settings WHERE location_id = $1 AND enabled", [locationId])).rows;
      const conn = await ownConnection(tx, locationId, "id, status, token_enc, external_account_id");
      await tx.query("UPDATE whatsapp_template_settings SET last_reconciled_at = $2 WHERE location_id = $1", [locationId, now]);
      return { settings, conn };
    });
    if (!info.settings.length || !info.conn) return result;

    // 1. lo que se quedó "sending" (el proceso murió con el envío en curso) pasa a "unconfirmed": pudo haberse enviado o no, y
    //    como mucho una vez es mejor que duplicar un aviso. Las plantillas sin aprobar se vuelven a consultar
    await withTenant(this.o.db, tenantId, (tx) =>
      tx.query(
        `UPDATE booking_reminders SET state = 'unconfirmed', last_error = 'uncertain', updated_at = $2
          WHERE location_id = $1 AND state = 'sending' AND updated_at < $2::timestamptz - make_interval(secs => $3::float8)`,
        [locationId, now, STALE_SENDING_MS / 1000],
      ),
    );
    if (info.conn.status === "ok") {
      try {
        await this.refresh(tenantId, locationId, now, { auto: true });
      } catch (err) {
        this.log.warn(`[whatsapp] no se pudieron refrescar las plantillas del sitio ${locationId}`, err instanceof Error ? err.name : "");
      }
    }

    // 2. derivar las filas del estado de las reservas
    const enabled = new Map<string, any>(info.settings.map((s: any) => [s.event, s]));
    result.created = await withTenant(this.o.db, tenantId, async (tx) => {
      let n = 0;
      const rem = enabled.get("booking_reminder");
      if (rem) n += await this.createReminders(tx, locationId, now, limit, rem.hours_before);
      if (enabled.has("booking_confirmed")) n += await this.createConfirmed(tx, locationId, now, limit);
      if (enabled.has("booking_cancelled")) n += await this.createCancelled(tx, locationId, now, limit);
      return n;
    });

    // 3. enviar lo que ya toca (acotado), de a una fila
    const due = await withTenant(this.o.db, tenantId, async (tx) =>
      (await tx.query("SELECT id FROM booking_reminders WHERE location_id = $1 AND state = 'pending' AND next_attempt_at <= $2 ORDER BY next_attempt_at, id LIMIT $3", [locationId, now, limit])).rows,
    );
    for (const d of due) {
      try {
        const r = await this.process(tenantId, locationId, d.id, now);
        if (r) result[r]++;
      } catch (err) {
        // un fallo de infraestructura no corta la pasada; una fila que quedó "sending" pasa a "unconfirmed" (no se reenvía)
        this.log.error(`[whatsapp] el aviso ${d.id} falló`, err instanceof Error ? err.name : "");
        result.failed++;
      }
    }
    return result;
  }

  private async createReminders(tx: Tx, locationId: string, now: Date, limit: number, hours: number): Promise<number> {
    // quien reservó DENTRO de la ventana del recordatorio ya recibió la confirmación: se deja registrado como omitido
    const { rowCount } = await tx.query(
      `INSERT INTO booking_reminders (tenant_id, booking_id, location_id, event, state, next_attempt_at, skip_reason)
       SELECT b.tenant_id, b.id, b.location_id, 'booking_reminder',
              CASE WHEN conf.at > b.starts_at - make_interval(hours => $4::int) THEN 'skipped' ELSE 'pending' END, $2::timestamptz,
              CASE WHEN conf.at > b.starts_at - make_interval(hours => $4::int) THEN 'booked_inside_window' END
         FROM bookings b
         CROSS JOIN LATERAL (SELECT coalesce((SELECT max(e.created_at) FROM booking_events e WHERE e.booking_id = b.id AND e.event IN ('confirmed', 'rescheduled_from')), b.created_at) AS at) conf
        WHERE b.location_id = $1 AND b.status = 'confirmed'
          AND b.starts_at >= $2::timestamptz + make_interval(secs => $5::float8) AND b.starts_at <= $2::timestamptz + make_interval(hours => $4::int)
          AND NOT EXISTS (SELECT 1 FROM booking_reminders r WHERE r.booking_id = b.id AND r.event = 'booking_reminder')
        ORDER BY b.starts_at, b.id LIMIT $3
       ON CONFLICT (booking_id, event) DO NOTHING`,
      [locationId, now, limit, hours, REMINDER_MIN_LEAD_MS / 1000],
    );
    return rowCount ?? 0;
  }

  private async createConfirmed(tx: Tx, locationId: string, now: Date, limit: number): Promise<number> {
    const { rowCount } = await tx.query(
      `INSERT INTO booking_reminders (tenant_id, booking_id, location_id, event, state, next_attempt_at)
       SELECT b.tenant_id, b.id, b.location_id, 'booking_confirmed', 'pending', $2::timestamptz
         FROM bookings b
        WHERE b.location_id = $1 AND b.status = 'confirmed' AND b.starts_at > $2::timestamptz
          AND EXISTS (SELECT 1 FROM booking_events e WHERE e.booking_id = b.id AND e.event IN ('confirmed', 'rescheduled_from') AND e.created_at > $2::timestamptz - make_interval(secs => $4::float8))
          AND NOT EXISTS (SELECT 1 FROM booking_reminders r WHERE r.booking_id = b.id AND r.event = 'booking_confirmed')
        ORDER BY b.starts_at, b.id LIMIT $3
       ON CONFLICT (booking_id, event) DO NOTHING`,
      [locationId, now, limit, NOTICE_WINDOW_MS / 1000],
    );
    return rowCount ?? 0;
  }

  private async createCancelled(tx: Tx, locationId: string, now: Date, limit: number): Promise<number> {
    // solo se avisa de lo que el cliente conocía: una reserva que llegó a ser firme (evento 'confirmed') o que ya se le avisó
    const { rowCount } = await tx.query(
      `INSERT INTO booking_reminders (tenant_id, booking_id, location_id, event, state, next_attempt_at)
       SELECT b.tenant_id, b.id, b.location_id, 'booking_cancelled', 'pending', $2::timestamptz
         FROM bookings b
        WHERE b.location_id = $1 AND b.status = 'cancelled' AND b.starts_at > $2::timestamptz
          AND EXISTS (SELECT 1 FROM booking_events e WHERE e.booking_id = b.id AND e.event = 'cancelled' AND e.created_at > $2::timestamptz - make_interval(secs => $4::float8))
          AND (EXISTS (SELECT 1 FROM booking_events e WHERE e.booking_id = b.id AND e.event = 'confirmed')
               OR EXISTS (SELECT 1 FROM booking_reminders r WHERE r.booking_id = b.id AND r.state IN ('sent', 'delivered', 'read')))
          AND NOT EXISTS (SELECT 1 FROM booking_reminders r WHERE r.booking_id = b.id AND r.event = 'booking_cancelled')
        ORDER BY b.starts_at, b.id LIMIT $3
       ON CONFLICT (booking_id, event) DO NOTHING`,
      [locationId, now, limit, NOTICE_WINDOW_MS / 1000],
    );
    return rowCount ?? 0;
  }

  /** Reclama una fila, la revalida y, si corresponde, la envía. Devuelve qué pasó con ella (null = otro proceso la tomó). */
  private async process(tenantId: string, locationId: string, id: string, now: Date): Promise<"sent" | "skipped" | "cancelled" | "failed" | "deferred" | null> {
    const claimed = await withTenant(this.o.db, tenantId, async (tx) => {
      const row = (
        await tx.query("UPDATE booking_reminders SET state = 'sending', updated_at = $2 WHERE id = $1 AND state = 'pending' AND next_attempt_at <= $2 RETURNING *", [id, now])
      ).rows[0];
      if (!row) return null;
      const verdict = await this.revalidate(tx, row, now);
      if (verdict.kind === "done") {
        await tx.query("UPDATE booking_reminders SET state = $2, skip_reason = $3, updated_at = $4 WHERE id = $1", [id, verdict.state, verdict.reason, now]);
      } else if (verdict.kind === "wait") {
        await tx.query("UPDATE booking_reminders SET state = 'pending', next_attempt_at = $2, skip_reason = $3, updated_at = $4 WHERE id = $1", [id, verdict.until, verdict.reason, now]);
      }
      return { row, verdict };
    });
    if (!claimed) return null;
    const { row, verdict } = claimed;
    if (verdict.kind === "done") return verdict.state;
    if (verdict.kind === "wait") return "deferred";

    // envío por red FUERA de la transacción: no se mantiene una conexión de la base mientras Meta responde
    let wamid: string | null = null;
    let failure: unknown = null;
    try {
      ({ wamid } = await this.o.sender.sendTemplate(verdict.phoneNumberId, verdict.to, verdict.template, verdict.token));
    } catch (err) {
      failure = err;
    }
    try {
      return await withTenant(this.o.db, tenantId, (tx) => this.record(tx, row, verdict.connectionId, locationId, now, wamid, failure));
    } catch (err) {
      // Anotar el resultado falló (base de datos) con el envío ya intentado: Meta pudo haberlo aceptado. No se reenvía: queda
      // "unconfirmed" (si ni eso se puede, la fila sigue "sending" y la pasada siguiente la deja "unconfirmed")
      this.log.error(`[whatsapp] no se pudo anotar el resultado del aviso ${id}`, err instanceof Error ? err.name : "");
      try {
        await withTenant(this.o.db, tenantId, (tx) => tx.query("UPDATE booking_reminders SET state = 'unconfirmed', last_error = 'uncertain', updated_at = $2 WHERE id = $1 AND state = 'sending'", [id, now]));
      } catch (err2) {
        this.log.error(`[whatsapp] el aviso ${id} quedó sin confirmar y no se pudo marcar`, err2 instanceof Error ? err2.name : "");
      }
      return "failed";
    }
  }

  /** Todo lo que tiene que seguir siendo cierto al momento de enviar. */
  private async revalidate(tx: Tx, row: any, now: Date): Promise<Verdict> {
    const key = this.o.key;
    const event: ReminderEvent = row.event;
    // el negocio suspendido o dado de baja no envía nada (tenants no tiene RLS)
    const tenant = (await tx.query("SELECT status FROM tenants WHERE id = current_setting('app.tenant_id')::uuid")).rows[0];
    if (!tenant || tenant.status !== "active") return { kind: "done", state: "skipped", reason: "tenant_inactive" };
    const setting = (await tx.query("SELECT * FROM whatsapp_template_settings WHERE location_id = $1 AND event = $2", [row.location_id, event])).rows[0];
    if (!setting || !setting.enabled) return { kind: "done", state: "skipped", reason: "template_disabled" };
    const conn = await ownConnection(tx, row.location_id, "id, status, token_enc, external_account_id");
    if (!conn) return { kind: "done", state: "skipped", reason: "no_connection" };
    if (conn.status !== "ok" || !key || !conn.token_enc) return { kind: "wait", until: new Date(now.getTime() + CONNECTION_WAIT_MS), reason: "connection_unavailable" };

    const b = (
      await tx.query(
        `SELECT b.status, b.starts_at, b.guest_name, b.customer_id, s.name AS service_name, s.name_en, l.timezone, coalesce(l.public_name, l.name) AS site_name, t.country
           FROM bookings b JOIN services s ON s.id = b.service_id JOIN locations l ON l.id = b.location_id JOIN tenants t ON t.id = b.tenant_id
          WHERE b.id = $1`,
        [row.booking_id],
      )
    ).rows[0];
    if (!b) return { kind: "done", state: "cancelled", reason: "booking_missing" };
    const startsAt: Date = b.starts_at;

    if (event === "booking_cancelled") {
      if (b.status !== "cancelled") return { kind: "done", state: "cancelled", reason: "booking_not_cancelled" };
      if (startsAt.getTime() <= now.getTime()) return { kind: "done", state: "cancelled", reason: "past" };
    } else {
      if (b.status !== "confirmed") return { kind: "done", state: "cancelled", reason: "booking_not_confirmed" };
      if (event === "booking_confirmed" && startsAt.getTime() <= now.getTime()) return { kind: "done", state: "cancelled", reason: "past" };
      if (event === "booking_reminder") {
        if (startsAt.getTime() < now.getTime() + REMINDER_MIN_LEAD_MS) return { kind: "done", state: "cancelled", reason: "too_late" };
        // la reserva se movió más lejos: el recordatorio espera a su nueva hora
        const dueAt = startsAt.getTime() - setting.hours_before * 3600_000;
        if (dueAt > now.getTime()) return { kind: "wait", until: new Date(dueAt), reason: null };
      }
    }

    const c = (await tx.query(`SELECT c.name, c.phone_e164, ${consentOkSql("$2")} AS consent FROM customers c WHERE c.id = $1`, [b.customer_id, now])).rows[0];
    if (!c || !c.phone_e164) return { kind: "done", state: "skipped", reason: "no_phone" };
    const phone = normalizePhone(c.phone_e164, b.country);
    if (!phone) return { kind: "done", state: "skipped", reason: "invalid_phone" };
    if (!c.consent) return { kind: "done", state: "skipped", reason: "no_consent" };

    // la plantilla debe estar aprobada: si no, la fila espera (el estado se vuelve a consultar solo cada 10 minutos)
    if (setting.status !== "approved") return { kind: "wait", until: new Date(now.getTime() + TEMPLATE_WAIT_MS), reason: "template_not_approved" };

    const quiet = nextAllowedSend(now, b.timezone);
    if (quiet) return { kind: "wait", until: quiet, reason: "quiet_hours" };

    const en = String(setting.language).toLowerCase().startsWith("en");
    const bodyParams = buildTemplateParams({
      name: b.guest_name ?? c.name,
      service: en && b.name_en ? b.name_en : b.service_name,
      startsAt,
      timezone: b.timezone,
      site: b.site_name,
      language: setting.language,
    });
    return {
      kind: "send",
      to: phone.replace(/^\+/, ""),
      phoneNumberId: conn.external_account_id,
      token: decryptSecret(conn.token_enc, key, ownSecretAad(conn.id, "token")),
      connectionId: conn.id,
      template: { name: setting.template_name, language: setting.language, bodyParams },
    };
  }

  /** Anota el resultado de un envío (éxito, rechazo permanente, fallo pasajero o token vencido). */
  private async record(tx: Tx, row: any, connectionId: string, locationId: string, now: Date, wamid: string | null, failure: unknown): Promise<"sent" | "failed" | "deferred"> {
    const id: string = row.id;
    if (failure instanceof UncertainSendError || (!failure && !wamid)) {
      // sin confirmar: no se reintenta (podría duplicarse); se ve en la lista de avisos recientes
      await tx.query("UPDATE booking_reminders SET state = 'unconfirmed', attempts = attempts + 1, last_error = 'uncertain', skip_reason = NULL, updated_at = $2 WHERE id = $1", [id, now]);
      this.log.warn(`[whatsapp] aviso ${id}: el envío no se pudo confirmar; no se reintenta`);
      return "failed";
    }
    if (!failure && wamid) {
      await tx.query("UPDATE booking_reminders SET state = 'sent', wamid = $2, attempts = attempts + 1, last_error = NULL, skip_reason = NULL, updated_at = $3 WHERE id = $1", [id, wamid, now]);
      return "sent";
    }
    const api = failure instanceof ChannelApiError ? failure : null;
    const code = api?.info.code;
    // 1. el token de la conexión ya no sirve: la conexión queda marcada y el aviso espera (no cuenta como intento)
    if (api?.info.tokenProblem) {
      await tx.query("UPDATE channel_connections SET status = $2, last_error = $3, updated_at = now() WHERE id = $1 AND status = 'ok'", [
        connectionId,
        api.info.expired ? "expired" : "error",
        api.info.expired ? WHATSAPP_LAST_ERRORS.tokenExpired : WHATSAPP_LAST_ERRORS.tokenRejected,
      ]);
      await tx.query("UPDATE booking_reminders SET state = 'pending', next_attempt_at = $2, skip_reason = 'connection_expired', last_error = 'token', updated_at = $3 WHERE id = $1", [id, new Date(now.getTime() + CONNECTION_WAIT_MS), now]);
      this.log.warn(`[whatsapp] aviso ${id}: la conexión del sitio ${locationId} quedó fuera de servicio (http ${api.info.httpStatus}, código ${code ?? "-"})`);
      return "deferred";
    }
    // 2. rechazos que no se arreglan reintentando
    const permanent = code !== undefined ? PERMANENT[code] : undefined;
    if (permanent || (api && !api.info.transient)) {
      const reason = permanent?.reason ?? "rejected_by_meta";
      if (permanent?.template) {
        await tx.query("UPDATE whatsapp_template_settings SET status = $3, updated_at = now() WHERE location_id = $1 AND event = $2", [locationId, row.event, permanent.template]);
      }
      await tx.query("UPDATE booking_reminders SET state = 'failed', attempts = attempts + 1, last_error = $2, skip_reason = NULL, updated_at = $3 WHERE id = $1", [id, reason, now]);
      this.log.warn(`[whatsapp] aviso ${id} rechazado por Meta (http ${api?.info.httpStatus ?? "-"}, código ${code ?? "-"}): ${reason}`);
      return "failed";
    }
    // 3. fallo pasajero (429, 5xx, red, tiempo agotado): reintento con retroceso exponencial acotado
    const attempts = (row.attempts as number) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await tx.query("UPDATE booking_reminders SET state = 'failed', attempts = $2, last_error = 'unavailable', updated_at = $3 WHERE id = $1", [id, attempts, now]);
      this.log.warn(`[whatsapp] aviso ${id} falló tras ${attempts} intentos`);
      return "failed";
    }
    await tx.query("UPDATE booking_reminders SET state = 'pending', attempts = $2, last_error = 'transient', skip_reason = NULL, next_attempt_at = $3, updated_at = $4 WHERE id = $1", [
      id,
      attempts,
      new Date(now.getTime() + reminderBackoffMs(attempts - 1)),
      now,
    ]);
    return "deferred";
  }

  // ---------- estados de entrega (webhook) ----------

  /**
   * Estados de entrega de la conexión propia de un sitio (su webhook). Solo se toman los de SU número. Los estados solo
   * avanzan (sent, delivered, read) y nunca retroceden; un "failed" solo vale antes de entregarse; un wamid que no es de
   * ningún aviso se ignora. Devuelve cuántos avisos cambiaron.
   */
  async applyStatuses(tenantId: string, locationId: string, accountId: string, statuses: DeliveryStatus[]): Promise<number> {
    const mine = statuses.filter((s) => s.phoneNumberId === accountId);
    if (!mine.length) return 0;
    const now = this.clock();
    return withTenant(this.o.db, tenantId, async (tx) => {
      let changed = 0;
      for (const s of mine) {
        if (s.status === "sent") continue; // ya está "sent" desde que Meta aceptó el envío
        const from = s.status === "delivered" ? ["sent"] : s.status === "read" ? ["sent", "delivered"] : ["sent", "sending"];
        const permanent = s.errorCode !== undefined ? PERMANENT[s.errorCode] : undefined;
        const { rows } = await tx.query(
          `UPDATE booking_reminders SET state = $3, last_error = $4, updated_at = $5
            WHERE wamid = $1 AND location_id = $2 AND state = ANY($6::text[]) RETURNING event`,
          [s.wamid, locationId, s.status, s.status === "failed" ? (permanent?.reason ?? "delivery_failed") : null, now, from],
        );
        changed += rows.length;
        if (rows[0] && s.status === "failed" && permanent?.template) {
          await tx.query("UPDATE whatsapp_template_settings SET status = $3, updated_at = now() WHERE location_id = $1 AND event = $2", [locationId, rows[0].event, permanent.template]);
        }
      }
      return changed;
    });
  }

  /**
   * Estados de entrega que llegan por el webhook GLOBAL (el de la plataforma): el número se resuelve a su sitio y solo se
   * aceptan los de sitios SIN conexión propia (una conexión propia solo recibe por su propio webhook, con su propio secreto).
   */
  async applyStatusesForAccount(statuses: DeliveryStatus[]): Promise<number> {
    let changed = 0;
    const accounts = [...new Set(statuses.map((s) => s.phoneNumberId))];
    for (const accountId of accounts) {
      const { rows } = await this.o.db.query("SELECT * FROM resolve_channel_location('whatsapp', $1)", [accountId]);
      const loc = rows[0];
      if (!loc) continue;
      const own = await withTenant(this.o.db, loc.tenant_id, (tx) => hasOwnConnection(tx, loc.location_id));
      if (own) continue;
      changed += await this.applyStatuses(loc.tenant_id, loc.location_id, accountId, statuses);
    }
    return changed;
  }
}
