import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookingService, createBusinessRecords, withTenant, type ConversationContext } from "../../src/index.js";
import { createWebConversation } from "../../src/agent/conversations.js";
import { handleBookingTool } from "../../src/agent/tools.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Las herramientas del agente para alojamiento, contra un hotel real (rubro `hotel`) y el rol sin BYPASSRLS.
 * Los otros tests comparten la base: no se afirman conteos absolutos.
 */

const SCL = "America/Santiago";
const scl = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: SCL }).toJSDate();

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let svc: BookingService;
const tenants: string[] = [];
let hotel: { tenantId: string; locationId: string };
let other: { tenantId: string; locationId: string };
const type: Record<string, string> = {};

const wa = (phone = "+56922220001"): ConversationContext => ({
  tenantId: hotel.tenantId,
  locationId: hotel.locationId,
  verifiedPhone: phone,
  channel: "whatsapp",
});
const tool = (ctx: ConversationContext, name: string, input: Record<string, unknown> = {}) =>
  handleBookingTool(svc, ctx, name, input) as Promise<any>;
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

async function newBusiness(key: string) {
  const { rows } = await admin.query("SELECT id FROM business_types WHERE key = $1", [key]);
  const r = await createBusinessRecords(admin, {
    name: `Agente ${key}`,
    country: "CL",
    timezone: SCL,
    locale: "es",
    slug: `agente-${key}-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: rows[0].id,
    ownerName: "Dueño",
  });
  tenants.push(r.tenantId);
  return r;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  svc = new BookingService(app, () => now);
  hotel = await newBusiness("hotel");
  other = await newBusiness("hotel");
  for (const s of await q("SELECT id, name FROM services WHERE tenant_id = $1", [hotel.tenantId])) type[s.name] = s.id;
});

afterAll(async () => {
  for (const id of tenants) {
    await admin.query("DELETE FROM booking_events WHERE tenant_id = $1", [id]);
    for (const table of ["booking_resources", "bookings", "conversation_messages", "conversations", "customers", "service_resources", "services", "availability_exceptions", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  for (const t of [hotel.tenantId, other.tenantId]) {
    await admin.query("DELETE FROM booking_events WHERE tenant_id = $1", [t]);
    await admin.query("DELETE FROM booking_resources WHERE tenant_id = $1", [t]);
    await admin.query("DELETE FROM bookings WHERE tenant_id = $1", [t]);
  }
  await admin.query(
    "UPDATE services SET price = CASE name WHEN 'Individual' THEN 40000 WHEN 'Doble' THEN 60000 ELSE 90000 END, buffer_after_min = 0 WHERE tenant_id = $1",
    [hotel.tenantId],
  );
  now = scl("2026-11-25", "12:00");
});

describe("list_services en un hotel", () => {
  it("muestra por tipo la capacidad máxima, el precio por noche formateado, las noches y las horas", async () => {
    const r = await tool(wa(), "list_services");
    const by = Object.fromEntries(r.services.map((s: any) => [s.name, s]));
    expect(Object.keys(by).sort()).toEqual(["Doble", "Familiar", "Individual"]);
    expect(by.Doble).toMatchObject({
      service_id: type.Doble,
      max_guests: 2,
      price_per_night: "$60.000",
      min_nights: 1,
      currency: "CLP",
      check_in_time: "15:00",
      check_out_time: "11:00",
    });
    expect(by.Familiar.max_guests).toBe(4);
    expect(by.Individual).toMatchObject({ max_guests: 1, max_nights: 30 });
    expect(by.Doble).not.toHaveProperty("duration_min");
  });

  it("sin precio dice 'sin precio'", async () => {
    await admin.query("UPDATE services SET price = NULL WHERE id = $1", [type.Doble]);
    const r = await tool(wa(), "list_services");
    expect(r.services.find((s: any) => s.name === "Doble").price_per_night).toBe("sin precio");
  });

  it("solo ve los tipos de su negocio", async () => {
    const r = await tool({ ...wa(), tenantId: other.tenantId, locationId: other.locationId }, "list_services");
    expect(r.services.map((s: any) => s.service_id)).not.toContain(type.Doble);
  });
});

describe("recorrido completo de una estadía", () => {
  it("consultar, apartar, confirmar, listar, mover y cancelar, con los totales del código", async () => {
    const ctx = wa();
    const check = await tool(ctx, "check_stay_availability", { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-13", guests: 2 });
    expect(check).toMatchObject({
      available: true,
      nights: 3,
      guests: 2,
      price_per_night: "$60.000",
      total: "$180.000",
      currency: "CLP",
      check_in_time: "15:00",
      check_out_time: "11:00",
    });

    const held = await tool(ctx, "hold_stay", { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-13", guests: 2, customer_name: "Ana Pérez" });
    expect(held).toMatchObject({
      held: true,
      summary: {
        service: "Doble",
        check_in: "2026-12-10",
        check_out: "2026-12-13",
        check_in_time: "15:00",
        check_out_time: "11:00",
        nights: 3,
        guests: 2,
        price_per_night: "$60.000",
        total: "$180.000",
      },
    });
    expect(held.expires_at).toBeTruthy();
    const id = held.booking_id;

    const confirmed = await tool(ctx, "confirm_booking", { booking_id: id });
    expect(confirmed).toMatchObject({ confirmed: true, summary: { nights: 3, total: "$180.000" } });

    const mine = await tool(ctx, "list_my_bookings");
    expect(mine.bookings).toHaveLength(1);
    expect(mine.bookings[0]).toMatchObject({ booking_id: id, status: "confirmed", check_in: "2026-12-10", check_out: "2026-12-13", total: "$180.000" });

    const moved = await tool(ctx, "reschedule_stay", { booking_id: id, check_in: "2026-12-11", check_out: "2026-12-12" });
    expect(moved).toMatchObject({ rescheduled: true, summary: { check_in: "2026-12-11", check_out: "2026-12-12", nights: 1, total: "$60.000" } });

    const cancelled = await tool(ctx, "cancel_booking", { booking_id: moved.booking_id });
    expect(cancelled).toMatchObject({ cancelled: true, summary: { check_in: "2026-12-11" } });
    expect((await tool(ctx, "list_my_bookings")).bookings).toEqual([]);
  });

  it("el total es el precio por noche x noches, y un cambio de precio posterior no toca lo reservado", async () => {
    const ctx = wa("+56922220002");
    const held = await tool(ctx, "hold_stay", { service_id: type.Doble, check_in: "2026-12-20", check_out: "2026-12-24", guests: 2, customer_name: "Luis" });
    await tool(ctx, "confirm_booking", { booking_id: held.booking_id });
    await admin.query("UPDATE services SET price = 99000 WHERE id = $1", [type.Doble]);
    const [b] = (await tool(ctx, "list_my_bookings")).bookings;
    expect(b).toMatchObject({ price_per_night: "$60.000", total: "$240.000", nights: 4 });
    const [row] = await q("SELECT unit_price * nights AS total FROM bookings WHERE id = $1", [held.booking_id]);
    expect(row.total).toBe(240000);
    // una consulta nueva ya usa el precio nuevo
    expect(await tool(ctx, "check_stay_availability", { service_id: type.Doble, check_in: "2026-12-20", check_out: "2026-12-21", guests: 2 })).toMatchObject({ total: "$99.000" });
  });

  it("precio, total o noches que mande el modelo se ignoran", async () => {
    const ctx = wa("+56922220003");
    const input = { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2, customer_name: "Eva", price: 1, price_per_night: 1, total: 1, nights: 9, unit_price: 1 };
    const check = await tool(ctx, "check_stay_availability", input);
    expect(check).toMatchObject({ nights: 2, total: "$120.000" });
    const held = await tool(ctx, "hold_stay", input);
    expect(held.summary).toMatchObject({ nights: 2, price_per_night: "$60.000", total: "$120.000" });
    const [row] = await q("SELECT nights, unit_price FROM bookings WHERE id = $1", [held.booking_id]);
    expect(row).toEqual({ nights: 2, unit_price: 60000 });
  });

  it("sin disponibilidad devuelve el motivo y alternativas con las mismas noches", async () => {
    const ctx = wa("+56922220004");
    // las 4 dobles ocupadas esas noches
    for (let i = 0; i < 4; i++) {
      const h = await tool(wa(`+5692222010${i}`), "hold_stay", { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2, customer_name: `C${i}` });
      expect(h.held).toBe(true);
    }
    const r = await tool(ctx, "check_stay_availability", { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2 });
    expect(r).toMatchObject({ available: false, reason: "fully_booked" });
    expect(r.alternatives.length).toBeGreaterThan(0);
    for (const a of r.alternatives) expect(a).toMatchObject({ nights: 2, total: "$120.000" });
    const h = await tool(ctx, "hold_stay", { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2, customer_name: "Tarde" });
    expect(h).toMatchObject({ held: false, reason: "fully_booked" });
    expect(h.alternatives[0]).toHaveProperty("check_in");
  });

  it("motivos de reglas: demasiados huéspedes y fuera de la ventana", async () => {
    const ctx = wa("+56922220005");
    expect(await tool(ctx, "check_stay_availability", { service_id: type.Individual, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2 })).toMatchObject({
      available: false,
      reason: "party_too_large",
    });
    expect(await tool(ctx, "check_stay_availability", { service_id: type.Doble, check_in: "2026-11-24", check_out: "2026-11-26", guests: 2 })).toMatchObject({
      available: false,
      reason: "outside_booking_window",
    });
    expect(await tool(ctx, "check_stay_availability", { service_id: type.Individual, check_in: "2026-12-01", check_out: "2027-01-15", guests: 1 })).toMatchObject({
      available: false,
      reason: "max_nights",
    });
  });
});

describe("entradas inválidas son errores corregibles", () => {
  const ctx = () => wa("+56922220006");
  const base = { service_id: "", check_in: "2026-12-10", check_out: "2026-12-12", guests: 2 };

  it("fechas mal escritas, salida antes de la entrada y noches de más", async () => {
    const sid = type.Doble;
    for (const bad of [
      { check_in: "10/12/2026" },
      { check_in: "2026-02-30" },
      { check_out: "2026-12-09" },
      { check_out: "2026-12-10" },
      { check_out: "2027-03-01" },
      { check_in: undefined },
      { check_out: 5 },
    ]) {
      for (const name of ["check_stay_availability", "hold_stay"]) {
        const r = await tool(ctx(), name, { ...base, service_id: sid, ...bad });
        expect(r.error, `${name} ${JSON.stringify(bad)}`).toBe("invalid_input");
        expect(typeof r.message).toBe("string");
      }
    }
  });

  it("huéspedes que no son enteros positivos", async () => {
    for (const guests of [0, -1, 1.5, "dos", null, undefined, 21]) {
      const r = await tool(ctx(), "check_stay_availability", { ...base, service_id: type.Doble, guests });
      expect(r.error, String(guests)).toBe("invalid_input");
    }
  });

  it("servicio inexistente, de otro negocio o que no es habitación", async () => {
    expect((await tool(ctx(), "check_stay_availability", { ...base, service_id: "no-es-uuid" })).error).toBe("service_not_found");
    const [foreign] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [other.tenantId]);
    expect((await tool(ctx(), "hold_stay", { ...base, service_id: foreign.id, customer_name: "Ana" })).error).toBe("service_not_found");
  });

  it("reschedule_stay con una reserva ajena o inexistente no falla", async () => {
    const held = await tool(wa("+56922220007"), "hold_stay", { ...base, service_id: type.Doble, customer_name: "Otra" });
    expect(await tool(ctx(), "reschedule_stay", { booking_id: held.booking_id, check_in: "2026-12-14", check_out: "2026-12-15" })).toMatchObject({ rescheduled: false, reason: "not_found" });
    expect(await tool(ctx(), "reschedule_stay", { booking_id: "xx", check_in: "2026-12-14", check_out: "2026-12-15" })).toMatchObject({ rescheduled: false, reason: "not_found" });
    expect(await tool(ctx(), "reschedule_stay", { booking_id: held.booking_id, check_in: "mañana", check_out: "2026-12-15" })).toHaveProperty("error", "invalid_input");
  });

  it("las herramientas de horas no sirven en una habitación", async () => {
    expect(await tool(ctx(), "check_availability", { service_id: type.Doble, date: "2026-12-10", party_size: 2 })).toHaveProperty("error", "invalid_input");
  });
});

describe("chat web: contacto y tope de apartados", () => {
  async function webCtx(): Promise<ConversationContext> {
    const conv = await withTenant(app, hotel.tenantId, (tx) => createWebConversation(tx, { tenantId: hotel.tenantId, locationId: hotel.locationId, locale: "es" }));
    return { tenantId: hotel.tenantId, locationId: hotel.locationId, conversationId: conv.id, channel: "web", customerId: null };
  }

  it("pide el contacto antes de apartar y después aparta", async () => {
    const ctx = await webCtx();
    const input = { service_id: type.Doble, check_in: "2026-12-10", check_out: "2026-12-12", guests: 2 };
    const first = await tool(ctx, "hold_stay", input);
    expect(first).toMatchObject({ held: false, reason: "customer_contact_required" });
    expect(first.missing).toEqual(expect.arrayContaining(["name", "phone", "email"]));

    expect(await tool(ctx, "save_customer_contact", { name: "Ana Pérez", phone: "+56911112222", email: "ana@example.com" })).toMatchObject({ saved: true });
    expect(await tool(ctx, "hold_stay", input)).toMatchObject({ held: true, summary: { total: "$120.000" } });
  });

  it("hay un tope de apartados vivos por conversación", async () => {
    const ctx = await webCtx();
    await tool(ctx, "save_customer_contact", { name: "Ana", phone: "+56911113333", email: "ana2@example.com" });
    let last: any;
    for (let i = 0; i < 6; i++) {
      last = await tool(ctx, "hold_stay", { service_id: type.Individual, check_in: `2026-12-${String(10 + i * 2).padStart(2, "0")}`, check_out: `2026-12-${String(11 + i * 2).padStart(2, "0")}`, guests: 1 });
      if (!last.held) break;
    }
    expect(last).toMatchObject({ held: false, reason: "too_many_holds" });
  });
});
