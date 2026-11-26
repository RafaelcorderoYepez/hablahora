import { BusinessType, PlatformBusiness } from "@hablahora/contracts";
import { MemoryEmailSender } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/** Rubros de alojamiento por la API de la plataforma: validación de secciones y alta de un hotel. */

const OWNER = (n: string) => ({ name: `Dueño ${n}`, email: `dueno-${n}@stays-hh.test` });

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;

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
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, serverModel: "x" } });
});

afterAll(async () => {
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });
});

afterEach(async () => {
  const { rows } = await admin.query("SELECT id, auth_organization_id FROM tenants WHERE name LIKE 'Stays HH %'");
  for (const t of rows) {
    for (const table of ["service_resources", "services", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t.id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [t.id]);
    await authDb.query("DELETE FROM organization WHERE id = $1", [t.auth_organization_id]);
  }
  await admin.query("DELETE FROM business_types WHERE key LIKE 'prueba-stay-%'");
  await authDb.query(`DELETE FROM "user" WHERE email LIKE '%@stays-hh.test'`);
});

const platform = async () => {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS.platformAdmin.email, DEV_PASSWORD)).statusCode).toBe(200);
  const write = (method: "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
    server.app.inject({ method, url, ...(payload !== undefined ? { payload: payload as any } : {}), headers: { cookie: b.cookie, origin: ORIGIN } });
  return { ...b, write };
};

const roomType = (over: Record<string, unknown> = {}) => ({
  name: "Cuarto",
  nameEn: "Room",
  description: "Un cuarto.",
  descriptionEn: "A room.",
  capacity: 3,
  count: 2,
  roomPrefix: "Cuarto",
  pricePerNight: { CLP: 30000, USD: 4000 },
  minNights: 2,
  maxNights: 10,
  ...over,
});

const stayType = (key: string, over: Record<string, unknown> = {}, defaults: Record<string, unknown> = {}) => ({
  key,
  nameEs: "Posada de prueba",
  nameEn: "Test inn",
  bookingModel: "stay",
  staffLabel: { es: { one: "Cuarto", other: "Cuartos" }, en: { one: "Room", other: "Rooms" } },
  agentInstructionsEs: "Pregunta las fechas.",
  agentInstructionsEn: null,
  defaults: {
    policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 200, cancelCutoffMin: 1440, autoConfirm: true, maxPartySize: null, pacingMaxCovers: null },
    chat: { palette: "pacifico" },
    stay: { checkInTime: "14:00", checkOutTime: "10:00" },
    roomTypes: [roomType()],
    ...defaults,
  },
  ...over,
});

describe("rubro de alojamiento por la API de la plataforma", () => {
  it("acepta y devuelve un rubro con tipos de habitación y horas de entrada y salida", async () => {
    const p = await platform();
    const res = await p.write("POST", "/api/platform/business-types", stayType("prueba-stay-a"));
    expect(res.statusCode, res.body).toBe(201);
    const t = BusinessType.parse(res.json());
    expect(t).toMatchObject({ key: "prueba-stay-a", bookingModel: "stay" });
    expect(t.defaults.stay).toEqual({ checkInTime: "14:00", checkOutTime: "10:00" });
    expect(t.defaults.roomTypes?.[0]).toMatchObject({ capacity: 3, count: 2, minNights: 2, maxNights: 10 });
    // modificar (la clave no cambia)
    const put = await p.write("PUT", `/api/platform/business-types/${t.id}`, stayType("prueba-stay-a", { nameEs: "Posada 2" }, { stay: { checkInTime: "15:00", checkOutTime: "12:00" } }));
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json().defaults.stay).toEqual({ checkInTime: "15:00", checkOutTime: "12:00" });
  });

  it("rechaza las secciones que no corresponden al modelo y los valores fuera de rango", async () => {
    const p = await platform();
    const post = (over: Record<string, unknown> = {}, defaults: Record<string, unknown> = {}) =>
      p.write("POST", "/api/platform/business-types", stayType("prueba-stay-b", over, defaults));
    const paths = (r: { json(): { issues?: { path: string }[] } }) => (r.json().issues ?? []).map((i) => i.path);

    // un rubro de alojamiento no lleva horario diario, servicios ni mesas, y sí horas y habitaciones
    const mixed = await post({}, {
      hours: { weekdays: [1], start: "09:00", end: "18:00" },
      services: [{ name: "Corte", nameEn: "Cut", description: "", descriptionEn: "", durationMin: 30, bufferAfterMin: 0, price: null }],
      tables: [{ name: "Mesa", capacityMin: 1, capacityMax: 2 }],
    });
    expect(mixed.statusCode).toBe(400);
    expect(paths(mixed)).toEqual(expect.arrayContaining(["defaults.hours", "defaults.services", "defaults.tables"]));
    expect(paths(await post({}, { stay: undefined }))).toContain("defaults.stay");
    expect(paths(await post({}, { roomTypes: [] }))).toContain("defaults.roomTypes");
    expect(paths(await post({}, { roomTypes: undefined }))).toContain("defaults.roomTypes");
    // y un rubro de profesionales no lleva habitaciones ni horas de entrada
    const staffType = { ...stayType("prueba-stay-b"), bookingModel: "staff" };
    const wrong = await p.write("POST", "/api/platform/business-types", {
      ...staffType,
      defaults: { ...staffType.defaults, hours: { weekdays: [1], start: "09:00", end: "18:00" }, services: [{ name: "C", nameEn: "C", description: "", descriptionEn: "", durationMin: 30, bufferAfterMin: 0, price: null }] },
    });
    expect(wrong.statusCode).toBe(400);
    expect(paths(wrong)).toEqual(expect.arrayContaining(["defaults.stay", "defaults.roomTypes"]));

    // valores: salida no antes que entrada, 00:00, capacidad, noches, cantidad
    expect((await post({}, { stay: { checkInTime: "10:00", checkOutTime: "10:00" } })).statusCode).toBe(400);
    expect((await post({}, { stay: { checkInTime: "00:00", checkOutTime: "00:00" } })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ capacity: 21 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ capacity: 0 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ minNights: 5, maxNights: 2 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ minNights: 61 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ count: 51 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ extra: 1 })] })).statusCode).toBe(400);
    expect((await post({}, { roomTypes: [roomType({ pricePerNight: { CLP: -1, USD: 0 } })] })).statusCode).toBe(400);
    // más de 200 habitaciones en total
    const many = Array.from({ length: 5 }, (_, i) => roomType({ name: `T${i}`, roomPrefix: `T${i}`, count: 50 }));
    expect(paths(await post({}, { roomTypes: many }))).toContain("defaults.roomTypes");
    expect((await admin.query("SELECT 1 FROM business_types WHERE key = 'prueba-stay-b'")).rowCount).toBe(0);
  });

  it("solo la plataforma, desde un origen de confianza", async () => {
    const v = browser(server.app);
    expect((await v.signIn(AURORA_USERS.valeria.email, DEV_PASSWORD)).statusCode).toBe(200);
    const res = await server.app.inject({ method: "POST", url: "/api/platform/business-types", payload: stayType("prueba-stay-c") as any, headers: { cookie: v.cookie, origin: ORIGIN } });
    expect(res.statusCode).toBe(403);
    const p = browser(server.app);
    await p.signIn(AURORA_USERS.platformAdmin.email, DEV_PASSWORD);
    const bad = await server.app.inject({ method: "POST", url: "/api/platform/business-types", payload: stayType("prueba-stay-c") as any, headers: { cookie: p.cookie, origin: "https://malo.test" } });
    expect(bad.statusCode).toBe(403);
  });

  it("crea un hotel con el rubro hotel: habitaciones, tipos, horas de entrada y salida", async () => {
    const p = await platform();
    const typeId = (await admin.query("SELECT id FROM business_types WHERE key = 'hotel'")).rows[0].id;
    const res = await p.write("POST", "/api/platform/businesses", { name: "Stays HH hotel", businessTypeId: typeId, owner: OWNER("hotel") });
    expect(res.statusCode, res.body).toBe(201);
    const b = PlatformBusiness.parse(res.json());
    expect(b.businessType).toMatchObject({ key: "hotel" });
    const q = async (sql: string) => (await admin.query(sql, [b.id])).rows;
    expect((await q("SELECT name FROM resources WHERE tenant_id = $1 AND kind = 'room' ORDER BY name")).map((r) => r.name)).toEqual([
      "Doble 1", "Doble 2", "Doble 3", "Doble 4", "Familiar 1", "Familiar 2", "Individual 1", "Individual 2",
    ]);
    expect(await q("SELECT name, resource_kind, price, min_nights, max_nights, duration_min FROM services WHERE tenant_id = $1 ORDER BY name")).toEqual([
      { name: "Doble", resource_kind: "room", price: 60000, min_nights: 1, max_nights: null, duration_min: 1440 },
      { name: "Familiar", resource_kind: "room", price: 90000, min_nights: 1, max_nights: null, duration_min: 1440 },
      { name: "Individual", resource_kind: "room", price: 40000, min_nights: 1, max_nights: 30, duration_min: 1440 },
    ]);
    expect(await q("SELECT to_char(check_in_time, 'HH24:MI') AS i, to_char(check_out_time, 'HH24:MI') AS o FROM booking_policies WHERE tenant_id = $1 AND service_id IS NULL")).toEqual([{ i: "15:00", o: "11:00" }]);
    // cada habitación está en el sitio y atiende a su tipo
    expect((await q("SELECT count(*)::int AS n FROM service_resources WHERE tenant_id = $1"))[0].n).toBe(8);
    expect((await q("SELECT count(*)::int AS n FROM resource_locations WHERE tenant_id = $1"))[0].n).toBe(8);
  });

  it("un rubro nuevo de alojamiento da de alta un negocio con sus habitaciones y horas", async () => {
    const p = await platform();
    const created = await p.write("POST", "/api/platform/business-types", stayType("prueba-stay-d"));
    expect(created.statusCode, created.body).toBe(201);
    const res = await p.write("POST", "/api/platform/businesses", { name: "Stays HH posada", businessTypeId: created.json().id, owner: OWNER("posada"), country: "US" });
    expect(res.statusCode, res.body).toBe(201);
    const id = PlatformBusiness.parse(res.json()).id;
    const rooms = await admin.query("SELECT name, capacity_min, capacity_max FROM resources WHERE tenant_id = $1 AND kind = 'room' ORDER BY name", [id]);
    expect(rooms.rows).toEqual([
      { name: "Cuarto 1", capacity_min: 1, capacity_max: 3 },
      { name: "Cuarto 2", capacity_min: 1, capacity_max: 3 },
    ]);
    const svc = await admin.query("SELECT price, min_nights, max_nights FROM services WHERE tenant_id = $1", [id]);
    expect(svc.rows).toEqual([{ price: 4000, min_nights: 2, max_nights: 10 }]); // dólares: centavos
    const pol = await admin.query("SELECT to_char(check_in_time, 'HH24:MI') AS i, to_char(check_out_time, 'HH24:MI') AS o FROM booking_policies WHERE tenant_id = $1 AND service_id IS NULL", [id]);
    expect(pol.rows).toEqual([{ i: "14:00", o: "10:00" }]);
  });
});
