import { BookingService, createBusinessRecords, MemoryEmailSender } from "@hablahora/core";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { DEV_PASSWORD } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

// Avisos al cliente cuando el negocio (consola) confirma o cancela su estadía.

const TZ = "America/Santiago";
const OWNER = { email: "duena@hotel-aviso-cliente.test", name: "Irene" };
const SLUG = "hotel-aviso-cliente";

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let server: ReturnType<typeof buildServer>;
let tenantId: string;
let locationId: string;
let serviceId: string;
let owner: ReturnType<typeof browser>;
const email = new MemoryEmailSender();
const now = DateTime.fromISO("2026-11-25T12:00", { zone: TZ }).toJSDate();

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
  server = buildServer({ auth: { auth: created.auth, authDb, db: app, trustedOrigins: [ORIGIN], clock: () => now, email } });
  await cleanup();
  const { user } = await created.auth.api.createUser({ body: { ...OWNER, password: DEV_PASSWORD } });
  const org = await created.auth.api.createOrganization({ body: { name: "Hotel Aviso Cliente", slug: SLUG, userId: user.id } });
  const type = await admin.query("SELECT id FROM business_types WHERE key = 'hotel'");
  ({ tenantId, locationId } = await createBusinessRecords(admin, {
    name: "Hotel Aviso Cliente",
    country: "CL",
    timezone: TZ,
    locale: "es",
    slug: SLUG,
    organizationId: org!.id,
    businessTypeId: type.rows[0].id,
    ownerName: OWNER.name,
  }));
  serviceId = (await admin.query("SELECT id FROM services WHERE tenant_id = $1 AND name = 'Doble'", [tenantId])).rows[0].id;
  owner = browser(server.app);
  expect((await owner.signIn(OWNER.email, DEV_PASSWORD)).statusCode).toBe(200);
});

async function cleanup() {
  const orgs = await authDb.query("SELECT id FROM organization WHERE slug = $1", [SLUG]);
  const t = await admin.query("SELECT id FROM tenants WHERE auth_organization_id = ANY($1)", [orgs.rows.map((r) => r.id)]);
  for (const { id } of t.rows) {
    for (const table of ["booking_events", "booking_resources", "bookings", "customers", "booking_policies", "availability_rules", "service_resources", "services", "resource_locations", "resources", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  await authDb.query("DELETE FROM organization WHERE slug = $1", [SLUG]);
  await authDb.query(`DELETE FROM "user" WHERE email = $1`, [OWNER.email]);
}

afterAll(async () => {
  await cleanup();
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  for (const table of ["booking_events", "booking_resources", "bookings", "customers"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
  }
  email.sent = [];
});

const post = (url: string, payload: unknown = {}) =>
  server.app.inject({ method: "POST", url, headers: { cookie: owner.cookie, origin: ORIGIN }, payload: payload as any });

/** Una estadía pedida por el cliente (con email), pendiente de que el negocio la confirme. */
async function pendingStay() {
  await admin.query("UPDATE booking_policies SET auto_confirm = false WHERE tenant_id = $1", [tenantId]);
  const svc = new BookingService(app, () => now);
  const ctx = { tenantId, locationId, verifiedPhone: "+56944440001", channel: "whatsapp" as const };
  const held = await svc.holdStay(ctx, { serviceId, checkIn: "2026-12-03", checkOut: "2026-12-05", guests: 2, customerName: "Ana" });
  if (!held.ok) throw new Error(held.reason);
  await admin.query("UPDATE customers SET email = 'cliente@example.com', name = 'Ana' WHERE tenant_id = $1", [tenantId]);
  const r = await svc.confirmBooking(ctx, held.booking.id);
  if (!r.ok) throw new Error(r.reason);
  return r.booking;
}

describe("aviso al cliente de una estadía desde la consola", () => {
  it("confirmar avisa con el rango, las noches, las horas, los huéspedes y el total", async () => {
    const b = await pendingStay();
    expect(b.status).toBe("pending");
    const res = await post(`/api/merchant/bookings/${b.id}/confirm`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ endDate: "2026-12-05", nights: 2, totalPrice: 120000 });
    const [m] = email.sent;
    expect(m.to).toBe("cliente@example.com");
    expect(m.text).toContain("Doble, 2 huéspedes, del jueves 3 al sábado 5 de diciembre de 2026 (2 noches), entrada 15:00 y salida 11:00.");
    expect(m.text).toContain("Total: $120.000 ($60.000 por noche)");
  });

  it("cancelar también", async () => {
    const b = await pendingStay();
    const res = await post(`/api/merchant/bookings/${b.id}/cancel`, {});
    expect(res.statusCode).toBe(200);
    expect(email.sent[0].subject).toContain("Reserva cancelada");
    expect(email.sent[0].text).toContain("(2 noches)");
  });
});
