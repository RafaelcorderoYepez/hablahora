import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookingError, BookingService, type ConversationContext, type StaffContext } from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

// Salón Demo (tenant B) con un segundo sitio, Coral Gables, donde también atiende Ana.
const NY = "America/New_York";
const TUE = "2026-10-13";
const locB2 = "b0000000-0000-4000-8000-000000000003";
const corteB2 = "b0000000-0000-4000-8000-000000000022";
// Reserva entre sitios: un sitio de Salón Demo con el chat apagado y un segundo sitio de la Trattoria
const locB3 = "b0000000-0000-4000-8000-000000000004";
const locA2 = "a0000000-0000-4000-8000-000000000003";
const mesaN = "a0000000-0000-4000-8000-000000000031";
const cenaN = "a0000000-0000-4000-8000-000000000032";
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let svc: BookingService;

const ctx = (locationId: string, phone = "+13055550001"): ConversationContext => ({
  tenantId: IDS.tenantB,
  locationId,
  verifiedPhone: phone,
  channel: "whatsapp",
});
const staff = (locationId: string): StaffContext => ({ tenantId: IDS.tenantB, locationId, userId: "u1" });
const times = async (locationId: string, serviceId: string) =>
  (await svc.checkAvailability(ctx(locationId), { serviceId, date: TUE, partySize: 1, maxResults: 200 })).slots.map(
    (s) => s.time,
  );

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 }); // rol sin BYPASSRLS
  await seed(admin);
  const q = (sql: string, params: unknown[]) => admin.query(sql, params);
  await q(`INSERT INTO locations (id, tenant_id, name, timezone, web_chat_slug, chat_enabled)
           VALUES ($1, $2, 'Coral Gables', 'America/New_York', 'salon-demo-coral', true)`, [locB2, IDS.tenantB]);
  // el segundo sitio abre más tarde: de 12:00 a 17:00
  await q(`INSERT INTO availability_rules (tenant_id, location_id, weekday, start_time, end_time)
           SELECT $1, $2, d, '12:00', '17:00' FROM generate_series(0, 6) d`, [IDS.tenantB, locB2]);
  await q(`INSERT INTO booking_policies (tenant_id, location_id, auto_confirm) VALUES ($1, $2, true)`, [IDS.tenantB, locB2]);
  await q(`INSERT INTO services (id, tenant_id, location_id, name, resource_kind, duration_min)
           VALUES ($1, $2, $3, 'Corte de pelo', 'staff', 45)`, [corteB2, IDS.tenantB, locB2]);
  await q(`INSERT INTO resource_locations (resource_id, location_id, tenant_id) VALUES ($1, $2, $3)`,
    [IDS.ana, locB2, IDS.tenantB]);
  await q(`INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)`,
    [corteB2, IDS.ana, IDS.tenantB]);
  // sitio con el chat apagado (no se puede reservar desde otro sitio)
  await q(`INSERT INTO locations (id, tenant_id, name, timezone, web_chat_slug, chat_enabled)
           VALUES ($1, $2, 'Cerrado', 'America/New_York', 'salon-demo-off', false)`, [locB3, IDS.tenantB]);
  // Trattoria: segundo sitio con su propia mesa
  await q(`INSERT INTO locations (id, tenant_id, name, public_name, address, timezone, web_chat_slug, chat_enabled)
           VALUES ($1, $2, 'Norte', 'Trattoria Norte', 'Calle Norte 1', 'America/New_York', 'trattoria-norte', true)`, [locA2, IDS.tenantA]);
  await q(`INSERT INTO resources (id, tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
           VALUES ($1, $2, $3, 'table', 'Mesa N1', 1, 4, 1)`, [mesaN, IDS.tenantA, locA2]);
  await q(`INSERT INTO services (id, tenant_id, location_id, name, resource_kind, duration_min, buffer_after_min)
           VALUES ($1, $2, $3, 'Mesa cena', 'table', 90, 15)`, [cenaN, IDS.tenantA, locA2]);
  await q(`INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)`, [cenaN, mesaN, IDS.tenantA]);
  await q(`INSERT INTO availability_rules (tenant_id, location_id, weekday, start_time, end_time)
           SELECT $1, $2, d, '18:00', '23:00' FROM generate_series(0, 6) d`, [IDS.tenantA, locA2]);
  await q(`INSERT INTO booking_policies (tenant_id, location_id, slot_interval_min, min_lead_time_min,
             max_advance_days, cancel_cutoff_min, hold_ttl_sec, auto_confirm)
           VALUES ($1, $2, 15, 60, 60, 120, 300, true)`, [IDS.tenantA, locA2]);
  svc = new BookingService(app, () => now);
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("DELETE FROM availability_rules WHERE resource_id IS NOT NULL");
  now = ny("2026-10-12", "12:00");
});

describe("un profesional en dos sitios", () => {
  it("cada sitio ofrece solo dentro de su horario", async () => {
    const centro = await times(IDS.locB, IDS.corte);
    const coral = await times(locB2, corteB2);
    expect(centro[0]).toBe("09:00");
    expect(coral[0]).toBe("12:00");
    expect(coral.at(-1)).toBe("16:15");
  });

  it("una reserva en un sitio ocupa esa hora en el otro", async () => {
    const held = await svc.holdSlot(ctx(IDS.locB, "+1001"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    expect(held.ok).toBe(true);

    expect(await times(locB2, corteB2)).not.toContain("14:00");
    const other = await svc.holdSlot(ctx(locB2, "+1002"), { customerName: "Cliente", serviceId: corteB2, date: TUE, time: "14:00", partySize: 1 });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.reason).toBe("slot_unavailable");
  });

  it("el equipo tampoco puede encimarla, ni marcándola fuera de horario", async () => {
    await svc.holdSlot(ctx(IDS.locB, "+1001"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    const input = { serviceId: corteB2, date: TUE, time: "14:00", staffId: IDS.ana, customer: { name: "Luz", phone: "+13055559999" } };
    const inHours = await svc.staffCreateBooking(staff(locB2), input);
    expect(inHours).toEqual({ ok: false, reason: "slot_unavailable" });
    const forced = await svc.staffCreateBooking(staff(locB2), { ...input, outsideHours: true });
    expect(forced).toEqual({ ok: false, reason: "slot_taken" });
  });

  it("un apartado vencido en otro sitio no bloquea", async () => {
    await svc.holdSlot(ctx(IDS.locB, "+1001"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    now = new Date(now.getTime() + 10 * 60_000); // el hold dura 5 min
    const held = await svc.holdSlot(ctx(locB2, "+1002"), { customerName: "Cliente", serviceId: corteB2, date: TUE, time: "14:00", partySize: 1 });
    expect(held.ok).toBe(true);
  });

  it("su horario personal (sin sitio) vale en los dos", async () => {
    await admin.query(
      `INSERT INTO availability_rules (tenant_id, location_id, resource_id, weekday, start_time, end_time)
       VALUES ($1, NULL, $2, 2, '13:00', '15:00')`,
      [IDS.tenantB, IDS.ana],
    );
    expect(await times(IDS.locB, IDS.corte)).toEqual(["13:00", "13:15", "13:30", "13:45", "14:00", "14:15"]);
    expect(await times(locB2, corteB2)).toEqual(["13:00", "13:15", "13:30", "13:45", "14:00", "14:15"]);
  });

  it("el equipo mueve una reserva de otro sitio dentro de su propio sitio", async () => {
    const made = await svc.staffCreateBooking(staff(IDS.locB), {
      serviceId: IDS.corte,
      date: TUE,
      time: "10:00",
      staffId: IDS.ana,
      customer: { name: "Luz", phone: "+13055559999" },
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    // la consola tiene elegido el otro sitio
    const moved = await svc.staffReschedule(staff(locB2), made.booking.id, { date: TUE, time: "11:00" });
    expect(moved.ok).toBe(true);
    const { rows } = await admin.query("SELECT location_id FROM bookings WHERE status = 'confirmed'");
    expect(rows).toEqual([{ location_id: IDS.locB }]);
  });

  it("un profesional nuevo queda vinculado a su sitio de origen", async () => {
    const created = await admin.query(
      `INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', 'Beto') RETURNING id`,
      [IDS.tenantB, locB2],
    );
    const { rows } = await admin.query("SELECT location_id FROM resource_locations WHERE resource_id = $1", [
      created.rows[0].id,
    ]);
    expect(rows).toEqual([{ location_id: locB2 }]);
    await admin.query("DELETE FROM resources WHERE name = 'Beto'");
  });
});

// ---------------------------------------------------------------------
// Reservar desde la conversación de un sitio en otro sitio de la misma empresa
// ---------------------------------------------------------------------

/** Conversación (web o WhatsApp) de un sitio de Salón Demo; `conv` fija la conversación. */
const conv = (locationId: string, phone: string, conversationId: string = randomUUID()): ConversationContext => ({
  ...ctx(locationId, phone),
  conversationId,
});
const rows = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const CORAL = "salon-demo-coral";

describe("reservar en otro sitio desde la conversación de este", () => {
  it("lista servicios y disponibilidad del otro sitio, y el resultado nombra el sitio", async () => {
    const c = conv(IDS.locB, "+1101");
    const services = await svc.listServices(c, CORAL);
    expect(services.map((s) => s.id)).toEqual([corteB2]);
    expect((await svc.listServices(c)).map((s) => s.id)).toEqual([IDS.corte]); // sin clave: el de la conversación

    const av = await svc.checkAvailability(c, { site: CORAL, serviceId: corteB2, date: TUE, partySize: 1, maxResults: 3 });
    expect(av.slots[0].time).toBe("12:00");
    expect(av.site).toMatchObject({ id: locB2, name: "Coral Gables", publicName: "Coral Gables", slug: CORAL, timezone: NY });
    // el servicio de un sitio no se mezcla con el otro
    await expect(svc.checkAvailability(c, { serviceId: corteB2, date: TUE, partySize: 1 })).rejects.toMatchObject({ code: "service_not_found" });
    await expect(svc.checkAvailability(c, { site: CORAL, serviceId: IDS.corte, date: TUE, partySize: 1 })).rejects.toMatchObject({ code: "service_not_found" });
  });

  it("aparta y confirma en el otro sitio (profesionales): la reserva queda en B con la conversación de A", async () => {
    const convId = randomUUID();
    const c = conv(IDS.locB, "+1101", convId);
    const held = await svc.holdSlot(c, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 });
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    expect(held.site).toMatchObject({ id: locB2, slug: CORAL });
    expect(held.booking.site).toEqual({ id: locB2, name: "Coral Gables", slug: CORAL });
    expect(await rows("SELECT location_id, conversation_id FROM bookings WHERE id = $1", [held.booking.id])).toEqual([
      { location_id: locB2, conversation_id: convId },
    ]);
    const confirmed = await svc.confirmBooking(c, held.booking.id);
    expect(confirmed).toMatchObject({ ok: true, booking: { status: "confirmed", site: { slug: CORAL } } }); // Coral confirma sola
  });

  it("aparta una mesa en el otro sitio de la Trattoria", async () => {
    const convId = randomUUID();
    const c: ConversationContext = { tenantId: IDS.tenantA, locationId: IDS.locA, verifiedPhone: "+1201", channel: "whatsapp", conversationId: convId };
    const services = await svc.listServices(c, "trattoria-norte");
    expect(services.map((s) => s.id)).toEqual([cenaN]);
    const held = await svc.holdSlot(c, { customerName: "Cliente", site: "trattoria-norte", serviceId: cenaN, date: TUE, time: "19:00", partySize: 3 });
    expect(held.ok).toBe(true);
    if (!held.ok) return;
    expect(held.site).toMatchObject({ id: locA2, publicName: "Trattoria Norte", address: "Calle Norte 1" });
    expect(held.booking.resourceNames).toEqual(["Mesa N1"]);
    expect(await rows("SELECT location_id, conversation_id FROM bookings WHERE id = $1", [held.booking.id])).toEqual([
      { location_id: locA2, conversation_id: convId },
    ]);
    expect(await svc.confirmBooking(c, held.booking.id)).toMatchObject({ ok: true, booking: { status: "confirmed" } });
  });

  it("clave de otra empresa, desconocida, de un sitio con el chat apagado o rara: el mismo error y el mismo mensaje", async () => {
    const c = conv(IDS.locB, "+1101");
    const keys = [
      "trattoria-demo", // sitio de otra empresa
      "trattoria-norte", // otra empresa
      "no-existe",
      "salon-demo-off", // chat apagado
      "SALON-DEMO-CORAL", // el formato manda: minúsculas
      "salon-demo-coral ",
      "x'; DROP TABLE locations; --",
      "' OR '1'='1",
      "../../etc/passwd",
      "a".repeat(500),
      "%",
      "é",
      "salon-demo-coral\0",
    ];
    const messages = new Set<string>();
    const fail = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        expect(e).toBeInstanceOf(BookingError);
        expect((e as BookingError).code).toBe("site_not_found");
        messages.add((e as BookingError).message);
        return;
      }
      throw new Error("debía fallar con site_not_found");
    };
    for (const site of [...keys, 123 as unknown as string, {} as unknown as string]) {
      await fail(svc.listServices(c, site));
      await fail(svc.checkAvailability(c, { site, serviceId: corteB2, date: TUE, partySize: 1 }));
      await fail(svc.holdSlot(c, { customerName: "Cliente", site, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 }));
      await fail(svc.checkStayAvailability(c, { site, serviceId: corteB2, checkIn: "2026-12-01", checkOut: "2026-12-02", guests: 1 }));
      await fail(svc.holdStay(c, { customerName: "Cliente", site, serviceId: corteB2, checkIn: "2026-12-01", checkOut: "2026-12-02", guests: 1 }));
    }
    expect(messages.size).toBe(1);
    expect(await rows("SELECT count(*)::int AS n FROM locations WHERE tenant_id = $1", [IDS.tenantB])).toEqual([{ n: 3 }]);
    expect(await rows("SELECT count(*)::int AS n FROM bookings")).toEqual([{ n: 0 }]);
  });

  it("el profesional compartido no se puede reservar dos veces, ni desde A hacia B ni directo en A", async () => {
    const first = await svc.holdSlot(conv(IDS.locB, "+1101"), { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "14:00", partySize: 1 });
    expect(first.ok).toBe(true);
    const direct = await svc.holdSlot(conv(IDS.locB, "+1102"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    expect(direct).toMatchObject({ ok: false, reason: "slot_unavailable" });

    const second = await svc.holdSlot(conv(IDS.locB, "+1103"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "15:00", partySize: 1 });
    expect(second.ok).toBe(true);
    const cross = await svc.holdSlot(conv(IDS.locB, "+1104"), { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "15:00", partySize: 1 });
    expect(cross).toMatchObject({ ok: false, reason: "slot_unavailable" });
  });

  it("mover desde la conversación de A una reserva de B la deja en B", async () => {
    const c = conv(IDS.locB, "+1101");
    const held = await svc.holdSlot(c, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 });
    if (!held.ok) throw new Error("no apartó");
    await svc.confirmBooking(c, held.booking.id);
    const moved = await svc.rescheduleBooking(c, held.booking.id, { date: TUE, time: "14:00" });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.booking.site.slug).toBe(CORAL);
    expect(await rows("SELECT location_id, status, conversation_id FROM bookings WHERE id = $1", [moved.booking.id])).toMatchObject([
      { location_id: locB2, status: "confirmed" },
    ]);
    expect(await rows("SELECT status FROM bookings WHERE id = $1", [held.booking.id])).toEqual([{ status: "cancelled" }]);
    expect(await rows("SELECT location_id FROM booking_resources br JOIN bookings b ON b.id = br.booking_id WHERE b.id = $1", [moved.booking.id])).toEqual([{ location_id: locB2 }]);
  });

  it("cancelar desde A una reserva de B", async () => {
    const c = conv(IDS.locB, "+1101");
    const held = await svc.holdSlot(c, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 });
    if (!held.ok) throw new Error("no apartó");
    await svc.confirmBooking(c, held.booking.id);
    expect(await svc.cancelBooking(c, held.booking.id)).toMatchObject({ ok: true, booking: { status: "cancelled", site: { slug: CORAL } } });
    // el horario queda libre para todos
    expect((await svc.holdSlot(conv(IDS.locB, "+1102"), { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 })).ok).toBe(true);
  });

  it("mis reservas muestra las de todos los sitios, cada una con su sitio", async () => {
    const c = conv(IDS.locB, "+1101");
    const a = await svc.holdSlot(c, { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "10:00", partySize: 1 });
    const b = await svc.holdSlot(c, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 });
    expect(a.ok && b.ok).toBe(true);
    for (const cc of [c, conv(locB2, "+1101")]) {
      const mine = await svc.listMyBookings(cc);
      expect(mine.map((m) => [m.time, m.site])).toEqual([
        ["10:00", { id: expect.any(String), name: "Brickell", slug: "salon-demo" }],
        ["13:00", { id: locB2, name: "Coral Gables", slug: CORAL }],
      ]);
    }
    expect(await svc.listMyBookings(conv(IDS.locB, "+1999"))).toEqual([]); // otro cliente no ve nada
  });

  it("no se puede confirmar, cancelar ni mover la reserva de otro cliente, en ningún sitio", async () => {
    const mine = conv(IDS.locB, "+1101");
    const atA = await svc.holdSlot(mine, { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "10:00", partySize: 1 });
    const atB = await svc.holdSlot(mine, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "13:00", partySize: 1 });
    if (!atA.ok || !atB.ok) throw new Error("no apartó");
    await svc.confirmBooking(mine, atB.booking.id);
    for (const other of [conv(IDS.locB, "+1555"), conv(locB2, "+1555")]) {
      for (const id of [atA.booking.id, atB.booking.id]) {
        expect(await svc.confirmBooking(other, id)).toEqual({ ok: false, reason: "not_found" });
        expect(await svc.cancelBooking(other, id)).toEqual({ ok: false, reason: "not_found" });
        expect(await svc.rescheduleBooking(other, id, { date: TUE, time: "16:00" })).toMatchObject({ ok: false, reason: "not_found" });
        expect(await svc.rescheduleStay(other, id, { checkIn: "2026-12-01", checkOut: "2026-12-02" })).toMatchObject({ ok: false, reason: "not_found" });
      }
    }
    expect(await rows("SELECT status FROM bookings ORDER BY starts_at")).toEqual([{ status: "hold" }, { status: "confirmed" }]);
  });

  it("el tope de apartados vivos de la conversación cuenta todos los sitios", async () => {
    const convId = randomUUID();
    const c = conv(IDS.locB, "+1101", convId);
    const times = [
      [undefined, IDS.corte, "09:00"],
      [undefined, IDS.corte, "10:00"],
      [CORAL, corteB2, "12:00"],
      [CORAL, corteB2, "13:00"],
    ] as const;
    for (const [site, serviceId, time] of times) {
      expect((await svc.holdSlot(c, { customerName: "Cliente", site, serviceId, date: TUE, time, partySize: 1 })).ok).toBe(true);
    }
    expect(await svc.holdSlot(c, { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time: "15:00", partySize: 1 })).toMatchObject({ ok: false, reason: "too_many_holds", site: { slug: CORAL } });
    expect(await svc.holdSlot(c, { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "11:00", partySize: 1 })).toMatchObject({ ok: false, reason: "too_many_holds" });
    // otra conversación del mismo cliente tiene su propio tope
    expect((await svc.holdSlot(conv(IDS.locB, "+1101"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "11:00", partySize: 1 })).ok).toBe(true);
  });

  it("apartados simultáneos en dos sitios sobre la misma profesional: sin interbloqueo ni doble reserva", async () => {
    let wins = 0;
    for (let round = 0; round < 6; round++) {
      const time = `${String(13 + round).padStart(2, "0")}:00`;
      const results = await Promise.all([
        svc.holdSlot(conv(IDS.locB, `+1${600 + round}1`), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time, partySize: 1 }),
        svc.holdSlot(conv(IDS.locB, `+1${600 + round}2`), { customerName: "Cliente", site: CORAL, serviceId: corteB2, date: TUE, time, partySize: 1 }),
        svc.holdSlot(conv(locB2, `+1${600 + round}3`), { customerName: "Cliente", serviceId: corteB2, date: TUE, time, partySize: 1 }),
        svc.holdSlot(conv(locB2, `+1${600 + round}4`), { customerName: "Cliente", site: "salon-demo", serviceId: IDS.corte, date: TUE, time, partySize: 1 }),
      ]);
      // nunca dos ganadores; con dos inserciones que se pisan Postgres puede abortar a ambas (interbloqueo
      // o choque simultáneo): el cliente recibe slot_taken y reintenta, sin excepciones
      wins += results.filter((r) => r.ok).length;
      expect(results.filter((r) => r.ok).length).toBeLessThanOrEqual(1);
      for (const r of results) if (!r.ok) expect(["slot_unavailable", "slot_taken"]).toContain(r.reason);
    }
    const active = await rows(
      `SELECT count(*)::int AS n FROM booking_resources br JOIN bookings b ON b.id = br.booking_id WHERE b.status = 'hold'`,
    );
    expect(active).toEqual([{ n: wins }]);
    expect(wins).toBeGreaterThan(0);
  });
});
