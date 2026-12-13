import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BookingError,
  BookingService,
  createBusinessRecords,
  getReadiness,
  merchantConfig,
  MerchantError,
  withTenant,
  type ConversationContext,
  type StaffContext,
} from "../../src/index.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Alojamiento de punta a punta: un hotel creado con el rubro `hotel` (Santiago, pesos) y el
 * BookingService con el rol sin BYPASSRLS. Los otros tests comparten la base: no se afirman conteos absolutos.
 */

const SCL = "America/Santiago";
const scl = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: SCL }).toJSDate();

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let svc: BookingService;
const tenants: string[] = [];

let hotel: { tenantId: string; locationId: string };
let salon: { tenantId: string; locationId: string };
const type: Record<string, string> = {}; // nombre del tipo → service id
const rooms: Record<string, string> = {}; // nombre de la habitación → resource id

const ctx = (phone: string, conversationId?: string): ConversationContext => ({
  tenantId: hotel.tenantId,
  locationId: hotel.locationId,
  verifiedPhone: phone,
  conversationId,
  channel: "whatsapp",
});
const staff = (): StaffContext => ({ tenantId: hotel.tenantId, locationId: hotel.locationId, userId: randomUUID() });

async function newBusiness(key: string) {
  const { rows } = await admin.query("SELECT id FROM business_types WHERE key = $1", [key]);
  const r = await createBusinessRecords(admin, {
    name: `Estadías ${key}`,
    country: "CL",
    timezone: SCL,
    locale: "es",
    slug: `estadias-${key}-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: rows[0].id,
    ownerName: "Dueño",
  });
  tenants.push(r.tenantId);
  return r;
}

const check = (serviceId: string, checkIn: string, checkOut: string, guests = 2, phone = "+56911110000") =>
  svc.checkStayAvailability(ctx(phone), { serviceId, checkIn, checkOut, guests });
const hold = (serviceId: string, checkIn: string, checkOut: string, guests = 2, phone = "+56911110001", conversationId?: string) =>
  svc.holdStay(ctx(phone, conversationId), { customerName: "Cliente", serviceId, checkIn, checkOut, guests });
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 }); // rol sin BYPASSRLS
  svc = new BookingService(app, () => now);
  hotel = await newBusiness("hotel");
  salon = await newBusiness("salon");
  for (const s of await q("SELECT id, name FROM services WHERE tenant_id = $1", [hotel.tenantId])) type[s.name] = s.id;
  for (const r of await q("SELECT id, name FROM resources WHERE tenant_id = $1", [hotel.tenantId])) rooms[r.name] = r.id;
});

afterAll(async () => {
  for (const id of tenants) {
    await admin.query("DELETE FROM booking_events WHERE tenant_id = $1", [id]);
    for (const table of ["booking_resources", "bookings", "customers", "service_resources", "services", "availability_exceptions", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("DELETE FROM booking_events WHERE tenant_id = $1", [hotel.tenantId]);
  await admin.query("DELETE FROM booking_resources WHERE tenant_id = $1", [hotel.tenantId]);
  await admin.query("DELETE FROM bookings WHERE tenant_id = $1", [hotel.tenantId]);
  await admin.query("DELETE FROM availability_exceptions WHERE tenant_id = $1", [hotel.tenantId]);
  // cada prueba parte de los precios y la limpieza sembrados
  await admin.query(
    "UPDATE services SET price = CASE name WHEN 'Individual' THEN 40000 WHEN 'Doble' THEN 60000 ELSE 90000 END, buffer_after_min = 0 WHERE tenant_id = $1",
    [hotel.tenantId],
  );
  now = scl("2026-11-25", "12:00");
});

describe("rubro hotel sembrado", () => {
  it("crea habitaciones, tipos, políticas y ningún horario diario", async () => {
    const names = Object.keys(rooms).sort();
    expect(names).toEqual(["Doble 1", "Doble 2", "Doble 3", "Doble 4", "Familiar 1", "Familiar 2", "Individual 1", "Individual 2"]);
    const res = await q("SELECT name, kind, capacity_min, capacity_max FROM resources WHERE tenant_id = $1 ORDER BY sort_order", [hotel.tenantId]);
    expect(res.every((r) => r.kind === "room" && r.capacity_min === 1)).toBe(true);
    expect(Object.fromEntries(res.map((r) => [r.name, r.capacity_max]))).toMatchObject({ "Individual 1": 1, "Doble 3": 2, "Familiar 2": 4 });

    const services = await q("SELECT name, resource_kind, price, min_nights, max_nights, buffer_after_min FROM services WHERE tenant_id = $1", [hotel.tenantId]);
    const by = Object.fromEntries(services.map((s) => [s.name, s]));
    expect(services.every((s) => s.resource_kind === "room" && s.buffer_after_min === 0)).toBe(true);
    expect(by.Individual).toMatchObject({ price: 40000, min_nights: 1, max_nights: 30 });
    expect(by.Doble).toMatchObject({ price: 60000, min_nights: 1, max_nights: null });
    expect(by.Familiar).toMatchObject({ price: 90000 });

    // cada habitación solo pertenece a su tipo
    const links = await q(
      "SELECT s.name AS type, r.name FROM service_resources sr JOIN services s ON s.id = sr.service_id JOIN resources r ON r.id = sr.resource_id WHERE sr.tenant_id = $1",
      [hotel.tenantId],
    );
    expect(links).toHaveLength(8);
    for (const l of links) expect(l.name.startsWith(l.type)).toBe(true);

    const [p] = await q(
      "SELECT to_char(check_in_time, 'HH24:MI') AS i, to_char(check_out_time, 'HH24:MI') AS o, max_party_size, cancel_cutoff_min, max_advance_days, min_lead_time_min FROM booking_policies WHERE tenant_id = $1",
      [hotel.tenantId],
    );
    expect(p).toEqual({ i: "15:00", o: "11:00", max_party_size: 4, cancel_cutoff_min: 2880, max_advance_days: 365, min_lead_time_min: 120 });
    expect(await q("SELECT 1 FROM availability_rules WHERE tenant_id = $1", [hotel.tenantId])).toHaveLength(0);
  });

  it("el negocio de alojamiento se considera con horario para activar el chat", async () => {
    const readiness = await withTenant(app, hotel.tenantId, (tx) => getReadiness(tx));
    expect(readiness.checks.find((c) => c.key === "hours")!.ok).toBe(true);
    const other = await withTenant(app, salon.tenantId, (tx) => getReadiness(tx));
    expect(other.checks.find((c) => c.key === "hours")!.ok).toBe(true); // el salón sí tiene horario
  });

  it("la restricción del modelo acepta 'stay' y rechaza lo desconocido", async () => {
    const [c] = await q("SELECT conname FROM pg_constraint WHERE conrelid = 'business_types'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%booking_model%'");
    expect(c.conname).toBe("business_types_booking_model_check");
    await expect(
      admin.query(
        "INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults) VALUES ('modelo-raro', 'x', 'x', 'otro', '{}', '{}')",
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("disponibilidad y precio", () => {
  it("la más ajustada primero, con precio, total y horas calculados por el código", async () => {
    const r = await check(type.Doble, "2026-12-10", "2026-12-13");
    expect(r.reason).toBeUndefined();
    expect(r.options.map((o) => o.name)).toEqual(["Doble 1", "Doble 2", "Doble 3", "Doble 4"]);
    expect(r).toMatchObject({ nights: 3, pricePerNight: 60000, totalPrice: 180000, currency: "CLP", checkInTime: "15:00", checkOutTime: "11:00" });
    expect((await check(type.Doble, "2026-12-10", "2026-12-13", 1)).options[0].capacity).toBe(2);
  });

  it("noches mínimas y máximas del tipo, y huéspedes sobre la capacidad", async () => {
    expect((await check(type.Individual, "2026-12-01", "2027-01-01", 1)).reason).toBe("max_nights"); // 31 noches, máximo 30
    expect((await check(type.Individual, "2026-12-01", "2026-12-31", 1)).options.length).toBe(2);
    expect((await check(type.Individual, "2026-12-10", "2026-12-12", 2)).reason).toBe("party_too_large"); // capacidad 1
    expect((await check(type.Familiar, "2026-12-10", "2026-12-12", 5)).reason).toBe("party_too_large"); // máximo del negocio 4
  });

  it("entradas fuera de la ventana", async () => {
    expect((await check(type.Doble, "2026-11-24", "2026-11-26")).reason).toBe("outside_booking_window");
    expect((await check(type.Doble, "2027-12-01", "2027-12-03")).reason).toBe("outside_booking_window"); // más de 365 días
  });

  it("entradas inválidas se rechazan antes de tocar la base", async () => {
    await expect(check(type.Doble, "2026-12-13", "2026-12-10")).rejects.toBeInstanceOf(BookingError);
    await expect(check(type.Doble, "2026-02-30", "2026-03-02")).rejects.toBeInstanceOf(BookingError);
    await expect(check(type.Doble, "2026-12-01", "2027-02-10")).rejects.toBeInstanceOf(BookingError); // 71 noches
    await expect(check(type.Doble, "2026-12-10", "2026-12-12", 0)).rejects.toBeInstanceOf(BookingError);
    await expect(check(type.Doble, "2026-12-10", "2026-12-12", 21)).rejects.toBeInstanceOf(BookingError);
    await expect(check("no-es-un-uuid", "2026-12-10", "2026-12-12")).rejects.toMatchObject({ code: "service_not_found" });
  });
});

describe("apartar, confirmar y cancelar", () => {
  it("la entrada y la salida quedan en hora local, con noches y precio congelados", async () => {
    const h = await hold(type.Doble, "2026-12-10", "2026-12-13");
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    expect(h.booking).toMatchObject({
      status: "hold",
      date: "2026-12-10",
      time: "15:00",
      endDate: "2026-12-13",
      endTime: "11:00",
      nights: 3,
      unitPrice: 60000,
      totalPrice: 180000,
      currency: "CLP",
      partySize: 2,
      resourceNames: ["Doble 1"],
    });
    const [b] = await q("SELECT starts_at, ends_at, nights, unit_price FROM bookings WHERE id = $1", [h.booking.id]);
    expect(b.starts_at).toEqual(scl("2026-12-10", "15:00"));
    expect(b.ends_at).toEqual(scl("2026-12-13", "11:00"));
    expect(b).toMatchObject({ nights: 3, unit_price: 60000 });

    const c = await svc.confirmBooking(ctx("+56911110001"), h.booking.id);
    expect(c.ok && c.booking.status).toBe("confirmed");
    expect((await svc.listMyBookings(ctx("+56911110001"))).map((x) => x.id)).toContain(h.booking.id);
  });

  it("cancelar libera la habitación", async () => {
    const h = await hold(type.Individual, "2026-12-10", "2026-12-12", 1);
    if (!h.ok) throw new Error("no apartó");
    await svc.confirmBooking(ctx("+56911110001"), h.booking.id);
    const taken = (await check(type.Individual, "2026-12-10", "2026-12-12", 1)).options.map((o) => o.name);
    expect(taken).toEqual(["Individual 2"]);
    expect((await svc.cancelBooking(ctx("+56911110001"), h.booking.id)).ok).toBe(true);
    expect((await check(type.Individual, "2026-12-10", "2026-12-12", 1)).options.map((o) => o.name)).toEqual(["Individual 1", "Individual 2"]);
  });

  it("el plazo de cancelación cuenta desde la entrada", async () => {
    const h = await hold(type.Doble, "2026-12-10", "2026-12-12");
    if (!h.ok) throw new Error("no apartó");
    await svc.confirmBooking(ctx("+56911110001"), h.booking.id);
    now = scl("2026-12-08", "16:00"); // faltan menos de 48 h para la entrada
    expect(await svc.cancelBooking(ctx("+56911110001"), h.booking.id)).toMatchObject({ ok: false, reason: "too_late", cutoffMinutes: 2880 });
  });

  it("un apartado vence y libera la habitación", async () => {
    const h = await hold(type.Familiar, "2026-12-10", "2026-12-12", 3);
    expect(h.ok).toBe(true);
    now = new Date(now.getTime() + 6 * 60_000);
    expect((await check(type.Familiar, "2026-12-10", "2026-12-12", 3)).options).toHaveLength(2);
  });

  it("dos clientes a la vez por las mismas noches: nunca la misma habitación", async () => {
    const results = await Promise.all(
      ["+56922220001", "+56922220002", "+56922220003"].map((p) => hold(type.Familiar, "2026-12-20", "2026-12-23", 3, p)),
    );
    const won = results.filter((r) => r.ok);
    const lost = results.filter((r) => !r.ok);
    expect(won).toHaveLength(2); // solo hay dos familiares
    expect(new Set(won.map((r) => (r.ok ? r.booking.resourceNames[0] : ""))).size).toBe(2);
    expect(lost).toHaveLength(1);
    expect(["slot_taken", "fully_booked"]).toContain(!lost[0].ok && lost[0].reason);
  });

  it("un interbloqueo (40P01) al insertar cuenta como choque: se prueba la siguiente habitación", async () => {
    // Postgres puede abortar a una de dos inserciones que se pisan con "deadlock detected" en vez del choque
    // normal de la EXCLUDE; para quien reserva es lo mismo (la otra ganó), así que no debe llegar como error.
    let injected = 0;
    const flaky = {
      connect: async () => {
        const client = await app.connect();
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        client.query = ((text: unknown, ...rest: unknown[]) => {
          if (typeof text === "string" && text.includes("INSERT INTO booking_resources") && injected < 1) {
            injected++;
            return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
          }
          return query(text, ...rest);
        }) as typeof client.query;
        return client;
      },
    } as unknown as pg.Pool;
    const flakySvc = new BookingService(flaky, () => now);
    const r = await flakySvc.holdStay(ctx("+56944440001"), { customerName: "Cliente", serviceId: type.Familiar, checkIn: "2026-12-20", checkOut: "2026-12-22", guests: 3 });
    expect(injected).toBe(1);
    expect(r.ok).toBe(true); // la segunda familiar
    if (r.ok) expect(r.booking.resourceNames).toHaveLength(1);
    expect(await q("SELECT count(*)::int AS n FROM booking_resources WHERE tenant_id = $1 AND is_active", [hotel.tenantId])).toEqual([{ n: 1 }]);
  });

  it("las escrituras de estadías de un sitio van de a una (candado por sitio)", async () => {
    const holder = await admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`stay:${hotel.locationId}`]);
      let done = false;
      const pending = hold(type.Familiar, "2026-12-20", "2026-12-22", 3, "+56944440002").then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false); // espera el candado
      await holder.query("COMMIT");
      expect((await pending).ok).toBe(true);
    } finally {
      holder.release();
    }
  });

  it("sin lugar: ofrece otras entradas con las mismas noches", async () => {
    for (const p of ["+56933330001", "+56933330002"]) {
      const h = await hold(type.Familiar, "2026-12-10", "2026-12-13", 3, p);
      expect(h.ok).toBe(true);
    }
    const r = await hold(type.Familiar, "2026-12-11", "2026-12-14", 3, "+56933330003");
    expect(r).toMatchObject({ ok: false, reason: "fully_booked" });
    if (r.ok) return;
    expect(r.alternatives[0]).toEqual({ checkIn: "2026-12-13", checkOut: "2026-12-16", nights: 3 }); // sale el 13 a las 11:00
    expect(r.alternatives.length).toBeLessThanOrEqual(3);
    expect(r.alternatives.every((a) => a.nights === 3)).toBe(true);
  });

  it("el tope de apartados de la conversación", async () => {
    const conv = randomUUID();
    for (let i = 0; i < 4; i++) expect((await hold(type.Doble, `2026-12-${10 + i * 3}`, `2026-12-${11 + i * 3}`, 2, "+56944440001", conv)).ok).toBe(true);
    expect(await hold(type.Doble, "2026-12-25", "2026-12-26", 2, "+56944440001", conv)).toMatchObject({ ok: false, reason: "too_many_holds" });
  });
});

describe("recambio el mismo día y base de datos", () => {
  it("salida a las 11:00 y entrada a las 15:00 el mismo día comparten habitación", async () => {
    const a = await svc.staffCreateStay(staff(), { serviceId: type.Individual, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1, roomId: rooms["Individual 1"], customer: { name: "Ana", phone: "+56955550001" } });
    const b = await svc.staffCreateStay(staff(), { serviceId: type.Individual, checkIn: "2026-12-12", checkOut: "2026-12-14", guests: 1, roomId: rooms["Individual 1"], customer: { name: "Beto", phone: "+56955550002" } });
    expect(a.ok && b.ok).toBe(true);
    // pero una noche más se solapa
    const c = await svc.staffCreateStay(staff(), { serviceId: type.Individual, checkIn: "2026-12-11", checkOut: "2026-12-13", guests: 1, roomId: rooms["Individual 1"], customer: { name: "Carla", phone: "+56955550003" } });
    expect(c).toEqual({ ok: false, reason: "slot_unavailable" });
  });

  it("la restricción EXCLUDE rechaza un rango solapado aunque el código falle", async () => {
    const h = await hold(type.Doble, "2026-12-10", "2026-12-13");
    if (!h.ok) throw new Error("no apartó");
    const [first] = await q("SELECT resource_id, tenant_id FROM booking_resources WHERE booking_id = $1", [h.booking.id]);
    const [copy] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source)
       SELECT tenant_id, location_id, service_id, customer_id, starts_at + interval '1 day', ends_at + interval '1 day', 'confirmed', 'staff'
         FROM bookings WHERE id = $1 RETURNING id`,
      [h.booking.id],
    );
    await expect(
      admin.query(
        "INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period) VALUES ($1, $2, $3, tstzrange($4, $5, '[)'))",
        [copy.id, first.resource_id, first.tenant_id, scl("2026-12-11", "15:00"), scl("2026-12-14", "11:00")],
      ),
    ).rejects.toMatchObject({ code: "23P01" });
    // el recambio exacto (entra a la hora en que sale el otro) sí entra
    await admin.query("INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period) VALUES ($1, $2, $3, tstzrange($4, $5, '[)'))", [
      copy.id,
      first.resource_id,
      first.tenant_id,
      scl("2026-12-13", "11:00"),
      scl("2026-12-14", "11:00"),
    ]);
  });

  it("los datos de la estadía respetan sus restricciones", async () => {
    const [s] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [hotel.tenantId]);
    await expect(admin.query("UPDATE services SET min_nights = 0 WHERE id = $1", [s.id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE services SET min_nights = 5, max_nights = 2 WHERE id = $1", [s.id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE booking_policies SET check_out_time = NULL WHERE tenant_id = $1", [hotel.tenantId])).rejects.toMatchObject({ code: "23502" });
  });
});

describe("precio congelado", () => {
  it("un cambio de precio no toca la reserva hecha ni la movida; la nueva usa el precio vigente", async () => {
    const h = await hold(type.Doble, "2026-12-10", "2026-12-12");
    if (!h.ok) throw new Error("no apartó");
    await svc.confirmBooking(ctx("+56911110001"), h.booking.id);
    await admin.query("UPDATE services SET price = 99000 WHERE id = $1", [type.Doble]);

    const mine = await svc.listMyBookings(ctx("+56911110001"));
    expect(mine.find((b) => b.id === h.booking.id)).toMatchObject({ unitPrice: 60000, totalPrice: 120000 });

    // mover conserva el precio original y recalcula las noches
    const moved = await svc.rescheduleStay(ctx("+56911110001"), h.booking.id, { checkIn: "2026-12-14", checkOut: "2026-12-17" });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.booking).toMatchObject({ date: "2026-12-14", endDate: "2026-12-17", nights: 3, unitPrice: 60000, totalPrice: 180000, status: "confirmed" });
    expect((await q("SELECT status FROM bookings WHERE id = $1", [h.booking.id]))[0].status).toBe("cancelled");

    const fresh = await hold(type.Doble, "2026-12-20", "2026-12-21", 2, "+56966660001");
    expect(fresh.ok && fresh.booking.unitPrice).toBe(99000);
    expect((await check(type.Doble, "2026-12-20", "2026-12-22")).totalPrice).toBe(198000);
  });

  it("un tipo sin precio no inventa totales", async () => {
    await admin.query("UPDATE services SET price = NULL WHERE id = $1", [type.Individual]);
    try {
      const r = await check(type.Individual, "2026-12-10", "2026-12-12", 1);
      expect(r).toMatchObject({ pricePerNight: null, totalPrice: null });
      const h = await hold(type.Individual, "2026-12-10", "2026-12-12", 1);
      expect(h.ok && h.booking.unitPrice).toBeUndefined();
      expect(h.ok && h.booking.totalPrice).toBeUndefined();
    } finally {
      await admin.query("UPDATE services SET price = 40000 WHERE id = $1", [type.Individual]);
    }
  });

  it("mover una estadía que se solapa con sí misma funciona; sin lugar, la original queda intacta", async () => {
    const h = await hold(type.Familiar, "2026-12-10", "2026-12-13", 3);
    if (!h.ok) throw new Error("no apartó");
    await svc.confirmBooking(ctx("+56911110001"), h.booking.id);
    const shift = await svc.rescheduleStay(ctx("+56911110001"), h.booking.id, { checkIn: "2026-12-11", checkOut: "2026-12-14" });
    expect(shift.ok).toBe(true);
    // ocupar las dos familiares del 20 al 23 y tratar de mover ahí
    for (const p of ["+56977770001", "+56977770002"]) await hold(type.Familiar, "2026-12-20", "2026-12-23", 3, p);
    if (!shift.ok) return;
    const fail = await svc.rescheduleStay(ctx("+56911110001"), shift.booking.id, { checkIn: "2026-12-20", checkOut: "2026-12-23" });
    expect(fail).toMatchObject({ ok: false, reason: "fully_booked" });
    expect((await q("SELECT status FROM bookings WHERE id = $1", [shift.booking.id]))[0].status).toBe("confirmed");
    expect(await q("SELECT 1 FROM booking_resources WHERE booking_id = $1 AND is_active", [shift.booking.id])).toHaveLength(1);
  });
});

describe("equipo (consola)", () => {
  const input = (over: Record<string, unknown> = {}) => ({
    serviceId: type.Doble,
    checkIn: "2026-12-10",
    checkOut: "2026-12-12",
    guests: 2,
    customer: { name: "Ana Pérez", email: "ana@example.com" },
    ...over,
  });

  it("crea confirmada, en la habitación pedida o la más ajustada", async () => {
    const a = await svc.staffCreateStay(staff(), input());
    expect(a.ok && a.booking).toMatchObject({ status: "confirmed", resourceNames: ["Doble 1"], nights: 2, totalPrice: 120000 });
    const b = await svc.staffCreateStay(staff(), input({ roomId: rooms["Doble 3"] }));
    expect(b.ok && b.booking.resourceNames).toEqual(["Doble 3"]);
    expect(await svc.staffCreateStay(staff(), input({ roomId: rooms["Doble 3"] }))).toEqual({ ok: false, reason: "slot_unavailable" });
    // una habitación de otro tipo no vale para este servicio
    expect(await svc.staffCreateStay(staff(), input({ roomId: rooms["Familiar 1"] }))).toEqual({ ok: false, reason: "staff_not_found" });
  });

  it("valida cliente, fechas pasadas, noches y huéspedes", async () => {
    expect(await svc.staffCreateStay(staff(), input({ customer: { name: "", phone: "x" } }))).toEqual({ ok: false, reason: "invalid_customer" });
    expect(await svc.staffCreateStay(staff(), input({ checkIn: "2026-11-24", checkOut: "2026-11-26" }))).toEqual({ ok: false, reason: "in_past" });
    // hoy sí, aunque la hora de entrada ya haya pasado
    now = scl("2026-11-25", "18:00");
    expect((await svc.staffCreateStay(staff(), input({ checkIn: "2026-11-25", checkOut: "2026-11-26" }))).ok).toBe(true);
    expect(await svc.staffCreateStay(staff(), input({ serviceId: type.Individual, checkIn: "2026-12-01", checkOut: "2027-01-01", guests: 1 }))).toEqual({ ok: false, reason: "max_nights" });
    await expect(svc.staffCreateStay(staff(), input({ guests: 21 }))).rejects.toBeInstanceOf(BookingError);
    await expect(svc.staffCreateStay(staff(), input({ checkOut: "2026-12-10" }))).rejects.toBeInstanceOf(BookingError);
  });

  it("disponibilidad: fija una habitación y cuenta como libres las noches de la reserva que se mueve", async () => {
    const a = await svc.staffCreateStay(staff(), input());
    if (!a.ok) throw new Error("no creó");
    const base = { serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 };
    expect((await svc.staffStayAvailability(staff(), base)).rooms.map((r) => r.name)).toEqual(["Doble 2", "Doble 3", "Doble 4"]);
    expect((await svc.staffStayAvailability(staff(), { ...base, excludeBookingId: a.booking.id })).rooms).toHaveLength(4);
    expect((await svc.staffStayAvailability(staff(), { ...base, roomId: rooms["Doble 4"] })).rooms.map((r) => r.name)).toEqual(["Doble 4"]);
    // solo se leyó: la reserva sigue ocupando
    expect((await svc.staffStayAvailability(staff(), base)).rooms).toHaveLength(3);
    expect((await svc.staffStayAvailability(staff(), base)).totalPrice).toBe(120000);
  });

  it("mueve de fechas y de habitación, y conserva el precio original", async () => {
    const a = await svc.staffCreateStay(staff(), input());
    if (!a.ok) throw new Error("no creó");
    await admin.query("UPDATE services SET price = 70000 WHERE id = $1", [type.Doble]);
    const m = await svc.staffRescheduleStay(staff(), a.booking.id, { checkIn: "2026-12-15", checkOut: "2026-12-18", roomId: rooms["Doble 2"] });
    expect(m.ok && m.booking).toMatchObject({ date: "2026-12-15", endDate: "2026-12-18", nights: 3, unitPrice: 60000, totalPrice: 180000, resourceNames: ["Doble 2"], status: "confirmed" });
    // la reserva anterior quedó cancelada y libre
    expect((await q("SELECT status FROM bookings WHERE id = $1", [a.booking.id]))[0].status).toBe("cancelled");
    const none = await svc.staffRescheduleStay(staff(), m.ok ? m.booking.id : "", { checkIn: "2026-12-15", checkOut: "2026-12-16", roomId: rooms["Familiar 1"] });
    expect(none).toEqual({ ok: false, reason: "staff_not_found" });
    await admin.query("UPDATE services SET price = 60000 WHERE id = $1", [type.Doble]);
  });

  it("completada solo después de la salida; no vino, desde la entrada", async () => {
    const a = await svc.staffCreateStay(staff(), input({ checkIn: "2026-11-26", checkOut: "2026-11-28" }));
    if (!a.ok) throw new Error("no creó");
    const id = a.booking.id;
    expect(await svc.staffSetStatus(staff(), id, "no_show")).toEqual({ ok: false, reason: "not_allowed" }); // aún no llega
    now = scl("2026-11-26", "16:00");
    expect((await svc.staffSetStatus(staff(), id, "completed")).ok).toBe(false); // sigue hospedado
    const ns = await svc.staffSetStatus(staff(), id, "no_show");
    expect(ns.ok && ns.booking.status).toBe("no_show");
    // otra: llega, se aloja y se da por atendida al salir
    const b = await svc.staffCreateStay(staff(), input({ checkIn: "2026-11-26", checkOut: "2026-11-27", roomId: rooms["Doble 2"] }));
    if (!b.ok) throw new Error("no creó");
    expect((await svc.staffSetStatus(staff(), b.booking.id, "completed")).ok).toBe(false);
    now = scl("2026-11-27", "11:30");
    const done = await svc.staffSetStatus(staff(), b.booking.id, "completed");
    expect(done.ok && done.booking.status).toBe("completed");
  });
});

describe("aislamiento y modelos", () => {
  it("una estadía en un negocio de otro modelo se rechaza", async () => {
    const [corte] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [salon.tenantId]);
    const salonCtx: ConversationContext = { tenantId: salon.tenantId, locationId: salon.locationId, verifiedPhone: "+56988880001", channel: "whatsapp" };
    await expect(svc.checkStayAvailability(salonCtx, { serviceId: corte.id, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(svc.holdStay(salonCtx, { customerName: "Cliente", serviceId: corte.id, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      svc.staffCreateStay({ tenantId: salon.tenantId, locationId: salon.locationId, userId: randomUUID() }, { serviceId: corte.id, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1, customer: { name: "X", phone: "+56988880002" } }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    // y a la inversa: el motor de horas no reserva habitaciones
    await expect(svc.holdSlot(ctx("+56911110001"), { customerName: "Cliente", serviceId: type.Doble, date: "2026-12-10", time: "15:00", partySize: 2 })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("los ids de otro negocio no existen (RLS)", async () => {
    const salonCtx: ConversationContext = { tenantId: salon.tenantId, locationId: salon.locationId, verifiedPhone: "+56988880001", channel: "whatsapp" };
    await expect(svc.checkStayAvailability(salonCtx, { serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1 })).rejects.toMatchObject({ code: "service_not_found" });
    const a = await svc.staffCreateStay(staff(), { serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, customer: { name: "Ana", phone: "+56955550009" } });
    if (!a.ok) throw new Error("no creó");
    // una reserva del hotel no se mueve ni se ve desde el salón
    const other: StaffContext = { tenantId: salon.tenantId, locationId: salon.locationId, userId: randomUUID() };
    expect(await svc.staffRescheduleStay(other, a.booking.id, { checkIn: "2026-12-15", checkOut: "2026-12-16" })).toEqual({ ok: false, reason: "not_found" });
    expect(await svc.rescheduleStay(salonCtx, a.booking.id, { checkIn: "2026-12-15", checkOut: "2026-12-16" })).toMatchObject({ ok: false, reason: "not_found" });
  });
});

describe("servicios y políticas del negocio de alojamiento", () => {
  it("la limpieza no puede ser más larga que el hueco entre salida y entrada", async () => {
    const run = <T>(fn: (tx: Parameters<typeof merchantConfig.updateService>[0]) => Promise<T>) => withTenant(app, hotel.tenantId, fn);
    const patch = (bufferAfterMin: number) => run((tx) => merchantConfig.updateService(tx, type.Doble, { bufferAfterMin }));
    await expect(patch(241)).rejects.toMatchObject({ reason: "buffer_too_long" });
    await expect(patch(241)).rejects.toBeInstanceOf(MerchantError);
    const ok = await patch(240);
    expect(ok).toMatchObject({ bufferAfterMin: 240, durationMin: 1440, minNights: 1, maxNights: null });
    // con 240 el recambio del mismo día sigue cabiendo
    const a = await svc.staffCreateStay(staff(), { serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, roomId: rooms["Doble 1"], customer: { name: "A", phone: "+56955550010" } });
    const b = await svc.staffCreateStay(staff(), { serviceId: type.Doble, checkIn: "2026-12-12", checkOut: "2026-12-13", guests: 2, roomId: rooms["Doble 1"], customer: { name: "B", phone: "+56955550011" } });
    expect(a.ok && b.ok).toBe(true);
    // acortar el hueco por debajo de la limpieza se rechaza
    await expect(run((tx) => merchantConfig.setPolicies(tx, { ...base, checkInTime: "14:00" }))).rejects.toMatchObject({ reason: "buffer_too_long" });
    await patch(0);
  });

  it("las horas se cambian sin mover reservas hechas; salida antes que entrada", async () => {
    const a = await svc.staffCreateStay(staff(), { serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, customer: { name: "A", phone: "+56955550012" } });
    if (!a.ok) throw new Error("no creó");
    await withTenant(app, hotel.tenantId, (tx) => merchantConfig.setPolicies(tx, { ...base, checkInTime: "16:00", checkOutTime: "10:00" }));
    try {
      expect((await q("SELECT starts_at FROM bookings WHERE id = $1", [a.booking.id]))[0].starts_at).toEqual(scl("2026-12-10", "15:00"));
      const b = await svc.staffCreateStay(staff(), { serviceId: type.Doble, checkIn: "2026-12-14", checkOut: "2026-12-15", guests: 2, customer: { name: "B", phone: "+56955550013" } });
      expect(b.ok && [b.booking.time, b.booking.endTime]).toEqual(["16:00", "10:00"]);
      await expect(withTenant(app, hotel.tenantId, (tx) => merchantConfig.setPolicies(tx, { ...base, checkInTime: "10:00", checkOutTime: "16:00" }))).rejects.toBeInstanceOf(MerchantError);
    } finally {
      await withTenant(app, hotel.tenantId, (tx) => merchantConfig.setPolicies(tx, { ...base, checkInTime: "15:00", checkOutTime: "11:00" }));
    }
  });

  it("un negocio sin rubro reconocido falla en vez de adivinar", async () => {
    // el modelo 'stay' ya mapea a 'room'; los de profesionales y mesas siguen igual
    const kinds = await Promise.all([hotel, salon].map((t) => withTenant(app, t.tenantId, (tx) => merchantConfig.businessResourceKind(tx))));
    expect(kinds).toEqual(["room", "staff"]);
    await expect(withTenant(app, hotel.tenantId, (tx) => merchantConfig.assertBookingModel(tx, "table"))).rejects.toMatchObject({ reason: "wrong_booking_model" });
    await withTenant(app, hotel.tenantId, (tx) => merchantConfig.assertBookingModel(tx, "stay"));
  });
});

const base = { slotIntervalMin: 15 as const, minLeadTimeMin: 120, maxAdvanceDays: 365, cancelCutoffMin: 2880, autoConfirm: true, maxPartySize: 4, pacingMaxCovers: null };

describe("reservar una estadía en otro sitio de la empresa desde la conversación de este", () => {
  const NORTE = `hotel-norte-${randomUUID().slice(0, 8)}`;
  let norte: { locationId: string; doble: string };

  beforeAll(async () => {
    // segundo sitio del hotel: una copia de un tipo "Doble" con una habitación, política propia y chat encendido
    await admin.query("UPDATE locations SET chat_enabled = true WHERE id = $1", [hotel.locationId]);
    const [loc] = await q(
      `INSERT INTO locations (tenant_id, name, public_name, address, timezone, web_chat_slug, chat_enabled)
       VALUES ($1, 'Norte', 'Hotel Norte', 'Av. Norte 100', $2, $3, true) RETURNING id`,
      [hotel.tenantId, SCL, NORTE],
    );
    await admin.query(
      `INSERT INTO booking_policies SELECT (jsonb_populate_record(null::booking_policies,
         to_jsonb(p) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid))).*
         FROM booking_policies p WHERE p.location_id = $1 AND p.service_id IS NULL`,
      [hotel.locationId, loc.id],
    );
    const [svcRow] = await q(
      `INSERT INTO services SELECT (jsonb_populate_record(null::services,
         to_jsonb(s) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid))).*
         FROM services s WHERE s.id = $1 RETURNING id`,
      [type.Doble, loc.id],
    );
    const [room] = await q(
      `INSERT INTO resources SELECT (jsonb_populate_record(null::resources,
         to_jsonb(r) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid, 'name', 'Norte 1'))).*
         FROM resources r WHERE r.id = $1 RETURNING id`,
      [rooms["Doble 1"], loc.id],
    );
    await admin.query("INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)", [svcRow.id, room.id, hotel.tenantId]);
    await admin.query("UPDATE services SET price = 70000 WHERE id = $1", [svcRow.id]);
    norte = { locationId: loc.id, doble: svcRow.id };
  });

  beforeEach(async () => {
    await admin.query("UPDATE services SET price = 70000, buffer_after_min = 0 WHERE id = $1", [norte.doble]);
  });

  const inNorte = (phone: string, conv: string) => ({ site: NORTE, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, phone, conv });

  it("catálogo, disponibilidad y apartado del otro sitio; la reserva queda en B con la conversación de A", async () => {
    const conv = randomUUID();
    const c = ctx("+56955550001", conv);
    expect((await svc.listStayCatalog(c, NORTE)).map((i) => i.service.id)).toEqual([norte.doble]);
    expect((await svc.listStayCatalog(c)).map((i) => i.service.id)).not.toContain(norte.doble);

    const av = await svc.checkStayAvailability(c, { site: NORTE, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 });
    expect(av).toMatchObject({ site: { id: norte.locationId, publicName: "Hotel Norte", address: "Av. Norte 100", slug: NORTE, timezone: SCL }, nights: 2, pricePerNight: 70000, totalPrice: 140000 });
    expect(av.options.map((o) => o.name)).toEqual(["Norte 1"]);
    // el tipo de un sitio no se pide con el sitio equivocado
    await expect(svc.checkStayAvailability(c, { serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 })).rejects.toMatchObject({ code: "service_not_found" });

    const held = await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 });
    expect(held).toMatchObject({ ok: true, site: { slug: NORTE }, booking: { nights: 2, unitPrice: 70000, totalPrice: 140000, site: { name: "Hotel Norte", slug: NORTE } } });
    if (!held.ok) return;
    expect(await q("SELECT location_id, conversation_id FROM bookings WHERE id = $1", [held.booking.id])).toEqual([
      { location_id: norte.locationId, conversation_id: conv },
    ]);
    expect(await svc.confirmBooking(c, held.booking.id)).toMatchObject({ ok: true, booking: { site: { slug: NORTE } } });
  });

  it("mover la estadía de B desde la conversación de A la deja en B; cancelar también funciona", async () => {
    const conv = randomUUID();
    const c = ctx("+56955550002", conv);
    const held = await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 });
    if (!held.ok) throw new Error("no apartó");
    await svc.confirmBooking(c, held.booking.id);
    const moved = await svc.rescheduleStay(c, held.booking.id, { checkIn: "2026-12-14", checkOut: "2026-12-17" });
    expect(moved).toMatchObject({ ok: true, booking: { nights: 3, unitPrice: 70000, site: { slug: NORTE } } });
    if (!moved.ok) return;
    expect(await q("SELECT location_id, status FROM bookings WHERE id = $1", [moved.booking.id])).toEqual([
      { location_id: norte.locationId, status: "confirmed" },
    ]);
    expect(await q("SELECT status FROM bookings WHERE id = $1", [held.booking.id])).toEqual([{ status: "cancelled" }]);
    expect(await svc.cancelBooking(c, moved.booking.id)).toMatchObject({ ok: true, booking: { status: "cancelled" } });
  });

  it("mis reservas junta las estadías de los dos sitios", async () => {
    const c = ctx("+56955550003", randomUUID());
    expect((await svc.holdStay(c, { customerName: "Cliente", serviceId: type.Doble, checkIn: "2026-12-20", checkOut: "2026-12-21", guests: 2 })).ok).toBe(true);
    expect((await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: "2026-12-22", checkOut: "2026-12-23", guests: 2 })).ok).toBe(true);
    const mine = await svc.listMyBookings(c);
    expect(mine.map((m) => m.site.slug)).toEqual([expect.any(String), NORTE]);
    expect(mine[0].site.slug).not.toBe(NORTE);
  });

  it("otro cliente no puede confirmar, cancelar ni mover la estadía de B", async () => {
    const c = ctx("+56955550004", randomUUID());
    const held = await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 });
    if (!held.ok) throw new Error("no apartó");
    await svc.confirmBooking(c, held.booking.id);
    const other = ctx("+56955559999", randomUUID());
    expect(await svc.confirmBooking(other, held.booking.id)).toEqual({ ok: false, reason: "not_found" });
    expect(await svc.cancelBooking(other, held.booking.id)).toEqual({ ok: false, reason: "not_found" });
    expect(await svc.rescheduleStay(other, held.booking.id, { checkIn: "2026-12-14", checkOut: "2026-12-16" })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await q("SELECT status FROM bookings WHERE id = $1", [held.booking.id])).toEqual([{ status: "confirmed" }]);
  });

  it("el tope de apartados de la conversación cuenta los dos sitios", async () => {
    const conv = randomUUID();
    const c = ctx("+56955550005", conv);
    for (let i = 0; i < 2; i++) {
      expect((await svc.holdStay(c, { customerName: "Cliente", serviceId: type.Doble, checkIn: `2026-12-${10 + i * 3}`, checkOut: `2026-12-${11 + i * 3}`, guests: 2 })).ok).toBe(true);
      expect((await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: `2026-12-${10 + i * 3}`, checkOut: `2026-12-${11 + i * 3}`, guests: 2 })).ok).toBe(true);
    }
    expect(await svc.holdStay(c, { customerName: "Cliente", site: NORTE, serviceId: norte.doble, checkIn: "2026-12-25", checkOut: "2026-12-26", guests: 2 })).toMatchObject({ ok: false, reason: "too_many_holds" });
    expect(await svc.holdStay(c, { customerName: "Cliente", serviceId: type.Doble, checkIn: "2026-12-25", checkOut: "2026-12-26", guests: 2 })).toMatchObject({ ok: false, reason: "too_many_holds" });
  });

  it("clave de otra empresa o de un sitio con el chat apagado: site_not_found igual", async () => {
    const c = ctx("+56955550006", randomUUID());
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [norte.locationId]);
    const [other] = await q("SELECT web_chat_slug FROM locations WHERE tenant_id = $1", [salon.tenantId]);
    const msgs = new Set<string>();
    try {
      for (const site of [NORTE, other.web_chat_slug, "no-existe"]) {
        const err = await svc
          .holdStay(c, { customerName: "Cliente", site, serviceId: norte.doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 })
          .then(() => null, (e) => e);
        expect(err).toBeInstanceOf(BookingError);
        expect(err.code).toBe("site_not_found");
        msgs.add(err.message);
      }
    } finally {
      await admin.query("UPDATE locations SET chat_enabled = true WHERE id = $1", [norte.locationId]);
    }
    expect(msgs.size).toBe(1);
  });
});
