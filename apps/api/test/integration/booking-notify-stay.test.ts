import { randomUUID } from "node:crypto";
import { BookingService, createBusinessRecords, MemoryEmailSender, type ConversationContext } from "@hablahora/core";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { bookingNotifier } from "../../src/booking-notify.js";
import { ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/** Avisos de reservas de un hotel: al administrador, con las fechas, las noches, los huéspedes y el total. */

const SCL = "America/Santiago";
const OWNER = `dueno-${randomUUID().slice(0, 8)}@hotel-notify.test`;

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let svc: BookingService;
let tenantId: string;
let locationId: string;
let orgId: string;
let userId: string;
let serviceId: string;
const email = new MemoryEmailSender();
const now = DateTime.fromISO("2026-11-25T12:00", { zone: SCL }).toJSDate();

const ctx = (): ConversationContext => ({ tenantId, locationId, verifiedPhone: "+56933330001", channel: "whatsapp" });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: new MemoryEmailSender(),
  });
  authDb = created.pool;
  const user = (await created.auth.api.createUser({ body: { email: OWNER, name: "Dueña Hotel", password: "clave-de-prueba-123" } })).user;
  userId = user.id;
  await authDb.query(`UPDATE "user" SET locale = 'es' WHERE id = $1`, [userId]);
  const slug = `hotel-notify-${randomUUID().slice(0, 8)}`;
  const org = await created.auth.api.createOrganization({ body: { name: "Hotel Aviso", slug, userId } });
  orgId = org!.id;

  const { rows } = await admin.query("SELECT id FROM business_types WHERE key = 'hotel'");
  const r = await createBusinessRecords(admin, {
    name: "Hotel Aviso",
    country: "CL",
    timezone: SCL,
    locale: "es",
    slug,
    organizationId: orgId,
    businessTypeId: rows[0].id,
    ownerName: "Dueña Hotel",
  });
  tenantId = r.tenantId;
  locationId = r.locationId;
  serviceId = (await admin.query("SELECT id FROM services WHERE tenant_id = $1 AND name = 'Doble'", [tenantId])).rows[0].id;
  svc = new BookingService(app, () => now, bookingNotifier({ db: app, authDb, email, consoleURL: "http://consola.test/" }));
});

afterAll(async () => {
  for (const table of ["booking_events", "booking_resources", "bookings", "customers", "service_resources", "services", "availability_exceptions", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [tenantId]);
  await authDb.query(`DELETE FROM organization WHERE id = $1`, [orgId]);
  await authDb.query(`DELETE FROM "user" WHERE id = $1`, [userId]);
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("DELETE FROM booking_events WHERE tenant_id = $1", [tenantId]);
  await admin.query("DELETE FROM booking_resources WHERE tenant_id = $1", [tenantId]);
  await admin.query("DELETE FROM bookings WHERE tenant_id = $1", [tenantId]);
  await admin.query("UPDATE services SET price = 60000 WHERE id = $1", [serviceId]);
  email.sent = [];
});

async function book(checkIn: string, checkOut: string, guests = 2) {
  const held = await svc.holdStay(ctx(), { serviceId, checkIn, checkOut, guests, customerName: "Ana Pérez" });
  if (!held.ok) throw new Error(held.reason);
  const r = await svc.confirmBooking(ctx(), held.booking.id);
  if (!r.ok) throw new Error(r.reason);
  return r.booking.id;
}

describe("aviso de una estadía a los administradores", () => {
  it("una reserva nueva dice las fechas, las noches, los huéspedes y el total", async () => {
    await book("2026-12-03", "2026-12-05", 2);
    expect(email.sent.map((m) => m.to)).toEqual([OWNER]);
    const [m] = email.sent;
    expect(m.subject).toBe("Hotel Aviso: nueva reserva (del jueves 3 al sábado 5 de diciembre de 2026)");
    expect(m.text).toContain("Servicio: Doble");
    expect(m.text).toContain("Cuándo: del jueves 3 al sábado 5 de diciembre de 2026 (2 noches), entrada 15:00 y salida 11:00");
    expect(m.text).toContain("Huéspedes: 2 huéspedes");
    expect(m.text).toContain("Total: $120.000 ($60.000 por noche)");
    expect(m.text).toContain("Ana Pérez");
    expect(m.text).toContain("agenda?date=2026-12-03");
  });

  it("al mover muestra las fechas nuevas y las anteriores; el total sigue con el precio congelado", async () => {
    const id = await book("2026-12-03", "2026-12-05");
    await admin.query("UPDATE services SET price = 99000 WHERE id = $1", [serviceId]);
    email.sent = [];
    const moved = await svc.rescheduleStay(ctx(), id, { checkIn: "2026-12-10", checkOut: "2026-12-13" });
    expect(moved.ok).toBe(true);
    const [m] = email.sent;
    expect(m.text).toContain("Cuándo: del jueves 10 al domingo 13 de diciembre de 2026 (3 noches)");
    expect(m.text).toContain("Antes era: del jueves 3 al sábado 5 de diciembre de 2026 (2 noches)");
    expect(m.text).toContain("Total: $180.000 ($60.000 por noche)");
  });

  it("cancelar avisa con las fechas de la estadía", async () => {
    const id = await book("2026-12-03", "2026-12-05");
    email.sent = [];
    expect((await svc.cancelBooking(ctx(), id)).ok).toBe(true);
    expect(email.sent[0].subject).toContain("canceló");
    expect(email.sent[0].text).toContain("(2 noches)");
  });

  it("un tipo sin precio no muestra total", async () => {
    await admin.query("UPDATE services SET price = NULL WHERE id = $1", [serviceId]);
    await book("2026-12-03", "2026-12-05");
    expect(email.sent[0].text).toContain("2 noches");
    expect(email.sent[0].text).not.toContain("Total");
  });

  it("en inglés, para un administrador que lo prefiere", async () => {
    await authDb.query(`UPDATE "user" SET locale = 'en' WHERE id = $1`, [userId]);
    await book("2026-12-03", "2026-12-05");
    expect(email.sent[0].text).toContain("When: Thursday, December 3 to Saturday, December 5, 2026 (2 nights), check-in 3:00 PM, check-out 11:00 AM");
    expect(email.sent[0].text).toContain("Guests: 2 guests");
    await authDb.query(`UPDATE "user" SET locale = 'es' WHERE id = $1`, [userId]);
  });
});
