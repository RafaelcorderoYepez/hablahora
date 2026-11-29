import { DateTime } from "luxon";
import type { CurrencyCode } from "@hablahora/contracts";
import type {
  AvailabilityException,
  AvailabilityRule,
  BookingPolicy,
  BusyBlock,
  DurationRule,
  Resource,
  Service,
  Weekday,
} from "../types.js";
import type { Tx } from "./tenant.js";

/** Política por defecto si la sucursal no configuró ninguna. */
export const DEFAULT_POLICY: BookingPolicy & {
  cancelCutoffMin: number;
  holdTtlSec: number;
  autoConfirm: boolean;
  /** alojamiento: horas locales "HH:mm" de entrada y de salida */
  checkInTime: string;
  checkOutTime: string;
} = {
  slotIntervalMin: 15,
  minLeadTimeMin: 60,
  maxAdvanceDays: 60,
  maxPartySize: null,
  pacingMaxCovers: null,
  cancelCutoffMin: 120,
  holdTtlSec: 300,
  autoConfirm: true,
  checkInTime: "15:00",
  checkOutTime: "11:00",
};

export type FullPolicy = typeof DEFAULT_POLICY;

export interface ServiceRow extends Service {
  name: string;
  locationId: string;
  /** en la unidad mínima de `currency` (la del negocio) */
  price: number | null;
  currency: CurrencyCode;
  description: string | null;
  nameEn: string | null;
  descriptionEn: string | null;
  /** alojamiento: noches mínimas y máximas (null = sin tope) */
  minNights: number | null;
  maxNights: number | null;
}

export async function getLocationTimezone(tx: Tx, locationId: string): Promise<string | null> {
  const { rows } = await tx.query("SELECT timezone FROM locations WHERE id = $1", [locationId]);
  return rows[0]?.timezone ?? null;
}

export async function listServices(tx: Tx, locationId: string): Promise<ServiceRow[]> {
  const { rows } = await tx.query(
    `SELECT s.*, t.currency, coalesce(array_agg(sr.resource_id) FILTER (WHERE sr.resource_id IS NOT NULL), '{}') AS resource_ids
       FROM services s
       JOIN tenants t ON t.id = s.tenant_id
       LEFT JOIN service_resources sr ON sr.service_id = s.id
      WHERE s.location_id = $1 AND s.is_active
      GROUP BY s.id, t.currency
      ORDER BY s.name`,
    [locationId],
  );
  return rows.map(mapService);
}

export async function getService(tx: Tx, locationId: string, serviceId: string): Promise<ServiceRow | null> {
  const { rows } = await tx.query(
    `SELECT s.*, t.currency, coalesce(array_agg(sr.resource_id) FILTER (WHERE sr.resource_id IS NOT NULL), '{}') AS resource_ids
       FROM services s
       JOIN tenants t ON t.id = s.tenant_id
       LEFT JOIN service_resources sr ON sr.service_id = s.id
      WHERE s.id = $1 AND s.location_id = $2 AND s.is_active
      GROUP BY s.id, t.currency`,
    [serviceId, locationId],
  );
  return rows[0] ? mapService(rows[0]) : null;
}

function mapService(r: any): ServiceRow {
  const rules: DurationRule[] = (r.duration_rules ?? []).map((x: any) => ({
    partyMax: x.party_max ?? x.partyMax,
    min: x.min,
  }));
  return {
    id: r.id,
    name: r.name,
    locationId: r.location_id,
    resourceKind: r.resource_kind,
    durationMin: r.duration_min,
    durationRules: rules,
    bufferAfterMin: r.buffer_after_min,
    price: r.price,
    currency: r.currency,
    description: r.description ?? null,
    nameEn: r.name_en ?? null,
    descriptionEn: r.description_en ?? null,
    minNights: r.min_nights ?? null,
    maxNights: r.max_nights ?? null,
    resourceIds: r.resource_ids,
  };
}

export async function getPolicy(tx: Tx, locationId: string, serviceId: string): Promise<FullPolicy> {
  const { rows } = await tx.query(
    `SELECT * FROM booking_policies
      WHERE location_id = $1 AND (service_id = $2 OR service_id IS NULL)
      ORDER BY service_id NULLS LAST
      LIMIT 1`,
    [locationId, serviceId],
  );
  const p = rows[0];
  if (!p) return { ...DEFAULT_POLICY };
  return {
    slotIntervalMin: p.slot_interval_min,
    minLeadTimeMin: p.min_lead_time_min,
    maxAdvanceDays: p.max_advance_days,
    maxPartySize: p.max_party_size,
    pacingMaxCovers: p.pacing_max_covers,
    cancelCutoffMin: p.cancel_cutoff_min,
    holdTtlSec: p.hold_ttl_sec,
    autoConfirm: p.auto_confirm,
    // time llega como "15:00:00"
    checkInTime: String(p.check_in_time).slice(0, 5),
    checkOutTime: String(p.check_out_time).slice(0, 5),
  };
}

export async function getResources(tx: Tx, locationId: string): Promise<(Resource & { name: string })[]> {
  const { rows } = await tx.query(
    // los que atienden en este sitio (un profesional puede atender en varios)
    `SELECT r.* FROM resources r
       JOIN resource_locations rl ON rl.resource_id = r.id
      WHERE rl.location_id = $1`,
    [locationId],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    capacityMin: r.capacity_min,
    capacityMax: r.capacity_max,
    isActive: r.is_active,
    sortOrder: r.sort_order,
  }));
}

export async function getRules(tx: Tx, locationId: string): Promise<AvailabilityRule[]> {
  const { rows } = await tx.query(
    `SELECT resource_id, weekday, to_char(start_time, 'HH24:MI') AS start_time,
            to_char(end_time, 'HH24:MI') AS end_time, valid_from, valid_until
       FROM availability_rules
      WHERE location_id = $1 AND resource_id IS NULL
         OR (location_id IS NULL OR location_id = $1)
            AND resource_id IN (SELECT resource_id FROM resource_locations WHERE location_id = $1)`,
    [locationId],
  );
  return rows.map((r) => ({
    resourceId: r.resource_id,
    weekday: r.weekday as Weekday,
    startTime: r.start_time,
    endTime: r.end_time,
    validFrom: r.valid_from ?? undefined,
    validUntil: r.valid_until ?? undefined,
  }));
}

/** Rango amplio alrededor del día de servicio (cubre turnos que cruzan medianoche). */
export function serviceDayRange(date: string, timezone: string): [Date, Date] {
  const d = DateTime.fromISO(date, { zone: timezone }).startOf("day");
  return [d.minus({ days: 1 }).toJSDate(), d.plus({ days: 2 }).toJSDate()];
}

export async function getExceptions(
  tx: Tx,
  locationId: string,
  [from, to]: [Date, Date],
): Promise<AvailabilityException[]> {
  const { rows } = await tx.query(
    `SELECT resource_id, lower(period) AS start, upper(period) AS "end", kind
       FROM availability_exceptions
      WHERE period && tstzrange($2, $3)
        AND (location_id = $1 AND resource_id IS NULL
             OR (location_id IS NULL OR location_id = $1)
                AND resource_id IN (SELECT resource_id FROM resource_locations WHERE location_id = $1))`,
    [locationId, from, to],
  );
  return rows.map((r) => ({ resourceId: r.resource_id, start: r.start, end: r.end, kind: r.kind }));
}

/**
 * Ocupación vigente de los recursos del sitio: reservas activas y holds que no
 * vencieron, en este sitio o en otro (un profesional puede atender en varios), más las horas
 * ocupadas del calendario externo del negocio (`external_busy`, marcadas `external: true`).
 */
export async function getBusy(
  tx: Tx,
  locationId: string,
  [from, to]: [Date, Date],
  now: Date,
): Promise<BusyBlock[]> {
  const { rows } = await tx.query(
    `SELECT br.booking_id, br.resource_id, lower(br.period) AS start, upper(br.period) AS "end",
            b.starts_at, b.party_size
       FROM booking_resources br
       JOIN bookings b ON b.id = br.booking_id
      WHERE br.resource_id IN (SELECT resource_id FROM resource_locations WHERE location_id = $1)
        AND br.is_active
        AND br.period && tstzrange($2, $3)
        AND NOT (b.status = 'hold' AND b.hold_expires_at < $4)`,
    [locationId, from, to, now],
  );
  const blocks: BusyBlock[] = rows.map((r) => ({
    bookingId: r.booking_id,
    resourceId: r.resource_id,
    start: r.start,
    end: r.end,
    bookingStartsAt: r.starts_at,
    partySize: r.party_size,
  }));
  return [...blocks, ...(await getExternalBusy(tx, locationId, [from, to]))];
}

/**
 * Horas ocupadas importadas del calendario externo para los recursos del sitio (solo de vínculos con
 * importación activa). Solo el periodo: nunca hay título ni texto. Sin buffer: `end` es el fin del evento.
 */
export async function getExternalBusy(tx: Tx, locationId: string, [from, to]: [Date, Date]): Promise<BusyBlock[]> {
  const { rows } = await tx.query(
    `SELECT eb.resource_id, lower(eb.period) AS start, upper(eb.period) AS "end"
       FROM external_busy eb
       JOIN calendar_links l ON l.id = eb.link_id AND l.import
      WHERE eb.resource_id IN (SELECT resource_id FROM resource_locations WHERE location_id = $1)
        AND eb.period && tstzrange($2, $3)`,
    [locationId, from, to],
  );
  return rows.map((r) => ({
    bookingId: null,
    resourceId: r.resource_id,
    start: r.start,
    end: r.end,
    bookingStartsAt: r.start,
    partySize: 0,
    external: true,
  }));
}

/**
 * Ocupación de las habitaciones del sitio en el rango de una estadía: lo mismo que `getBusy`
 * (reservas activas y holds vigentes, de este sitio o de otro que comparta la habitación, y las horas
 * ocupadas del calendario externo, que ocupan las noches que tocan), pero
 * el rango es el de la entrada a la salida y no el día de servicio de los turnos.
 */
export async function getStayBusy(tx: Tx, locationId: string, range: [Date, Date], now: Date): Promise<BusyBlock[]> {
  return getBusy(tx, locationId, range, now);
}

/**
 * Libera holds vencidos del negocio (RLS: todos sus sitios) dentro de la
 * transacción actual, para que no bloqueen la restricción EXCLUDE mientras el
 * job no corre. Es de todo el negocio porque un profesional puede tener un
 * hold vencido en otro sitio.
 */
export async function expireStaleHoldsAt(tx: Tx, now: Date): Promise<void> {
  await tx.query(
    `WITH expired AS (
       UPDATE bookings SET status = 'expired', updated_at = $1
        WHERE status = 'hold' AND hold_expires_at < $1
        RETURNING id)
     UPDATE booking_resources br SET is_active = false
       FROM expired e WHERE br.booking_id = e.id`,
    [now],
  );
}

/**
 * Cliente con teléfono probado por el canal (WhatsApp). Solo estos se
 * deduplican por teléfono: el mismo número es la misma persona.
 */
export async function upsertVerifiedCustomer(
  tx: Tx,
  tenantId: string,
  phone: string,
  verifiedVia: string,
  name?: string,
): Promise<string> {
  const { rows } = await tx.query(
    `INSERT INTO customers (tenant_id, phone_e164, name, verified_via, whatsapp_optin_at, whatsapp_optin_source)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'whatsapp' THEN now() END, CASE WHEN $4 = 'whatsapp' THEN 'whatsapp_chat' END)
     ON CONFLICT (tenant_id, phone_e164) WHERE verified_via IS NOT NULL
       -- el nombre solo completa un cliente sin nombre: uno distinto es de otra persona (la reserva lo guarda).
       -- Quien escribe por WhatsApp acepta los avisos por ese canal, salvo que ya se haya dado de baja (solo "ALTA" lo revierte)
       DO UPDATE SET name = coalesce(customers.name, EXCLUDED.name),
                     whatsapp_optin_at = CASE WHEN customers.whatsapp_optin_at IS NULL AND customers.whatsapp_optout_at IS NULL
                                              THEN EXCLUDED.whatsapp_optin_at ELSE customers.whatsapp_optin_at END,
                     whatsapp_optin_source = CASE WHEN customers.whatsapp_optin_at IS NULL AND customers.whatsapp_optout_at IS NULL
                                                  THEN EXCLUDED.whatsapp_optin_source ELSE customers.whatsapp_optin_source END
     RETURNING id`,
    [tenantId, phone, name ?? null, verifiedVia],
  );
  return rows[0].id;
}

export async function findVerifiedCustomer(tx: Tx, phone: string): Promise<string | null> {
  const { rows } = await tx.query(
    "SELECT id FROM customers WHERE phone_e164 = $1 AND verified_via IS NOT NULL",
    [phone],
  );
  return rows[0]?.id ?? null;
}
