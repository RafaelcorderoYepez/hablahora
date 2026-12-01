import type {
  BookingsQuery,
  CustomerSearchResult,
  DayAgenda,
  ConversationDetail,
  ConversationPage,
  ConversationsQuery,
  ConversationSummary,
  MerchantBooking,
  StaysCalendar,
  StaysCalendarQuery,
} from "@hablahora/contracts";
import { DateTime } from "luxon";
import { getConversationTrace } from "../agent/trace.js";
import { getExceptions, getResources, getRules, serviceDayRange } from "../db/repository.js";
import type { Tx } from "../db/tenant.js";
import { normalize, type Interval } from "../intervals.js";
import { dayWindows } from "../slots.js";
import { assertBookingModel, businessBookingModel, businessResourceKind, CLOSURE_HIT_SQL } from "./config.js";
import { businessTimezone, listLocationRefs, localDate, localTime, MerchantError, nextLocalDay, startOfLocalDay } from "./common.js";

// ---------------------------------------------------------------------
// Reservas
// ---------------------------------------------------------------------

const BOOKING_SELECT = `
  SELECT b.id, b.starts_at, b.ends_at, b.status, b.source, b.conversation_id, b.notes, b.guest_name, b.party_size, b.created_at, b.nights, b.unit_price,
         s.id AS service_id, s.name AS service_name, s.resource_kind,
         l.id AS location_id, l.name AS location_name,
         r.id AS staff_id, r.name AS staff_name,
         c.id AS customer_id, c.name AS customer_name, c.phone_e164, c.email
    FROM bookings b
    JOIN services s ON s.id = b.service_id
    JOIN locations l ON l.id = b.location_id
    -- el profesional: el recurso activo, o el último que tuvo si se canceló
    LEFT JOIN LATERAL (
      SELECT resource_id FROM booking_resources br WHERE br.booking_id = b.id
       ORDER BY br.is_active DESC LIMIT 1) br ON true
    LEFT JOIN resources r ON r.id = br.resource_id
    LEFT JOIN customers c ON c.id = b.customer_id`;

/**
 * Reservas de la empresa (o de un sitio) entre dos fechas locales, con filtros. Por hora de inicio; en
 * alojamiento, las estadías que se solapan con el rango (una que empezó antes y sigue en curso también sale).
 */
export async function listBookings(tx: Tx, q: BookingsQuery): Promise<{ items: MerchantBooking[] }> {
  const timezone = await businessTimezone(tx);
  const stay = (await businessBookingModel(tx)) === "stay";
  const { rows } = await tx.query(
    `${BOOKING_SELECT}
      WHERE ($1::uuid IS NULL OR b.location_id = $1)
        AND (CASE WHEN $8::boolean THEN b.starts_at < $3 AND b.ends_at > $2 ELSE b.starts_at >= $2 AND b.starts_at < $3 END)
        -- sin filtro de estado, los apartados vencidos no salen: nunca fueron reservas
        AND (CASE WHEN $4::booking_status[] IS NULL THEN b.status <> 'expired' ELSE b.status = ANY($4) END)
        AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM booking_resources x WHERE x.booking_id = b.id AND x.resource_id = $5))
        AND ($6::text IS NULL OR b.source = $6)
        AND ($7::text IS NULL OR c.name ILIKE $7 OR c.email ILIKE $7 OR c.phone_e164 ILIKE $7)
      ORDER BY b.starts_at, b.created_at
      LIMIT 5000`,
    [
      q.locationId ?? null,
      startOfLocalDay(q.from, timezone),
      nextLocalDay(q.to, timezone),
      q.status?.length ? q.status : null,
      q.staffId ?? null,
      q.source ?? null,
      q.q ? likePattern(q.q) : null,
      stay,
    ],
  );
  return { items: rows.map((r) => mapBooking(r, timezone)) };
}

/**
 * La agenda de un día, de toda la empresa o de un sitio: horario de los sitios
 * y de cada columna (profesional o mesa, ya con cierres y aperturas especiales) y las reservas
 * vigentes, en minutos desde la medianoche local. Un turno que cruza la
 * medianoche pasa de 1440. Una persona que atiende en varios sitios es una
 * sola columna: su horario es el de todos sus sitios juntos.
 */
export async function dayAgenda(tx: Tx, date: string, now: Date, locationId: string | null = null): Promise<DayAgenda> {
  // la agenda por horas no sirve para habitaciones: la consola usa el calendario de estadías
  if ((await businessBookingModel(tx)) === "stay") {
    throw new MerchantError("conflict", "Un negocio de alojamiento usa el calendario de estadías, no la agenda por horas", "wrong_booking_model");
  }
  const timezone = await businessTimezone(tx);
  const locations = await listLocationRefs(tx);
  if (locationId && !locations.some((l) => l.id === locationId)) throw new MerchantError("not_found", "Sitio no encontrado", "location_not_found");
  const sites = locationId ? locations.filter((l) => l.id === locationId) : locations;
  // las columnas son los recursos del rubro: profesionales o mesas
  const kind = await businessResourceKind(tx);

  let open: Interval[] = [];
  const staff = new Map<string, { id: string; name: string; sortOrder: number; locationIds: string[]; windows: Interval[] }>();
  for (const site of sites) {
    const resources = (await getResources(tx, site.id)).filter((r) => r.kind === kind && r.isActive);
    const rules = await getRules(tx, site.id);
    const exceptions = await getExceptions(tx, site.id, serviceDayRange(date, timezone));
    const windows = dayWindows({ timezone, date, rules, exceptions }, resources);
    open = open.concat(windows.location);
    for (const r of resources) {
      const entry = staff.get(r.id) ?? { id: r.id, name: r.name, sortOrder: r.sortOrder ?? 0, locationIds: [], windows: [] };
      entry.locationIds.push(site.id);
      entry.windows = entry.windows.concat(windows.byResource.get(r.id) ?? []);
      staff.set(r.id, entry);
    }
  }
  const columns = [...staff.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));

  const dayStart = DateTime.fromISO(date, { zone: timezone }).startOf("day").toMillis();
  const toMinutes = (list: Interval[]) =>
    normalize(list).map(([a, b]) => ({ start: Math.round((a - dayStart) / 60_000), end: Math.round((b - dayStart) / 60_000) }));

  // con un sitio filtrado, también lo que su equipo tiene ese día en otros sitios
  const { rows } = await tx.query(
    `${BOOKING_SELECT}
      WHERE b.starts_at >= $2 AND b.starts_at < $3
        AND b.status NOT IN ('cancelled', 'expired')
        AND NOT (b.status = 'hold' AND b.hold_expires_at < $4)
        AND ($1::uuid IS NULL OR b.location_id = $1 OR br.resource_id = ANY($5))
      ORDER BY b.starts_at, b.created_at`,
    [locationId, startOfLocalDay(date, timezone), nextLocalDay(date, timezone), now, columns.map((c) => c.id)],
  );
  // ocupación importada de Google: solo recurso y tramo (nunca otra columna), de los recursos de las columnas
  const { rows: busyRows } = await tx.query(
    `SELECT resource_id, lower(period) AS s, upper(period) AS e
       FROM external_busy
      WHERE resource_id = ANY($1::uuid[]) AND period && tstzrange($2, $3, '[)')
      ORDER BY resource_id, lower(period)`,
    [columns.map((c) => c.id), startOfLocalDay(date, timezone), nextLocalDay(date, timezone)],
  );
  const busy = busyRows.map((r) => ({
    resourceId: r.resource_id as string,
    start: Math.max(0, Math.round((r.s.getTime() - dayStart) / 60_000)),
    end: Math.round((r.e.getTime() - dayStart) / 60_000),
  }));
  return {
    date,
    timezone,
    locations,
    locationId,
    open: toMinutes(open),
    busy,
    staff: columns.map((r) => ({ id: r.id, name: r.name, locationIds: r.locationIds, windows: toMinutes(r.windows) })),
    bookings: rows.map((r) => ({
      ...mapBooking(r, timezone),
      startMin: Math.round((r.starts_at.getTime() - dayStart) / 60_000),
      endMin: Math.round((r.ends_at.getTime() - dayStart) / 60_000),
    })),
  };
}

/**
 * Calendario de estadías: una fila por habitación y las estadías que tocan la ventana [from, to]
 * (fechas locales, inclusive). Una estadía ocupa las noches entrada <= d < salida. Sin canceladas ni
 * apartados vencidos. Las habitaciones inactivas solo salen si tienen estadías en la ventana. Con un
 * sitio filtrado, las habitaciones de ese sitio y las estadías de ese sitio (con la habitación en que estén).
 */
export async function staysCalendar(tx: Tx, q: StaysCalendarQuery, now: Date): Promise<StaysCalendar> {
  await assertBookingModel(tx, "stay");
  const timezone = await businessTimezone(tx);
  const locations = await listLocationRefs(tx);
  if (q.locationId && !locations.some((l) => l.id === q.locationId)) {
    throw new MerchantError("not_found", "Sitio no encontrado", "location_not_found");
  }
  const { rows: cur } = await tx.query("SELECT currency FROM tenants WHERE id = current_setting('app.tenant_id')::uuid");
  const currency: string = cur[0].currency;

  const bookingRows = await tx.query(
    `${BOOKING_SELECT}
      WHERE b.starts_at < $3 AND b.ends_at > $2
        AND b.status NOT IN ('cancelled', 'expired')
        AND NOT (b.status = 'hold' AND b.hold_expires_at < $4)
        AND ($1::uuid IS NULL OR b.location_id = $1)
        AND s.resource_kind = 'room'
      ORDER BY b.starts_at, b.created_at`,
    [q.locationId ?? null, startOfLocalDay(q.from, timezone), nextLocalDay(q.to, timezone), now],
  );
  const withBookings = new Set<string>(bookingRows.rows.map((r) => r.staff_id).filter(Boolean));

  const roomRows = await tx.query(
    `SELECT r.id, r.name, r.is_active, r.capacity_max,
            (SELECT coalesce(array_agg(sr.service_id ORDER BY sr.service_id), '{}') FROM service_resources sr WHERE sr.resource_id = r.id) AS service_ids,
            (SELECT coalesce(array_agg(rl.location_id ORDER BY l.created_at, l.id), '{}')
               FROM resource_locations rl JOIN locations l ON l.id = rl.location_id WHERE rl.resource_id = r.id) AS location_ids
       FROM resources r
      WHERE r.kind = 'room'
      ORDER BY r.sort_order, r.name, r.id`,
  );
  const rooms = roomRows.rows
    .filter((r) => withBookings.has(r.id) || (r.is_active && (!q.locationId || r.location_ids.includes(q.locationId))))
    .map((r) => ({
      id: r.id as string,
      name: r.name as string,
      capacityMax: r.capacity_max as number,
      active: r.is_active as boolean,
      locationIds: r.location_ids as string[],
      serviceIds: r.service_ids as string[],
    }));

  return {
    timezone,
    from: q.from,
    to: q.to,
    locations,
    rooms,
    bookings: bookingRows.rows.map((r) => {
      const checkIn = localDate(r.starts_at, timezone);
      const checkOut = localDate(r.ends_at, timezone);
      const nights = r.nights ?? Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86_400_000);
      return {
        id: r.id,
        roomId: r.staff_id ?? null,
        serviceId: r.service_id,
        serviceName: r.service_name,
        checkIn,
        checkOut,
        nights,
        guests: r.party_size,
        status: r.status,
        source: r.source,
        customerName: r.customer_name ?? null,
        guestName: r.guest_name ?? null,
        totalPrice: r.unit_price != null ? r.unit_price * nights : null,
        currency,
        locationId: r.location_id,
        locationName: r.location_name,
        conversationId: r.conversation_id,
      };
    }),
  };
}

// ---------------------------------------------------------------------
// Clientes
// ---------------------------------------------------------------------

/** Busca clientes por nombre, teléfono o email (para reservar desde la consola). */
export async function searchCustomers(tx: Tx, q: string): Promise<CustomerSearchResult> {
  const { rows } = await tx.query(
    `SELECT id, name, phone_e164, email FROM customers
      WHERE name ILIKE $1 OR email ILIKE $1 OR phone_e164 ILIKE $1
      ORDER BY name NULLS LAST, created_at DESC
      LIMIT 10`,
    [likePattern(q)],
  );
  return { items: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone_e164, email: r.email })) };
}

/** Texto libre → patrón ILIKE, sin comodines del usuario. Los dígitos de un teléfono se buscan seguidos. */
function likePattern(q: string): string {
  const text = q.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  const digits = /^[\d\s()+.-]+$/.test(text) ? text.replace(/\D/g, "") : text;
  return `%${digits}%`;
}

/** Una reserva de cualquier sitio de la empresa, tal como la muestra la consola. */
export async function getBooking(tx: Tx, id: string): Promise<MerchantBooking> {
  const timezone = await businessTimezone(tx);
  const { rows } = await tx.query(`${BOOKING_SELECT} WHERE b.id = $1`, [id]);
  if (!rows[0]) throw new MerchantError("not_found", "Reserva no encontrada");
  return mapBooking(rows[0], timezone);
}

/** Máximo de reservas que devuelve `closureBookings` (el total está en `Closure.affectedBookings`). */
const CLOSURE_BOOKINGS_LIMIT = 50;

/** Las reservas activas que toca un cierre (ver `CLOSURE_HIT_SQL`), las primeras 50 por fecha. */
export async function closureBookings(tx: Tx, closureId: string): Promise<{ items: MerchantBooking[] }> {
  const timezone = await businessTimezone(tx);
  const { rows } = await tx.query(
    `${BOOKING_SELECT}
      JOIN availability_exceptions e ON e.id = $1 AND e.kind = 'closed'
     WHERE ${CLOSURE_HIT_SQL}
     ORDER BY b.starts_at, b.created_at
     LIMIT ${CLOSURE_BOOKINGS_LIMIT}`,
    [closureId],
  );
  if (!rows.length) {
    // sin filas: distinguir "cierre inexistente (o de otro negocio, por RLS)" de "cierre sin reservas"
    const found = await tx.query("SELECT 1 FROM availability_exceptions WHERE id = $1 AND kind = 'closed'", [closureId]);
    if (!found.rowCount) throw new MerchantError("not_found", "Cierre no encontrado");
  }
  return { items: rows.map((r) => mapBooking(r, timezone)) };
}

function mapBooking(r: any, zone: string): MerchantBooking {
  // alojamiento: la salida es otra fecha y el total sale del precio por noche congelado al reservar
  const stay = r.resource_kind === "room";
  return {
    id: r.id,
    date: localDate(r.starts_at, zone),
    time: localTime(r.starts_at, zone),
    endTime: localTime(r.ends_at, zone),
    status: r.status,
    source: r.source,
    service: { id: r.service_id, name: r.service_name },
    location: { id: r.location_id, name: r.location_name },
    staff: r.staff_id ? { id: r.staff_id, name: r.staff_name } : null,
    customer: r.customer_id ? { id: r.customer_id, name: r.customer_name, phone: r.phone_e164, email: r.email } : null,
    guestName: r.guest_name,
    partySize: r.party_size,
    conversationId: r.conversation_id,
    notes: r.notes,
    endDate: stay ? localDate(r.ends_at, zone) : null,
    nights: stay ? r.nights : null,
    unitPrice: stay ? r.unit_price : null,
    totalPrice: stay && r.unit_price != null && r.nights != null ? r.unit_price * r.nights : null,
    createdAt: r.created_at.toISOString(),
  };
}

// ---------------------------------------------------------------------
// Conversaciones
// ---------------------------------------------------------------------

const CONVERSATION_SELECT = `
  SELECT c.*, c.updated_at::text AS updated_at_text, l.name AS location_name,
         cu.id AS cust_id, cu.name AS customer_name, cu.phone_e164, cu.email,
         (SELECT count(*) FROM bookings b WHERE b.conversation_id = c.id)::int AS bookings_count,
         lm.content AS last_content
    FROM conversations c
    JOIN locations l ON l.id = c.location_id
    LEFT JOIN customers cu ON cu.id = c.customer_id
    -- último mensaje con texto del cliente, del agente o del equipo
    LEFT JOIN LATERAL (
      SELECT m.content FROM conversation_messages m
       WHERE m.conversation_id = c.id AND m.author IN ('customer', 'agent', 'staff')
         AND jsonb_path_exists(m.content, '$[*] ? (@.type == "text")')
       ORDER BY m.id DESC LIMIT 1) lm ON true`;

/**
 * Conversaciones con al menos un mensaje, la más reciente primero.
 * Paginación por cursor (updated_at con microsegundos + id), estable aunque lleguen mensajes nuevos.
 */
export async function listConversations(tx: Tx, q: ConversationsQuery): Promise<ConversationPage> {
  const cursor = q.cursor ? decodeCursor(q.cursor) : null;
  const { rows } = await tx.query(
    `${CONVERSATION_SELECT}
      WHERE ($1::uuid IS NULL OR c.location_id = $1)
        AND EXISTS (SELECT 1 FROM conversation_messages m WHERE m.conversation_id = c.id)
        AND ($2::boolean IS NULL OR c.handoff = $2)
        AND ($3::text IS NULL OR c.channel = $3)
        AND ($4::timestamptz IS NULL OR (c.updated_at, c.id) < ($4::timestamptz, $5::uuid))
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT $6`,
    [q.locationId ?? null, q.handoff ?? null, q.channel ?? null, cursor?.updatedAt ?? null, cursor?.id ?? null, q.limit + 1],
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(mapConversation),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.updated_at_text, last.id) : null,
  };
}

/** Una conversación (de cualquier sitio) con su traza (mensajes, llamadas al modelo, herramientas) y sus reservas. */
export async function getConversationDetail(tx: Tx, id: string): Promise<ConversationDetail> {
  const timezone = await businessTimezone(tx);
  const { rows } = await tx.query(`${CONVERSATION_SELECT} WHERE c.id = $1`, [id]);
  if (!rows[0]) throw new MerchantError("not_found", "Conversación no encontrada");
  const bookings = await tx.query(`${BOOKING_SELECT} WHERE b.conversation_id = $1 ORDER BY b.created_at`, [id]);
  const trace = await getConversationTrace(tx, id);
  return {
    conversation: mapConversation(rows[0]),
    bookings: bookings.rows.map((r) => mapBooking(r, timezone)),
    trace: {
      messages: trace.messages.map((m) => ({ ...m, createdAt: m.createdAt.toISOString() })),
      // sin el costo: es de la plataforma (consola del owner), no del negocio
      llmCalls: trace.llmCalls.map(({ costUsd: _cost, ...c }) => ({
        ...c,
        createdAt: c.createdAt.toISOString(),
        toolCalls: c.toolCalls.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })),
      })),
    },
  };
}

function mapConversation(r: any): ConversationSummary {
  const text = Array.isArray(r.last_content)
    ? r.last_content
        .filter((b: any) => b.type === "text")
        .map((b: any) => String(b.text))
        .join(" ")
        .trim()
    : "";
  return {
    id: r.id,
    channel: r.channel,
    location: { id: r.location_id, name: r.location_name },
    customer: r.cust_id ? { name: r.customer_name, phone: r.phone_e164, email: r.email } : null,
    verifiedEmail: r.verified_email,
    handoff: r.handoff,
    handoffReason: r.handoff_reason,
    lastMessage: text ? (text.length > 160 ? `${text.slice(0, 157)}...` : text) : null,
    lastCustomerMessageAt: r.last_customer_message_at?.toISOString() ?? null,
    updatedAt: r.updated_at.toISOString(),
    bookingsCount: r.bookings_count,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// timestamptz como texto de Postgres, con microsegundos: "2026-10-12 16:01:00.123456+00"
const PG_TIMESTAMPTZ = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(`${updatedAt}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  const [updatedAt, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!updatedAt || !id || !UUID.test(id) || !PG_TIMESTAMPTZ.test(updatedAt)) {
    throw new MerchantError("unprocessable", "Cursor inválido", "invalid_cursor");
  }
  return { updatedAt, id };
}
