import { randomBytes, randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BookingService,
  CalendarSyncService,
  createBusinessRecords,
  googleClientFactory,
  saveConnection,
  type ConversationContext,
  type StaffContext,
} from "../../src/index.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** Google Calendar con alojamiento (hotel en Santiago): bloqueos de día completo y copia de estadías. */

const SCL = "America/Santiago";
const scl = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: SCL }).toJSDate();
const KEY = randomBytes(32).toString("base64");

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let fake: FakeGoogle;
let svc: BookingService;
let sync: CalendarSyncService;
let hotel: { tenantId: string; locationId: string };
const type: Record<string, string> = {};
const rooms: Record<string, string> = {};
let links: Record<string, string> = {};

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const ctx = (phone = "+56911110000"): ConversationContext => ({ tenantId: hotel.tenantId, locationId: hotel.locationId, verifiedPhone: phone, channel: "whatsapp" });
const staff = (): StaffContext => ({ tenantId: hotel.tenantId, locationId: hotel.locationId, userId: randomUUID() });
const check = (serviceId: string, checkIn: string, checkOut: string, guests = 1) =>
  svc.checkStayAvailability(ctx(), { serviceId, checkIn, checkOut, guests });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const { rows } = await admin.query("SELECT id FROM business_types WHERE key = 'hotel'");
  hotel = await createBusinessRecords(admin, {
    name: "Hotel Google",
    country: "CL",
    timezone: SCL,
    locale: "es",
    slug: `hotel-google-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: rows[0].id,
    ownerName: "Dueño",
  });
  for (const s of await q("SELECT id, name FROM services WHERE tenant_id = $1", [hotel.tenantId])) type[s.name] = s.id;
  for (const r of await q("SELECT id, name FROM resources WHERE tenant_id = $1", [hotel.tenantId])) rooms[r.name] = r.id;
  await saveConnection(app, hotel.tenantId, { accountEmail: "hotel@test.cl", refreshToken: "r" }, KEY);
});

afterAll(async () => {
  const id = hotel.tenantId;
  for (const table of ["booking_calendar_events", "external_busy", "calendar_links", "calendar_connections", "booking_events", "booking_resources", "bookings", "customers", "service_resources", "services", "availability_exceptions", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  for (const table of ["booking_calendar_events", "external_busy", "calendar_links", "booking_events", "booking_resources", "bookings"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [hotel.tenantId]);
  }
  await admin.query("UPDATE services SET buffer_after_min = 0 WHERE tenant_id = $1", [hotel.tenantId]);
  now = scl("2026-11-25", "12:00");
  fake = new FakeGoogle();
  svc = new BookingService(app, () => now);
  sync = new CalendarSyncService({
    db: app,
    clientFor: googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() }),
    clock: () => now,
  });
  links = {};
  for (const name of ["Individual 1", "Individual 2"]) {
    const [l] = await q(
      "INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, calendar_name, mirror, import) VALUES ($1, $2, $3, $3, true, true) RETURNING id",
      [hotel.tenantId, rooms[name], `cal-${name}`],
    );
    links[name] = l.id;
  }
});

describe("estadías y bloqueos de Google", () => {
  it("un evento de día completo ocupa las noches que cubre (zona del hotel) y nada más", async () => {
    fake.put("cal-Individual 1", { start: { date: "2026-12-10" }, end: { date: "2026-12-12" } });
    await sync.syncLink(hotel.tenantId, links["Individual 1"]);
    const [b] = await q("SELECT lower(period) AS s, upper(period) AS e FROM external_busy WHERE link_id = $1", [links["Individual 1"]]);
    expect(b.s).toEqual(scl("2026-12-10", "00:00"));
    expect(b.e).toEqual(scl("2026-12-12", "00:00"));

    const names = async (a: string, z: string) => (await check(type.Individual, a, z)).options.map((o) => o.name);
    expect(await names("2026-12-10", "2026-12-12")).toEqual(["Individual 2"]);
    expect(await names("2026-12-09", "2026-12-11")).toEqual(["Individual 2"]);
    expect(await names("2026-12-12", "2026-12-14")).toEqual(["Individual 1", "Individual 2"]); // entra al terminar el bloqueo
    expect(await names("2026-12-07", "2026-12-09")).toEqual(["Individual 1", "Individual 2"]);

    fake.put("cal-Individual 2", { start: { date: "2026-12-11" }, end: { date: "2026-12-12" } });
    await sync.syncLink(hotel.tenantId, links["Individual 2"]);
    const r = await check(type.Individual, "2026-12-10", "2026-12-12");
    expect(r.options).toEqual([]);
    expect(r.reason).toBe("fully_booked");
  });

  it("un evento con horas dentro de la estadía también la ocupa", async () => {
    fake.put("cal-Individual 1", { start: { dateTime: scl("2026-12-11", "10:00").toISOString() }, end: { dateTime: scl("2026-12-11", "12:00").toISOString() } });
    await sync.syncLink(hotel.tenantId, links["Individual 1"]);
    expect((await check(type.Individual, "2026-12-10", "2026-12-12")).options.map((o) => o.name)).toEqual(["Individual 2"]);
  });

  it("apartar una estadía sobre el bloqueo no la deja en esa habitación", async () => {
    fake.put("cal-Individual 1", { start: { date: "2026-12-10" }, end: { date: "2026-12-12" } });
    await sync.syncLink(hotel.tenantId, links["Individual 1"]);
    const h = await svc.holdStay(ctx(), { serviceId: type.Individual, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 1, customerName: "Eva" });
    expect(h.ok).toBe(true);
    expect((h as { booking: { resourceNames: string[] } }).booking.resourceNames).toEqual(["Individual 2"]);
  });
});

describe("estadías copiadas a Google", () => {
  it("evento de día completo de la entrada a la salida (exclusiva), sin teléfono, y se mueve con la estadía", async () => {
    const r = await svc.staffCreateStay(staff(), {
      serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-13", guests: 2,
      customer: { name: "Marta Soto", phone: "+56955550001", email: "marta@secreto.cl" },
    });
    expect(r.ok).toBe(true);
    const id = (r as { booking: { id: string } }).booking.id;
    const [res] = await q("SELECT resource_id, r.name FROM booking_resources br JOIN resources r ON r.id = br.resource_id WHERE booking_id = $1", [id]);
    // vincula la habitación que le tocó
    const [l] = await q(
      "INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, calendar_name, mirror, import) VALUES ($1, $2, 'cal-doble', 'Doble', true, true) RETURNING id",
      [hotel.tenantId, res.resource_id],
    );
    expect(await sync.mirrorLink(hotel.tenantId, l.id)).toMatchObject({ created: 1 });
    const [ev] = fake.ours("cal-doble");
    expect(ev.summary).toBe("Doble — Marta Soto");
    expect(ev.start).toEqual({ date: "2026-12-10" });
    expect(ev.end).toEqual({ date: "2026-12-13" });
    expect(ev.description).toContain("Noches: 3");
    expect(ev.description).toContain("Huéspedes: 2");
    const body = JSON.stringify(fake.callsTo("POST", "/events")[0].body);
    for (const secret of ["+56955550001", "marta@secreto.cl"]) expect(body).not.toContain(secret);

    // sus propios eventos no bloquean (importación activa)
    await sync.syncLink(hotel.tenantId, l.id);
    expect(await q("SELECT 1 FROM external_busy WHERE link_id = $1", [l.id])).toHaveLength(0);

    const moved = await svc.staffRescheduleStay(staff(), id, { checkIn: "2026-12-11", checkOut: "2026-12-12", roomId: res.resource_id });
    expect(moved.ok).toBe(true);
    expect(await sync.mirrorLink(hotel.tenantId, l.id)).toMatchObject({ created: 1, deleted: 1 });
    const [ev2] = fake.ours("cal-doble");
    expect(ev2.start).toEqual({ date: "2026-12-11" });
    expect(ev2.end).toEqual({ date: "2026-12-12" });
    expect(fake.ours("cal-doble")).toHaveLength(1);
  });
});
