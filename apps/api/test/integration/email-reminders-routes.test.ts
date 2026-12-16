import { randomUUID } from "node:crypto";
import { EmailReminderItem, EmailReminderSetting } from "@hablahora/contracts";
import { createBusinessRecords, EmailReminderService, MemoryEmailSender } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * Recordatorios de citas por correo desde la consola, por HTTP: permisos por rol, guardia de origen, aislamiento entre negocios,
 * validación y una lista de avisos recientes sin correos ni nombres.
 */

const R = "/api/merchant/email-reminders";
const SITE = AURORA.location;
const NORTE = AURORA_NORTE.location;
const tenant: string = AURORA.tenant;

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let other: { tenantId: string; locationId: string };
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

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
  auth = created.auth;
  authDb = created.pool;
  server = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, emailReminders: new EmailReminderService({ db: app, email: new MemoryEmailSender() }) },
  });
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio correo",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `er-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { tenantId: r.tenantId, locationId: r.locationId };
});

afterAll(async () => {
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("TRUNCATE email_reminder_settings, booking_email_reminders CASCADE");
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: tenant, slug: AURORA.slug });
});

async function login(who: keyof typeof AURORA_USERS) {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "PUT", url: string, payload?: unknown, o: { origin?: string | null } = {}) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return { send, get: (url: string) => send("GET", url), put: (url: string, p: unknown) => send("PUT", url, p) };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff

describe("permisos y guardia", () => {
  it("sin sesión, todo es 401", async () => {
    for (const [method, url, payload] of [["GET", `${R}/${SITE}`], ["PUT", `${R}/${SITE}`, {}], ["GET", R]] as [string, string, unknown?][]) {
      const res = await server.app.inject({ method: method as any, url, headers: { origin: ORIGIN }, ...(payload !== undefined ? { payload: payload as any } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("el equipo lee el ajuste y la lista, pero no escribe", async () => {
    const c = await camila();
    expect((await c.get(`${R}/${SITE}`)).statusCode).toBe(200);
    expect((await c.get(R)).statusCode).toBe(200);
    expect((await c.put(`${R}/${SITE}`, { enabled: true })).statusCode).toBe(403);
    expect(await q("SELECT 1 FROM email_reminder_settings")).toHaveLength(0);
  });

  it("las escrituras exigen un origen de confianza", async () => {
    const v = await valeria();
    for (const o of ["https://evil.example", null]) {
      expect((await v.send("PUT", `${R}/${SITE}`, { enabled: true }, { origin: o })).statusCode).toBe(403);
    }
    expect(await q("SELECT 1 FROM email_reminder_settings")).toHaveLength(0);
  });
});

describe("ajuste por sitio", () => {
  it("viene apagado y sin configurar; el administrador lo enciende y cambia las horas", async () => {
    const v = await valeria();
    expect(EmailReminderSetting.parse((await v.get(`${R}/${SITE}`)).json())).toEqual({ configured: false, enabled: false, hoursBefore: 24 });
    const res = await v.put(`${R}/${SITE}`, { enabled: true, hoursBefore: 48 });
    expect(res.statusCode).toBe(200);
    expect(EmailReminderSetting.parse(res.json())).toEqual({ configured: true, enabled: true, hoursBefore: 48 });
    // un cambio parcial conserva el resto, y cada sitio tiene el suyo
    expect(EmailReminderSetting.parse((await v.put(`${R}/${SITE}`, { enabled: false })).json())).toEqual({ configured: true, enabled: false, hoursBefore: 48 });
    expect(EmailReminderSetting.parse((await v.get(`${R}/${NORTE}`)).json()).configured).toBe(false);
  });

  it("rechaza horas fuera de rango y campos de más", async () => {
    const v = await valeria();
    for (const body of [{ hoursBefore: 0 }, { hoursBefore: 169 }, { hoursBefore: 1.5 }, { hoursBefore: "24" }, { enabled: "si" }, { extra: 1 }]) {
      expect((await v.put(`${R}/${SITE}`, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await q("SELECT 1 FROM email_reminder_settings")).toHaveLength(0);
  });

  it("un sitio que no existe o es de otro negocio da 404, sin escribir nada", async () => {
    const v = await valeria();
    for (const id of [other.locationId, randomUUID()]) {
      expect((await v.get(`${R}/${id}`)).statusCode).toBe(404);
      const res = await v.put(`${R}/${id}`, { enabled: true });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ reason: "location_not_found" });
      expect((await v.get(`${R}?locationId=${id}`)).statusCode).toBe(404);
    }
    expect((await v.get(`${R}/no-es-un-id`)).statusCode).toBe(404);
    expect(await q("SELECT 1 FROM email_reminder_settings")).toHaveLength(0);
  });
});

describe("avisos recientes", () => {
  it("sin correos ni nombres, solo estado, hora de la cita y un motivo fijo", async () => {
    const [{ id: customerId }] = await q("INSERT INTO customers (tenant_id, name, email) VALUES ($1, 'Rosa Pérez', 'rosa@example.com') RETURNING id", [tenant]);
    const [{ id: service }] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [tenant]);
    const [{ id: bookingId }] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source)
       VALUES ($1, $2, $3, $4, '2099-01-05T14:00:00Z', '2099-01-05T14:45:00Z', 'confirmed', 'staff') RETURNING id`,
      [tenant, SITE, service, customerId],
    );
    await q("INSERT INTO booking_email_reminders (tenant_id, booking_id, location_id, state, skip_reason) VALUES ($1, $2, $3, 'skipped', 'whatsapp_covers')", [tenant, bookingId, SITE]);
    const v = await valeria();
    const res = await v.get(`${R}?locationId=${SITE}`);
    expect(res.statusCode).toBe(200);
    const list = EmailReminderItem.array().parse(res.json());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ state: "skipped", reason: "whatsapp_covers", locationId: SITE });
    expect(res.body).not.toMatch(/Rosa|example\.com/);
    expect(EmailReminderItem.array().parse((await v.get(R)).json())).toHaveLength(1);
    expect((await v.get(`${R}?limit=0`)).statusCode).toBe(400);
  });
});
