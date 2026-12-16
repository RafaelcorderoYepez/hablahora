import { BookingList, MerchantBooking, Metrics, Policies, Room, RoomPatchResult, Service, StayAvailability, StaysCalendar } from "@hablahora/contracts";
import { BookingService, createBusinessRecords, MemoryEmailSender } from "@hablahora/core";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { DEV_PASSWORD } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

// Alojamiento desde la consola del negocio: habitaciones, tipos, disponibilidad, estadías, calendario y métricas.

const TZ = "America/Santiago";
const PREFIX = "stays-merchant";
const emailOf = (who: string) => `${who}@${PREFIX}.test`;

type Client = { cookie: string };
interface Biz {
  tenantId: string;
  locationId: string;
  organizationId: string;
  owner: Client;
}

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let now: Date;
const email = new MemoryEmailSender();

let hotel: Biz;
let other: Biz; // otro hotel (aislamiento entre negocios)
let salon: Biz;
let resto: Biz;
let staffUser: Client; // merchant_staff del hotel

// base del hotel, para dejarlo como estaba en cada prueba
let baseRooms: string[] = [];
let baseServices: string[] = [];
let basePrices: Record<string, number> = {};
const type: Record<string, string> = {};
const room: Record<string, string> = {};
let otherType: Record<string, string> = {};
let otherRoom: Record<string, string> = {};

const SLUGS = [`${PREFIX}-hotel`, `${PREFIX}-otro`, `${PREFIX}-salon`, `${PREFIX}-resto`];
const USERS = ["duena", "otra", "salon", "resto", "equipo"].map(emailOf);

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
  now = DateTime.fromISO("2026-11-25T12:00", { zone: TZ }).toJSDate();
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock: () => now, email } });
  await cleanup();

  const make = async (typeKey: string, slug: string, who: string, name: string): Promise<Biz> => {
    const { user } = await auth.api.createUser({ body: { email: emailOf(who), name: `Dueño ${who}`, password: DEV_PASSWORD } });
    const org = await auth.api.createOrganization({ body: { name, slug, userId: user.id } });
    const t = await admin.query("SELECT id FROM business_types WHERE key = $1", [typeKey]);
    const { tenantId, locationId } = await createBusinessRecords(admin, {
      name,
      country: "CL",
      timezone: TZ,
      locale: "es",
      slug,
      organizationId: org!.id,
      businessTypeId: t.rows[0].id,
      ownerName: `Dueño ${who}`,
    });
    const b = browser(server.app);
    expect((await b.signIn(emailOf(who), DEV_PASSWORD)).statusCode).toBe(200);
    return { tenantId, locationId, organizationId: org!.id, owner: { cookie: b.cookie } };
  };
  hotel = await make("hotel", SLUGS[0], "duena", "Hotel Stays Merchant");
  other = await make("hotel", SLUGS[1], "otra", "Otro Hotel Stays");
  salon = await make("salon", SLUGS[2], "salon", "Salón Stays");
  resto = await make("restaurante", SLUGS[3], "resto", "Resto Stays");

  // el plan del hotel permite varios sitios
  const plan = await admin.query(
    "INSERT INTO plans (name, max_conversations_per_month, max_active_staff, max_locations) VALUES ($1, 1000, 10, 3) RETURNING id",
    [`${PREFIX}-plan`],
  );
  await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [hotel.tenantId, plan.rows[0].id]);

  // un usuario del equipo (merchant_staff) en el hotel
  const { user: member } = await auth.api.createUser({ body: { email: emailOf("equipo"), name: "Equipo", password: DEV_PASSWORD } });
  await auth.api.addMember({ body: { userId: member.id, organizationId: hotel.organizationId, role: "member" } });
  const sb = browser(server.app);
  expect((await sb.signIn(emailOf("equipo"), DEV_PASSWORD)).statusCode).toBe(200);
  staffUser = { cookie: sb.cookie };

  const ids = async (b: Biz) => ({
    types: (await admin.query("SELECT id, name FROM services WHERE tenant_id = $1", [b.tenantId])).rows as { id: string; name: string }[],
    rooms: (await admin.query("SELECT id, name FROM resources WHERE tenant_id = $1 AND kind = 'room'", [b.tenantId])).rows as { id: string; name: string }[],
  });
  const h = await ids(hotel);
  for (const s of h.types) type[s.name] = s.id;
  for (const r of h.rooms) room[r.name] = r.id;
  baseServices = h.types.map((s) => s.id);
  basePrices = Object.fromEntries((await admin.query("SELECT id, price FROM services WHERE tenant_id = $1", [hotel.tenantId])).rows.map((r) => [r.id, r.price]));
  baseRooms = h.rooms.map((r) => r.id);
  const o = await ids(other);
  otherType = Object.fromEntries(o.types.map((s) => [s.name, s.id]));
  otherRoom = Object.fromEntries(o.rooms.map((r) => [r.name, r.id]));
});

async function cleanup() {
  const orgs = await authDb.query("SELECT id FROM organization WHERE slug = ANY($1)", [SLUGS]);
  const t = await admin.query("SELECT id FROM tenants WHERE auth_organization_id = ANY($1)", [orgs.rows.map((r) => r.id)]);
  for (const { id } of t.rows) {
    for (const table of [
      "booking_events",
      "booking_resources",
      "bookings",
      "customers",
      "booking_policies",
      "availability_rules",
      "availability_exceptions",
      "service_resources",
      "services",
      "resource_locations",
      "resources",
      "locations",
    ]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  await admin.query("DELETE FROM plans WHERE name = $1", [`${PREFIX}-plan`]);
  await authDb.query("DELETE FROM organization WHERE slug = ANY($1)", [SLUGS]);
  await authDb.query(`DELETE FROM "user" WHERE email = ANY($1)`, [USERS]);
}

afterAll(async () => {
  await cleanup();
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  now = DateTime.fromISO("2026-11-25T12:00", { zone: TZ }).toJSDate();
  email.sent = [];
  const t = hotel.tenantId;
  for (const table of ["booking_events", "booking_resources", "bookings", "customers", "availability_exceptions"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]);
  }
  // lo que crearon las pruebas (habitaciones, tipos, sitios) se va; lo demás vuelve a su estado
  await admin.query("DELETE FROM service_resources WHERE tenant_id = $1 AND (service_id <> ALL($2) OR resource_id <> ALL($3))", [t, baseServices, baseRooms]);
  await admin.query("DELETE FROM resource_locations WHERE tenant_id = $1 AND resource_id <> ALL($2)", [t, baseRooms]);
  await admin.query("DELETE FROM resources WHERE tenant_id = $1 AND id <> ALL($2)", [t, baseRooms]);
  await admin.query("DELETE FROM booking_policies WHERE tenant_id = $1 AND location_id <> $2", [t, hotel.locationId]);
  await admin.query("DELETE FROM services WHERE tenant_id = $1 AND id <> ALL($2)", [t, baseServices]);
  await admin.query("DELETE FROM resource_locations WHERE tenant_id = $1 AND location_id <> $2", [t, hotel.locationId]);
  await admin.query("DELETE FROM locations WHERE tenant_id = $1 AND id <> $2", [t, hotel.locationId]);
  await admin.query("UPDATE resources SET is_active = true WHERE tenant_id = $1", [t]);
  await admin.query("UPDATE resources SET capacity_max = CASE WHEN name LIKE 'Individual%' THEN 1 WHEN name LIKE 'Doble%' THEN 2 ELSE 4 END WHERE tenant_id = $1", [t]);
  await admin.query("UPDATE services SET is_active = true, buffer_after_min = 0 WHERE tenant_id = $1", [t]);
  for (const [id, price] of Object.entries(basePrices)) await admin.query("UPDATE services SET price = $2 WHERE id = $1", [id, price]);
  for (const table of ["booking_events", "booking_resources", "bookings", "customers"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [other.tenantId]);
  }
  await admin.query(
    "UPDATE booking_policies SET check_in_time = '15:00', check_out_time = '11:00', auto_confirm = true WHERE tenant_id = $1 AND service_id IS NULL",
    [t],
  );
});

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
function call(who: Client, method: Method, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  return server.app.inject({
    method,
    url,
    headers: { cookie: who.cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...headers },
    ...(payload !== undefined ? { payload: payload as any } : {}),
  });
}
const get = (url: string, who: Client = hotel.owner) => call(who, "GET", url);
const send = (method: Method, url: string, payload?: unknown, who: Client = hotel.owner) => call(who, method, url, payload);

const customer = (n = 1) => ({ name: `Huésped ${n}`, phone: `+5695555000${n}` });
interface StayOver {
  serviceId?: string;
  checkIn?: string;
  checkOut?: string;
  guests?: number;
  roomId?: string | null;
  [k: string]: unknown;
}
const stayBody = (over: StayOver = {}) => ({
  serviceId: type.Doble,
  checkIn: "2026-12-10",
  checkOut: "2026-12-12",
  guests: 2,
  customer: customer(),
  ...over,
});
async function createStay(over: StayOver = {}, who: Client = hotel.owner) {
  return send("POST", "/api/merchant/stays", stayBody(over), who);
}
async function stayOk(over: StayOver = {}) {
  const res = await createStay(over);
  expect(res.statusCode, res.body).toBe(201);
  return MerchantBooking.parse(res.json());
}
const availability = (q: Record<string, string | number>, who: Client = hotel.owner) =>
  get(`/api/merchant/stay-availability?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}`, who);

describe("habitaciones: configuración", () => {
  it("lista las habitaciones del rubro con su capacidad y tipos", async () => {
    const res = await get("/api/merchant/rooms");
    expect(res.statusCode).toBe(200);
    const rooms = Room.array().parse(res.json());
    expect(rooms).toHaveLength(8);
    const doble = rooms.find((r) => r.name === "Doble 1")!;
    expect(doble).toMatchObject({ capacity: 2, active: true, serviceIds: [type.Doble], locationIds: [hotel.locationId] });
    expect(rooms.find((r) => r.name === "Familiar 1")!.capacity).toBe(4);
  });

  it("crea y modifica habitaciones (capacidad 1 a 20) y avisa al desactivar con estadías", async () => {
    const created = await send("POST", "/api/merchant/rooms", { name: "Suite 1", capacity: 6, serviceIds: [type.Familiar] });
    expect(created.statusCode).toBe(201);
    const suite = Room.parse(created.json());
    expect(suite).toMatchObject({ name: "Suite 1", capacity: 6, active: true, serviceIds: [type.Familiar] });
    expect(await admin.query("SELECT capacity_min, capacity_max, kind FROM resources WHERE id = $1", [suite.id]).then((r) => r.rows[0])).toEqual({
      capacity_min: 1,
      capacity_max: 6,
      kind: "room",
    });

    // cotas de capacidad y campos desconocidos
    for (const capacity of [0, 21, 2.5, "3"]) {
      expect((await send("POST", "/api/merchant/rooms", { name: "X", capacity })).statusCode, String(capacity)).toBe(400);
    }
    expect((await send("POST", "/api/merchant/rooms", { name: "", capacity: 2 })).statusCode).toBe(400);
    expect((await send("POST", "/api/merchant/rooms", { name: "X", capacity: 2, capacityMin: 2 })).statusCode).toBe(400);
    expect((await send("PATCH", `/api/merchant/rooms/${suite.id}`, { capacity: 21 })).statusCode).toBe(400);

    const patched = await send("PATCH", `/api/merchant/rooms/${suite.id}`, { name: "Suite Norte", capacity: 20, serviceIds: [] });
    expect(patched.statusCode).toBe(200);
    expect(RoomPatchResult.parse(patched.json())).toMatchObject({ name: "Suite Norte", capacity: 20, serviceIds: [], futureBookings: 0 });

    // desactivar una con una estadía futura: se permite y se avisa; la estadía sigue
    const stay = await stayOk({ roomId: room["Doble 1"] });
    const off = await send("PATCH", `/api/merchant/rooms/${room["Doble 1"]}`, { active: false });
    expect(off.statusCode).toBe(200);
    expect(RoomPatchResult.parse(off.json())).toMatchObject({ active: false, futureBookings: 1, servicesWithoutRooms: [] });
    expect((await get("/api/merchant/bookings?from=2026-12-01&to=2026-12-31")).json().items[0]).toMatchObject({ id: stay.id, status: "confirmed" });
    // una estadía ya pasada no cuenta como futura
    now = DateTime.fromISO("2026-12-20T12:00", { zone: TZ }).toJSDate();
    expect((await send("PATCH", `/api/merchant/rooms/${room["Doble 1"]}`, { name: "Doble 1" })).json().futureBookings).toBe(0);
  });

  it("un tipo activo que se queda sin habitaciones activas se avisa", async () => {
    for (const n of ["Individual 1"]) await send("PATCH", `/api/merchant/rooms/${room[n]}`, { active: false });
    const last = await send("PATCH", `/api/merchant/rooms/${room["Individual 2"]}`, { active: false });
    expect(last.json().servicesWithoutRooms).toEqual(["Individual"]);
  });

  it("las habitaciones solo sirven a tipos de habitación del sitio donde están (varios sitios)", async () => {
    const site2 = await send("POST", "/api/merchant/locations", { name: "Sede Sur" });
    expect(site2.statusCode, site2.body).toBe(201);
    const loc2: string = site2.json().id;
    const typeSur = await call(hotel.owner, "POST", "/api/merchant/services", { name: "Cabaña", price: 50000, staffIds: [room["Doble 2"]] }, { "x-location-id": loc2 });
    // Doble 2 no está en la sede sur: no puede hacer un tipo de allá
    expect(typeSur.statusCode).toBe(422);
    expect(typeSur.json().reason).toBe("staff_not_found");

    const created = await call(hotel.owner, "POST", "/api/merchant/rooms", { name: "Cabaña 1", capacity: 3, locationIds: [loc2] }, { "x-location-id": loc2 });
    expect(created.statusCode).toBe(201);
    const cabana = Room.parse(created.json());
    expect(cabana.locationIds).toEqual([loc2]);
    const tSur = await call(hotel.owner, "POST", "/api/merchant/services", { name: "Cabaña", price: 50000, staffIds: [cabana.id] }, { "x-location-id": loc2 });
    expect(tSur.statusCode).toBe(201);
    const sur: string = tSur.json().id;

    // desde el sitio principal, la cabaña no puede integrar un tipo (Doble) que no es de su sitio
    const wrong = await send("PATCH", `/api/merchant/rooms/${cabana.id}`, { serviceIds: [type.Doble] });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().reason).toBe("service_not_found");
    // desde su sitio sí, y ve solo los tipos de ese sitio
    const ok = await call(hotel.owner, "PATCH", `/api/merchant/rooms/${cabana.id}`, { serviceIds: [sur] }, { "x-location-id": loc2 });
    expect(ok.statusCode).toBe(200);
    const inSur = Room.array().parse((await call(hotel.owner, "GET", "/api/merchant/rooms", undefined, { "x-location-id": loc2 })).json());
    expect(inSur.find((r) => r.id === cabana.id)!.serviceIds).toEqual([sur]);
    expect(inSur.find((r) => r.id === room["Doble 1"])!.serviceIds).toEqual([]);
    // un tipo del otro hotel es inexistente para este negocio
    const foreign = await send("PATCH", `/api/merchant/rooms/${cabana.id}`, { serviceIds: [otherType.Doble] });
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json().reason).toBe("service_not_found");

    // el calendario lista una fila por habitación con sus sitios y un filtro por sitio
    const cal = StaysCalendar.parse((await get(`/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-07&locationId=${loc2}`)).json());
    expect(cal.rooms.map((r) => r.name)).toEqual(["Cabaña 1"]);
    expect(cal.locations.map((l) => l.id)).toContain(loc2);
    const all = StaysCalendar.parse((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-07")).json());
    expect(all.rooms).toHaveLength(9);
  });

  it("ids de otro negocio: no se encuentran", async () => {
    expect((await send("PATCH", `/api/merchant/rooms/${otherRoom["Doble 1"]}`, { name: "Hackeada" })).statusCode).toBe(404);
    expect((await send("PATCH", "/api/merchant/rooms/no-es-un-uuid", { name: "X" })).statusCode).toBe(404);
    const res = await send("POST", "/api/merchant/rooms", { name: "X", capacity: 2, serviceIds: [otherType.Doble] });
    expect(res.statusCode).toBe(422);
    expect(res.json().reason).toBe("service_not_found");
    const loc = await send("POST", "/api/merchant/rooms", { name: "X", capacity: 2, locationIds: [other.locationId] });
    expect(loc.statusCode).toBe(422);
    expect(loc.json().reason).toBe("location_not_found");
    expect((await admin.query("SELECT name FROM resources WHERE id = $1", [otherRoom["Doble 1"]])).rows[0].name).toBe("Doble 1");
  });

  it("solo merchant_admin escribe habitaciones, desde un origen de confianza y con sesión", async () => {
    expect((await send("POST", "/api/merchant/rooms", { name: "X", capacity: 2 }, staffUser)).statusCode).toBe(403);
    expect((await send("PATCH", `/api/merchant/rooms/${room["Doble 1"]}`, { name: "X" }, staffUser)).statusCode).toBe(403);
    expect((await get("/api/merchant/rooms", staffUser)).statusCode).toBe(200);
    const bad = await server.app.inject({
      method: "POST",
      url: "/api/merchant/rooms",
      headers: { cookie: hotel.owner.cookie, origin: "https://malicioso.example" },
      payload: { name: "X", capacity: 2 },
    });
    expect(bad.statusCode).toBe(403);
    expect((await server.app.inject({ method: "GET", url: "/api/merchant/rooms" })).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: "/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-02" })).statusCode).toBe(401);
  });
});

describe("el modelo de reserva del negocio decide qué endpoints aplican", () => {
  it("habitaciones: 409 wrong_booking_model en salones y restaurantes", async () => {
    for (const b of [salon, resto]) {
      for (const [method, url, payload] of [
        ["GET", "/api/merchant/rooms"],
        ["POST", "/api/merchant/rooms", { name: "X", capacity: 2 }],
        ["PATCH", `/api/merchant/rooms/${room["Doble 1"]}`, { name: "X" }],
        ["GET", "/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-07"],
        ["GET", `/api/merchant/stay-availability?serviceId=${type.Doble}&checkIn=2026-12-10&checkOut=2026-12-12`],
        ["POST", "/api/merchant/stays", stayBody()],
        ["POST", `/api/merchant/stays/${room["Doble 1"]}/reschedule`, { checkIn: "2026-12-10", checkOut: "2026-12-12" }],
      ] as [Method, string, unknown?][]) {
        const res = await send(method, url, payload, b.owner);
        expect(res.statusCode, `${method} ${url}`).toBe(409);
        expect(res.json().reason).toBe("wrong_booking_model");
      }
    }
  });

  it("equipo, mesas, agenda, horas y reservas por hora: 409 claro en un hotel", async () => {
    const calls: [Method, string, unknown?][] = [
      ["GET", "/api/merchant/staff"],
      ["POST", "/api/merchant/staff", { name: "Alguien" }],
      ["PATCH", `/api/merchant/staff/${room["Doble 1"]}`, { name: "X" }],
      ["PUT", `/api/merchant/staff/${room["Doble 1"]}/schedule`, { schedule: null }],
      ["GET", "/api/merchant/tables"],
      ["POST", "/api/merchant/tables", { name: "Mesa", capacityMax: 4 }],
      ["PATCH", `/api/merchant/tables/${room["Doble 1"]}`, { name: "X" }],
      ["GET", "/api/merchant/agenda?date=2026-12-10"],
      ["GET", `/api/merchant/availability?serviceId=${type.Doble}&date=2026-12-10`],
      ["POST", "/api/merchant/bookings", { serviceId: type.Doble, date: "2026-12-10", time: "10:00", customer: customer() }],
      ["POST", `/api/merchant/bookings/${room["Doble 1"]}/reschedule`, { date: "2026-12-10", time: "10:00" }],
    ];
    for (const [method, url, payload] of calls) {
      const res = await send(method, url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(409);
      expect(res.json()).toMatchObject({ error: "conflict", reason: "wrong_booking_model" });
    }
    // y el equipo sigue sin existir sin romper los otros rubros
    expect((await get("/api/merchant/staff", salon.owner)).statusCode).toBe(200);
    expect((await get("/api/merchant/agenda?date=2026-12-10", salon.owner)).statusCode).toBe(200);
  });

  it("GET /api/merchant/business devuelve el modelo stay", async () => {
    const res = await get("/api/merchant/business");
    expect(res.json().businessType).toMatchObject({ key: "hotel", bookingModel: "stay" });
    expect((await get("/api/merchant/readiness")).statusCode).toBe(200);
  });
});

describe("tipos de habitación (servicios) y horas de entrada y salida", () => {
  it("lista los tipos con precio por noche y noches mínimas y máximas", async () => {
    const list = Service.array().parse((await get("/api/merchant/services")).json());
    expect(list.map((s) => s.name).sort()).toEqual(["Doble", "Familiar", "Individual"]);
    expect(list.find((s) => s.name === "Individual")).toMatchObject({ price: 40000, minNights: 1, maxNights: 30, durationMin: 1440 });
    expect(list.find((s) => s.name === "Doble")!.staffIds).toHaveLength(4);
  });

  it("crea y modifica un tipo; la duración la fija el servidor (1440) pase lo que pase", async () => {
    const body = { name: "Suite", description: "Con vista.", price: 150000, minNights: 2, maxNights: 7, staffIds: [room["Familiar 1"]] };
    const created = await send("POST", "/api/merchant/services", body); // sin durationMin
    expect(created.statusCode, created.body).toBe(201);
    const suite = Service.parse(created.json());
    expect(suite).toMatchObject({ name: "Suite", price: 150000, minNights: 2, maxNights: 7, durationMin: 1440, description: "Con vista." });

    for (const durationMin of [30, 5000, -1, "abc"]) {
      const r = await send("POST", "/api/merchant/services", { ...body, name: `Suite ${durationMin}`, durationMin });
      expect(r.statusCode, String(durationMin)).toBe(201);
      expect(r.json().durationMin).toBe(1440);
    }
    const patched = await send("PATCH", `/api/merchant/services/${suite.id}`, { price: 160000, maxNights: 10, durationMin: 45 });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ price: 160000, minNights: 2, maxNights: 10, durationMin: 1440 });
    expect((await admin.query("SELECT duration_min, min_nights FROM services WHERE id = $1", [suite.id])).rows[0]).toEqual({ duration_min: 1440, min_nights: 2 });

    // noches: mínimo mayor que el máximo, fuera de 1..60
    expect((await send("POST", "/api/merchant/services", { ...body, name: "Mala", minNights: 5, maxNights: 2 })).statusCode).toBe(400);
    expect((await send("POST", "/api/merchant/services", { ...body, name: "Mala", minNights: 0 })).statusCode).toBe(400);
    expect((await send("PATCH", `/api/merchant/services/${suite.id}`, { maxNights: 61 })).statusCode).toBe(400);
  });

  it("la limpieza no puede pasar del hueco entre la salida y la entrada (buffer_too_long)", async () => {
    // con entrada 13:00 y salida 11:00 el hueco es de 120 min
    await admin.query("UPDATE booking_policies SET check_in_time = '13:00' WHERE tenant_id = $1 AND service_id IS NULL", [hotel.tenantId]);
    const base = { name: "Limpia", price: 1000, staffIds: [room["Doble 1"]] };
    const long = await send("POST", "/api/merchant/services", { ...base, bufferAfterMin: 121 });
    expect(long.statusCode).toBe(422);
    expect(long.json()).toMatchObject({ reason: "buffer_too_long", details: { maxBufferMin: 120 } });
    expect((await send("POST", "/api/merchant/services", { ...base, bufferAfterMin: 120 })).statusCode).toBe(201);
    const patch = await send("PATCH", `/api/merchant/services/${type.Doble}`, { bufferAfterMin: 200 });
    expect(patch.statusCode).toBe(422);
    expect(patch.json().reason).toBe("buffer_too_long");
    // el contrato también topa la limpieza (240 min)
    expect((await send("POST", "/api/merchant/services", { ...base, name: "Otra", bufferAfterMin: 241 })).statusCode).toBe(400);
  });

  it("las habitaciones del tipo se validan por RLS: mesas, profesionales y ajenas no sirven", async () => {
    const tableId = (await admin.query("SELECT id FROM resources WHERE tenant_id = $1 AND kind = 'table' LIMIT 1", [resto.tenantId])).rows[0].id;
    const staffId = (await admin.query("SELECT id FROM resources WHERE tenant_id = $1 AND kind = 'staff' LIMIT 1", [salon.tenantId])).rows[0].id;
    for (const id of [tableId, staffId, otherRoom["Doble 1"], "00000000-0000-4000-8000-000000000001"]) {
      const res = await send("POST", "/api/merchant/services", { name: "X", price: 1, staffIds: [id] });
      expect(res.statusCode, id).toBe(422);
      expect(res.json().reason).toBe("staff_not_found");
    }
    expect((await send("PATCH", `/api/merchant/services/${type.Doble}`, { staffIds: [otherRoom["Doble 1"]] })).json().reason).toBe("staff_not_found");
    // un tipo activo sin habitaciones no existe
    const none = await send("POST", "/api/merchant/services", { name: "Sin cuartos", price: 1, staffIds: [] });
    expect(none.json().reason).toBe("service_needs_staff");
    // los servicios de otro negocio no se modifican
    expect((await send("PATCH", `/api/merchant/services/${otherType.Doble}`, { price: 1 })).statusCode).toBe(404);
  });

  it("las horas de entrada y salida son del sitio: se leen, se cambian (solo admin) y se validan", async () => {
    const p = Policies.parse((await get("/api/merchant/policies")).json());
    expect(p).toMatchObject({ checkInTime: "15:00", checkOutTime: "11:00" });
    const put = await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "16:00", checkOutTime: "10:00" });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ checkInTime: "16:00", checkOutTime: "10:00" });
    expect((await availability({ serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 })).json()).toMatchObject({
      checkInTime: "16:00",
      checkOutTime: "10:00",
    });
    // salida no antes que la entrada, 00:00 y formato
    expect((await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "10:00", checkOutTime: "10:00" })).statusCode).toBe(400);
    expect((await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "00:00" })).statusCode).toBe(400);
    expect((await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "25:00" })).statusCode).toBe(400);
    // el equipo no cambia políticas
    expect((await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "17:00" }, staffUser)).statusCode).toBe(403);
    expect((await send("POST", "/api/merchant/services", { name: "X", price: 1, staffIds: [room["Doble 1"]] }, staffUser)).statusCode).toBe(403);
    // limpieza más larga que el nuevo hueco: no se deja
    await send("PATCH", `/api/merchant/services/${type.Doble}`, { bufferAfterMin: 90 });
    const tight = await send("PUT", "/api/merchant/policies", { ...p, checkInTime: "12:00", checkOutTime: "11:00" });
    expect(tight.statusCode).toBe(422);
    expect(tight.json().reason).toBe("buffer_too_long");
  });
});

describe("disponibilidad de habitaciones", () => {
  const q = (over: Record<string, string | number> = {}) => ({ serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, ...over });

  it("habitaciones libres, noches, precio y total que calcula el servidor", async () => {
    const res = await availability(q());
    expect(res.statusCode).toBe(200);
    const a = StayAvailability.parse(res.json());
    expect(a.rooms.map((r) => r.name)).toEqual(["Doble 1", "Doble 2", "Doble 3", "Doble 4"]);
    expect(a.rooms[0]).toMatchObject({ id: room["Doble 1"], capacityMax: 2 });
    expect(a).toMatchObject({ nights: 2, unitPrice: 60000, totalPrice: 120000, currency: "CLP", checkInTime: "15:00", checkOutTime: "11:00" });
    expect(a.reason).toBeUndefined();
    // una habitación concreta
    expect(StayAvailability.parse((await availability(q({ roomId: room["Doble 3"] }))).json()).rooms.map((r) => r.name)).toEqual(["Doble 3"]);
  });

  it("explica por qué no hay lugar y propone otras entradas", async () => {
    // noches mínimas y máximas
    const ind = type.Individual;
    expect((await availability(q({ serviceId: ind, guests: 1, checkIn: "2026-12-01", checkOut: "2027-01-05" }))).json()).toMatchObject({ reason: "max_nights", rooms: [] });
    // el grupo no cabe
    expect((await availability(q({ guests: 3 }))).json()).toMatchObject({ reason: "party_too_large", rooms: [] });
    // todo ocupado: alternativas con las mismas noches
    for (const n of [1, 2, 3, 4]) await stayOk({ roomId: room[`Doble ${n}`], customer: customer(n) });
    const full = StayAvailability.parse((await availability(q())).json());
    expect(full).toMatchObject({ rooms: [], reason: "fully_booked", nights: 2 });
    expect(full.alternatives.length).toBeGreaterThan(0);
    expect(full.alternatives[0]).toEqual({ checkIn: "2026-12-12", checkOut: "2026-12-14", nights: 2 });
    // una estadía por ocho meses ya no está dentro del plazo de reserva del hotel? el equipo no tiene tope: sigue libre
    expect(StayAvailability.parse((await availability(q({ checkIn: "2027-06-01", checkOut: "2027-06-03" }))).json()).rooms).toHaveLength(4);
  });

  it("con bookingId las noches de esa estadía cuentan como libres", async () => {
    const stays = [];
    for (const n of [1, 2, 3, 4]) stays.push(await stayOk({ roomId: room[`Doble ${n}`], customer: customer(n) }));
    expect((await availability(q())).json().rooms).toEqual([]);
    const own = (await availability(q({ bookingId: stays[2].id }))).json();
    expect(own.rooms.map((r: { name: string }) => r.name)).toEqual(["Doble 3"]);
    // la estadía de otro negocio: no existe
    expect((await availability(q({ bookingId: "00000000-0000-4000-8000-000000000009" }))).statusCode).toBe(404);
  });

  it("entradas inválidas son 400 y los ids ajenos 404; sin sesión 401", async () => {
    expect((await availability(q({ checkOut: "2026-12-10" }))).statusCode).toBe(400);
    expect((await availability(q({ checkOut: "2026-12-09" }))).statusCode).toBe(400);
    expect((await availability(q({ checkOut: "2027-03-01" }))).statusCode).toBe(400); // más de 60 noches
    expect((await availability(q({ guests: 0 }))).statusCode).toBe(400);
    expect((await availability(q({ guests: 21 }))).statusCode).toBe(400);
    expect((await availability(q({ checkIn: "2026-02-30" }))).statusCode).toBe(400);
    expect((await availability(q({ precio: 1 }))).statusCode).toBe(400);
    expect((await availability(q({ serviceId: "x" }))).statusCode).toBe(400);
    const foreign = await availability(q({ serviceId: otherType.Doble }));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().reason).toBe("service_not_found");
    expect((await server.app.inject({ method: "GET", url: "/api/merchant/stay-availability" })).statusCode).toBe(401);
  });
});

describe("estadías: crear, mover, cancelar", () => {
  it("crea una estadía confirmada con noches, precio y total del servidor, y avisa al cliente", async () => {
    const res = await createStay({ customer: { name: "Ana Pérez", email: "ana@example.com" }, notes: "Llega tarde" });
    expect(res.statusCode, res.body).toBe(201);
    const b = MerchantBooking.parse(res.json());
    expect(b).toMatchObject({
      status: "confirmed",
      source: "staff",
      date: "2026-12-10",
      endDate: "2026-12-12",
      time: "15:00",
      endTime: "11:00",
      nights: 2,
      unitPrice: 60000,
      totalPrice: 120000,
      partySize: 2,
      notes: "Llega tarde",
      service: { id: type.Doble },
      staff: { name: "Doble 1" },
      customer: { name: "Ana Pérez", email: "ana@example.com" },
    });
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0].to).toBe("ana@example.com");
    expect(email.sent[0].text).toContain("2 noches");
    expect(email.sent[0].text).toContain("Total: $120.000 ($60.000 por noche)");
    // el cambio de precio del tipo después no toca la estadía hecha (precio congelado)
    await send("PATCH", `/api/merchant/services/${type.Doble}`, { price: 99000 });
    const [again] = BookingList.parse((await get("/api/merchant/bookings?from=2026-12-01&to=2026-12-31")).json()).items;
    expect(again).toMatchObject({ unitPrice: 60000, totalPrice: 120000 });
    // un cliente existente por id: se le avisa a su email
    const byId = await createStay({ roomId: room["Doble 2"], customer: { id: b.customer!.id } });
    expect(byId.statusCode).toBe(201);
    expect(email.sent.map((m) => m.to)).toEqual(["ana@example.com", "ana@example.com"]);
    // sin email, no hay aviso
    expect((await createStay({ roomId: room["Doble 3"], customer: customer(7) })).statusCode).toBe(201);
    expect(email.sent).toHaveLength(2);
  });

  it("el cliente no manda el precio: se rechaza todo campo desconocido", async () => {
    for (const extra of [{ price: 1 }, { totalPrice: 1 }, { unitPrice: 1 }, { nights: 1 }, { status: "completed" }]) {
      expect((await createStay(extra)).statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect((await send("POST", "/api/merchant/stays", { ...stayBody(), customer: { name: "A", phone: "+56911112222", extra: 1 } })).statusCode).toBe(400);
    expect((await send("POST", `/api/merchant/stays/${(await stayOk()).id}/reschedule`, { checkIn: "2026-12-14", checkOut: "2026-12-16", totalPrice: 1 })).statusCode).toBe(400);
    expect((await admin.query("SELECT count(*)::int AS n FROM bookings WHERE tenant_id = $1", [hotel.tenantId])).rows[0].n).toBe(1);
  });

  it("valida fechas, huéspedes y cliente", async () => {
    expect((await createStay({ checkOut: "2026-12-10" })).statusCode).toBe(400);
    expect((await createStay({ checkOut: "2027-03-01" })).statusCode).toBe(400);
    expect((await createStay({ guests: 0 })).statusCode).toBe(400);
    expect((await createStay({ guests: 21 })).statusCode).toBe(400);
    expect((await createStay({ checkIn: "2026-13-01" })).statusCode).toBe(400);
    expect((await createStay({ customer: { name: "", phone: "+56911112222" } })).statusCode).toBe(400);
    expect((await createStay({ customer: { name: "A" } })).statusCode).toBe(400);
    const badPhone = await createStay({ customer: { name: "A", phone: "123" } });
    expect(badPhone.statusCode).toBe(422);
    expect(badPhone.json().reason).toBe("invalid_customer");
    // un cliente de otro negocio no existe aquí
    const foreignCustomer = (await admin.query("INSERT INTO customers (tenant_id, name, phone_e164) VALUES ($1, 'Ajeno', '+56977770001') RETURNING id", [other.tenantId])).rows[0].id;
    const res = await createStay({ customer: { id: foreignCustomer } });
    expect(res.statusCode).toBe(422);
    expect(res.json().reason).toBe("invalid_customer");
  });

  it("reglas de noches, grupo, pasado y habitación", async () => {
    await send("POST", "/api/merchant/services", { name: "Suite", price: 100000, minNights: 2, maxNights: 7, staffIds: [room["Familiar 1"]] });
    const suite = (await admin.query("SELECT id FROM services WHERE tenant_id = $1 AND name = 'Suite'", [hotel.tenantId])).rows[0].id;
    const rule = async (over: StayOver) => {
      const r = await createStay({ serviceId: suite, guests: 2, ...over });
      return [r.statusCode, r.json().reason];
    };
    expect(await rule({ checkOut: "2026-12-11" })).toEqual([422, "min_nights"]);
    expect(await rule({ checkOut: "2026-12-18" })).toEqual([422, "max_nights"]);
    expect(await rule({ guests: 5 })).toEqual([422, "party_too_large"]);
    expect(await rule({ checkIn: "2026-11-24", checkOut: "2026-11-27" })).toEqual([422, "in_past"]);
    // una habitación que no hace este tipo, o que no es de este negocio
    expect(await rule({ serviceId: type.Doble, roomId: room["Familiar 1"] })).toEqual([422, "staff_not_found"]);
    expect(await rule({ serviceId: type.Doble, roomId: otherRoom["Doble 1"] })).toEqual([422, "staff_not_found"]);
    // la habitación elegida no tiene capacidad para el grupo
    expect(await rule({ serviceId: type.Individual, roomId: room["Individual 1"], guests: 2 })).toEqual([422, "party_too_large"]);
    // hoy se puede, aunque la hora de entrada ya haya pasado
    expect((await createStay({ checkIn: "2026-11-25", checkOut: "2026-11-26" })).statusCode).toBe(201);
    // un tipo de otro negocio no existe; un tipo que no es de habitación tampoco sirve
    const foreign = await createStay({ serviceId: otherType.Doble });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().reason).toBe("service_not_found");
    const salonService = (await admin.query("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [salon.tenantId])).rows[0].id;
    expect((await createStay({ serviceId: salonService })).statusCode).toBe(404);
    // un cierre del local en esas fechas
    expect((await send("POST", "/api/merchant/closures", { from: "2026-12-20", to: "2026-12-22" })).statusCode).toBe(201);
    const closed = await createStay({ checkIn: "2026-12-21", checkOut: "2026-12-22" });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().reason).toBe("closed");
  });

  it("choques: ocupada es 409, y la salida deja libre el día para la siguiente entrada", async () => {
    const a = await stayOk({ roomId: room["Doble 1"] });
    const taken = await createStay({ roomId: room["Doble 1"], checkIn: "2026-12-11", checkOut: "2026-12-13", customer: customer(2) });
    expect(taken.statusCode).toBe(409);
    expect(["slot_unavailable", "slot_taken"]).toContain(taken.json().reason);
    // sin elegir habitación, va a otra
    const other1 = await stayOk({ customer: customer(3) });
    expect(other1.staff!.name).toBe("Doble 2");
    // entra el día que sale el anterior
    const next = await stayOk({ roomId: room["Doble 1"], checkIn: "2026-12-12", checkOut: "2026-12-14", customer: customer(4) });
    expect(next.staff!.name).toBe("Doble 1");
    expect(a.endDate).toBe(next.date);
  });

  it("dos altas a la vez sobre la misma habitación y fechas: gana una sola", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => createStay({ roomId: room["Doble 4"], customer: customer(n) })),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409, 409]);
    for (const r of results.filter((x) => x.statusCode === 409)) expect(["slot_unavailable", "slot_taken"]).toContain(r.json().reason);
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM bookings WHERE tenant_id = $1 AND status = 'confirmed'", [hotel.tenantId]);
    expect(rows[0].n).toBe(1);
  });

  it("mover una estadía: conserva el precio, libera las noches viejas y avisa", async () => {
    const a = await stayOk({ roomId: room["Doble 1"], customer: { name: "Ana", email: "ana@example.com" } });
    email.sent = [];
    await send("PATCH", `/api/merchant/services/${type.Doble}`, { price: 99000 });
    const moved = await send("POST", `/api/merchant/stays/${a.id}/reschedule`, { checkIn: "2026-12-11", checkOut: "2026-12-14", roomId: room["Doble 2"] });
    expect(moved.statusCode, moved.body).toBe(200);
    const m = MerchantBooking.parse(moved.json());
    expect(m).toMatchObject({ id: expect.not.stringMatching(a.id), date: "2026-12-11", endDate: "2026-12-14", nights: 3, unitPrice: 60000, totalPrice: 180000, status: "confirmed", staff: { name: "Doble 2" }, partySize: 2 });
    expect((await admin.query("SELECT status FROM bookings WHERE id = $1", [a.id])).rows[0].status).toBe("cancelled");
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0].subject).toMatch(/movida|cambi|reprogram/i);
    // Doble 1 volvió a estar libre
    expect((await availability({ serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, roomId: room["Doble 1"] })).json().rooms).toHaveLength(1);
    // sobre una ocupada: 409 y nada cambia
    const b = await stayOk({ roomId: room["Doble 3"], customer: customer(5) });
    const clash = await send("POST", `/api/merchant/stays/${b.id}/reschedule`, { checkIn: "2026-12-12", checkOut: "2026-12-13", roomId: room["Doble 2"] });
    expect(clash.statusCode).toBe(409);
    expect((await admin.query("SELECT status FROM bookings WHERE id = $1", [b.id])).rows[0].status).toBe("confirmed");
    // mover a fechas que rompen el mínimo de noches del tipo
    const nights = await send("POST", `/api/merchant/stays/${b.id}/reschedule`, { checkIn: "2026-12-10", checkOut: "2027-03-01" });
    expect(nights.statusCode).toBe(400); // más de 60 noches: lo frena el contrato
    // el mismo cambio de huéspedes
    const g = await send("POST", `/api/merchant/stays/${b.id}/reschedule`, { checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 5 });
    expect(g.statusCode).toBe(422);
    expect(g.json().reason).toBe("party_too_large");
  });

  it("mover: ids ajenos, canceladas y ajustes inválidos", async () => {
    const a = await stayOk();
    const payload = { checkIn: "2026-12-20", checkOut: "2026-12-22" };
    expect((await send("POST", "/api/merchant/stays/00000000-0000-4000-8000-000000000009/reschedule", payload)).statusCode).toBe(404);
    expect((await send("POST", "/api/merchant/stays/xyz/reschedule", payload)).statusCode).toBe(404);
    const foreignStay = await send("POST", "/api/merchant/stays", stayBody({ serviceId: otherType.Doble }), other.owner);
    expect(foreignStay.statusCode, foreignStay.body).toBe(201);
    expect((await send("POST", `/api/merchant/stays/${foreignStay.json().id}/reschedule`, payload)).statusCode).toBe(404);
    await send("POST", `/api/merchant/bookings/${a.id}/cancel`, {});
    const cancelled = await send("POST", `/api/merchant/stays/${a.id}/reschedule`, payload);
    expect(cancelled.statusCode).toBe(409);
    expect(cancelled.json().reason).toBe("booking_not_allowed");
    expect((await send("POST", `/api/merchant/stays/${a.id}/reschedule`, { checkIn: "2026-12-22", checkOut: "2026-12-22" })).statusCode).toBe(400);
  });

  it("cancelar libera la habitación y avisa; confirmar una pendiente y los estados", async () => {
    const a = await stayOk({ roomId: room["Doble 1"], customer: { name: "Ana", email: "ana@example.com" } });
    email.sent = [];
    const cancel = await send("POST", `/api/merchant/bookings/${a.id}/cancel`, { reason: "El huésped no viaja" });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe("cancelled");
    expect(email.sent[0].subject).toContain("Reserva cancelada");
    expect(StayAvailabilityRooms(await availability({ serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2, roomId: room["Doble 1"] }))).toEqual(["Doble 1"]);
    // se puede volver a reservar la misma habitación
    expect((await createStay({ roomId: room["Doble 1"], customer: customer(2) })).statusCode).toBe(201);
    // una pendiente se confirma
    await admin.query("UPDATE booking_policies SET auto_confirm = false WHERE tenant_id = $1", [hotel.tenantId]);
    const svc = new BookingService(app, () => now);
    const ctx = { tenantId: hotel.tenantId, locationId: hotel.locationId, verifiedPhone: "+56944440003", channel: "whatsapp" as const };
    const held = await svc.holdStay(ctx, { serviceId: type.Doble, checkIn: "2026-12-20", checkOut: "2026-12-22", guests: 2, customerName: "Pía" });
    if (!held.ok) throw new Error(held.reason);
    const pending = await svc.confirmBooking(ctx, held.booking.id);
    if (!pending.ok) throw new Error(pending.reason);
    expect(pending.booking.status).toBe("pending");
    expect((await send("POST", `/api/merchant/bookings/${pending.booking.id}/confirm`)).json().status).toBe("confirmed");
    // cancelar una cancelada
    expect((await send("POST", `/api/merchant/bookings/${a.id}/cancel`, {})).json().reason).toBe("booking_not_allowed");
  });

  it("estados: atendida solo después de la salida; no vino, desde la entrada", async () => {
    const s = await stayOk({ checkIn: "2026-11-25", checkOut: "2026-11-28", roomId: room["Doble 1"] });
    const status = (id: string, value: string) => send("POST", `/api/merchant/bookings/${id}/status`, { status: value });
    // antes de la entrada (12:00 < 15:00): nada
    expect((await status(s.id, "completed")).json().reason).toBe("booking_not_allowed");
    expect((await status(s.id, "no_show")).json().reason).toBe("booking_not_allowed");
    // en curso: no vino sí (si se pidió), atendida todavía no
    now = DateTime.fromISO("2026-11-26T12:00", { zone: TZ }).toJSDate();
    expect((await status(s.id, "completed")).json().reason).toBe("booking_not_allowed");
    // después de la salida
    now = DateTime.fromISO("2026-11-28T12:00", { zone: TZ }).toJSDate();
    const done = await status(s.id, "completed");
    expect(done.statusCode).toBe(200);
    expect(done.json().status).toBe("completed");
    const t = await stayOk({ checkIn: "2026-11-29", checkOut: "2026-11-30", roomId: room["Doble 2"] });
    now = DateTime.fromISO("2026-11-29T16:00", { zone: TZ }).toJSDate();
    expect((await status(t.id, "no_show")).json().status).toBe("no_show");
    expect((await status("00000000-0000-4000-8000-000000000009", "completed")).statusCode).toBe(404);
  });

  it("el equipo (merchant_staff) crea, mueve y cancela, y no cambia la configuración", async () => {
    const created = await createStay({ roomId: room["Doble 1"] }, staffUser);
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id;
    expect((await send("POST", `/api/merchant/stays/${id}/reschedule`, { checkIn: "2026-12-14", checkOut: "2026-12-15" }, staffUser)).statusCode).toBe(200);
    const [live] = (await get("/api/merchant/bookings?from=2026-12-01&to=2026-12-31", staffUser)).json().items.filter((b: { status: string }) => b.status === "confirmed");
    expect((await send("POST", `/api/merchant/bookings/${live.id}/cancel`, {}, staffUser)).statusCode).toBe(200);
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-31", staffUser)).statusCode).toBe(200);
    expect((await availability({ serviceId: type.Doble, checkIn: "2026-12-10", checkOut: "2026-12-12", guests: 2 }, staffUser)).statusCode).toBe(200);
    // origen no confiable y sin sesión
    const bad = await server.app.inject({ method: "POST", url: "/api/merchant/stays", headers: { cookie: staffUser.cookie, origin: "https://malicioso.example" }, payload: stayBody() });
    expect(bad.statusCode).toBe(403);
    expect((await server.app.inject({ method: "POST", url: "/api/merchant/stays", headers: { origin: ORIGIN }, payload: stayBody() })).statusCode).toBe(401);
  });
});

function StayAvailabilityRooms(res: { json(): unknown }): string[] {
  return StayAvailability.parse(res.json()).rooms.map((r) => r.name);
}

describe("calendario y listas", () => {
  async function seedStays() {
    const A = await stayOk({ roomId: room["Doble 1"], checkIn: "2026-12-01", checkOut: "2026-12-05", customer: { name: "Ana", phone: "+56911110001" } });
    const B = await stayOk({ roomId: room["Doble 1"], checkIn: "2026-12-05", checkOut: "2026-12-07", customer: customer(2) });
    const C = await stayOk({ roomId: room["Doble 2"], checkIn: "2026-12-10", checkOut: "2026-12-12", customer: customer(3) });
    const D = await stayOk({ roomId: room["Doble 3"], checkIn: "2026-12-04", checkOut: "2026-12-06", customer: customer(4) });
    await send("POST", `/api/merchant/bookings/${D.id}/cancel`, {});
    const E = await stayOk({ roomId: room["Doble 4"], checkIn: "2026-12-04", checkOut: "2026-12-06", customer: customer(5) });
    await admin.query("UPDATE bookings SET status = 'hold', hold_expires_at = $2 WHERE id = $1", [E.id, new Date(now.getTime() - 3_600_000)]);
    const F = await stayOk({ roomId: room["Familiar 1"], checkIn: "2026-11-30", checkOut: "2026-12-03", guests: 3, serviceId: type.Familiar, customer: customer(6) });
    const calendar = async (from: string, to: string, extra = "") =>
      StaysCalendar.parse((await get(`/api/merchant/stays/calendar?from=${from}&to=${to}${extra}`)).json());
    return { A, B, C, D, E, F, calendar };
  }

  it("una estadía larga cruza la ventana, la que empezó antes aparece y la salida deja libre el día", async () => {
    const { A, B, C, D, E, F, calendar } = await seedStays();
    const cal = await calendar("2026-12-03", "2026-12-08");
    expect(cal).toMatchObject({ timezone: TZ, from: "2026-12-03", to: "2026-12-08" });
    const ids = cal.bookings.map((b) => b.id);
    // A empezó antes de la ventana; B empieza el día que A sale; F sale el primer día de la ventana
    expect(ids).toEqual(expect.arrayContaining([A.id, B.id, F.id]));
    expect(ids).not.toContain(C.id); // empieza después
    expect(ids).not.toContain(D.id); // cancelada
    expect(ids).not.toContain(E.id); // apartado vencido
    const a = cal.bookings.find((b) => b.id === A.id)!;
    expect(a).toEqual({
      id: A.id,
      roomId: room["Doble 1"],
      serviceId: type.Doble,
      serviceName: "Doble",
      checkIn: "2026-12-01",
      checkOut: "2026-12-05",
      nights: 4,
      guests: 2,
      status: "confirmed",
      source: "staff",
      customerName: "Ana",
      guestName: null,
      totalPrice: 240000,
      currency: "CLP",
      locationId: hotel.locationId,
      locationName: expect.any(String),
      conversationId: null,
    });
    // la salida de A y la entrada de B son el mismo día en la misma habitación
    expect(cal.bookings.find((b) => b.id === B.id)!.checkIn).toBe(a.checkOut);
    // una fila por habitación, también las que no tienen estadías
    expect(cal.rooms).toHaveLength(8);
    expect(cal.rooms.find((r) => r.id === room["Doble 4"])).toMatchObject({ name: "Doble 4", capacityMax: 2, active: true, locationIds: [hotel.locationId], serviceIds: [type.Doble] });
    // una ventana de una noche exacta
    const night = await calendar("2026-12-05", "2026-12-05");
    expect(night.bookings.map((b) => b.id).sort()).toEqual([A.id, B.id].sort()); // A sale ese día, B entra
  });

  it("habitaciones inactivas: solo si tienen estadías en la ventana", async () => {
    const { A, calendar } = await seedStays();
    await send("PATCH", `/api/merchant/rooms/${room["Doble 1"]}`, { active: false });
    await send("PATCH", `/api/merchant/rooms/${room["Doble 4"]}`, { active: false });
    const inWindow = await calendar("2026-12-03", "2026-12-08");
    expect(inWindow.rooms.find((r) => r.id === room["Doble 1"])).toMatchObject({ active: false });
    expect(inWindow.rooms.find((r) => r.id === room["Doble 4"])).toBeUndefined(); // sin estadías (la suya venció)
    const outside = await calendar("2026-12-20", "2026-12-25");
    expect(outside.rooms.find((r) => r.id === room["Doble 1"])).toBeUndefined();
    expect(outside.bookings).toEqual([]);
    expect(A.id).toBeTruthy();
  });

  it("ventana de hasta 62 días, fechas válidas, sitio del negocio", async () => {
    await seedStays();
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2027-01-31")).statusCode).toBe(200); // 61 días de diferencia
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2027-02-01")).statusCode).toBe(200); // 62 días
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2027-02-02")).statusCode).toBe(400); // 63 días
    expect((await get("/api/merchant/stays/calendar?from=2026-12-05&to=2026-12-01")).statusCode).toBe(400);
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01")).statusCode).toBe(400);
    expect((await get("/api/merchant/stays/calendar?from=2026-02-30&to=2026-03-02")).statusCode).toBe(400);
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-02&otro=1")).statusCode).toBe(400);
    expect((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-02&locationId=no")).statusCode).toBe(400);
    const unknown = await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-02&locationId=00000000-0000-4000-8000-000000000009");
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().reason).toBe("location_not_found");
    const foreignSite = await get(`/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-02&locationId=${other.locationId}`);
    expect(foreignSite.statusCode).toBe(404);
  });

  it("filtro por sitio: solo las estadías de ese sitio", async () => {
    const { A, calendar } = await seedStays();
    const site2 = (await send("POST", "/api/merchant/locations", { name: "Sede Sur" })).json().id as string;
    const mine = await calendar("2026-12-01", "2026-12-08", `&locationId=${hotel.locationId}`);
    expect(mine.bookings.map((b) => b.id)).toContain(A.id);
    const sur = await calendar("2026-12-01", "2026-12-08", `&locationId=${site2}`);
    expect(sur.bookings).toEqual([]);
    expect(sur.rooms).toEqual([]);
    expect((await calendar("2026-12-01", "2026-12-08")).locations.map((l) => l.id)).toContain(site2);
  });

  it("GET /bookings en un hotel filtra por solapamiento con el rango", async () => {
    const { A, B, C, calendar } = await seedStays();
    const list = async (from: string, to: string) =>
      BookingList.parse((await get(`/api/merchant/bookings?from=${from}&to=${to}`)).json()).items.map((b) => b.id);
    // A empezó el 1 y sigue el 3 y el 4; B empieza el 5 (después del rango)
    const mid = await list("2026-12-03", "2026-12-04");
    expect(mid).toContain(A.id);
    expect(mid).not.toContain(B.id);
    // el día de salida de C
    expect(await list("2026-12-12", "2026-12-12")).toEqual([C.id]);
    // el día siguiente a la salida ya no
    expect(await list("2026-12-13", "2026-12-13")).toEqual([]);
    // sin apartados vencidos ni (por defecto) nada que no sean reservas; canceladas sí salen
    const all = BookingList.parse((await get("/api/merchant/bookings?from=2026-12-01&to=2026-12-31")).json()).items;
    expect(all.some((b) => b.status === "expired")).toBe(false);
    // rango máximo de 62 días como siempre
    expect((await get("/api/merchant/bookings?from=2026-12-01&to=2027-02-05")).statusCode).toBe(400);
    expect(calendar).toBeTypeOf("function");
  });

  it("las demás rutas de lectura funcionan en un hotel", async () => {
    const { A } = await seedStays();
    const detail = await get("/api/merchant/customers?q=Ana");
    expect(detail.statusCode).toBe(200);
    expect(detail.json().items.some((c: { name: string }) => c.name === "Ana")).toBe(true);
    expect((await get("/api/merchant/conversations")).statusCode).toBe(200);
    expect(A.id).toBeTruthy();
  });
});

describe("métricas de un hotel", () => {
  async function seed() {
    // Doble 1: 12-01→12-05 (4 noches) y 12-05→12-07 (2); Doble 2: cancelada 12-02→12-04
    await stayOk({ roomId: room["Doble 1"], checkIn: "2026-12-01", checkOut: "2026-12-05", customer: customer(1) });
    await stayOk({ roomId: room["Doble 1"], checkIn: "2026-12-05", checkOut: "2026-12-07", customer: customer(2) });
    const c = await stayOk({ roomId: room["Doble 2"], checkIn: "2026-12-02", checkOut: "2026-12-04", customer: customer(3) });
    await send("POST", `/api/merchant/bookings/${c.id}/cancel`, {});
    // una estadía que cruza el fin del período
    await stayOk({ roomId: room["Familiar 1"], serviceId: type.Familiar, guests: 3, checkIn: "2026-12-06", checkOut: "2026-12-12", customer: customer(4) });
  }
  const metrics = async (from: string, to: string) => {
    const res = await get(`/api/merchant/metrics?from=${from}&to=${to}`);
    expect(res.statusCode, res.body).toBe(200);
    return Metrics.parse(res.json());
  };

  it("ocupación en noches (minutos = noches x 1440) y recorte al período", async () => {
    await seed();
    const m = await metrics("2026-12-01", "2026-12-07"); // 7 noches
    expect(m.occupancy).toHaveLength(8);
    const occ = (name: string) => {
      const id = room[name];
      return m.occupancy.find((o) => o.staffId === id)!;
    };
    expect(occ("Doble 1")).toMatchObject({ name: "Doble 1", bookedMin: 6 * 1440, availableMin: 7 * 1440 });
    expect(occ("Doble 1").ratio).toBeCloseTo(6 / 7, 5);
    expect(occ("Doble 2")).toMatchObject({ bookedMin: 0, ratio: 0 }); // la cancelada no cuenta
    // Familiar 1: noches 6 (solo la del 6; el período termina el 7 -> noches 6 y 7)
    expect(occ("Familiar 1").bookedMin).toBe(2 * 1440);
    // período que parte a mitad de una estadía: se recorta (noches 3 y 4 de la primera + 5 y 6 de la segunda)
    const clipped = await metrics("2026-12-03", "2026-12-06");
    const d1 = clipped.occupancy.find((o) => o.staffId === room["Doble 1"])!;
    expect(d1).toMatchObject({ bookedMin: 4 * 1440, availableMin: 4 * 1440, ratio: 1 });
    // la fecha de salida queda libre: un período que parte el día de salida de una estadía no la cuenta
    const afterOut = await metrics("2026-12-07", "2026-12-08");
    expect(afterOut.occupancy.find((o) => o.staffId === room["Doble 1"])!.bookedMin).toBe(0);
  });

  it("los contadores cuentan estadías por día de entrada", async () => {
    await seed();
    const m = await metrics("2026-12-03", "2026-12-07");
    // entran en el período: la del 5 (Doble 1) y la del 6 (Familiar); la del 1 entró antes; la cancelada entró el 2
    expect(m.totals.booked).toBe(2);
    expect(m.days.find((d) => d.date === "2026-12-05")!.confirmed).toBe(1);
    expect(m.topServices.map((s) => s.name).sort()).toEqual(["Doble", "Familiar"]);
    // "por origen" mira el día en que se hizo la reserva (no el de la entrada) y la base usa su reloj, no el del test:
    // se fija la fecha de creación dentro del período (las tres firmes: la cancelada no cuenta)
    await admin.query("UPDATE bookings SET created_at = $1", [new Date("2026-12-04T15:00:00Z")]);
    const made = await metrics("2026-12-03", "2026-12-07");
    expect(made.bySource).toEqual([{ source: "staff", count: 3 }]);
  });
});

describe("rubros de alojamiento (otro negocio no ve ni toca el nuestro)", () => {
  it("el otro hotel no ve las estadías ni las habitaciones de este", async () => {
    await stayOk();
    const cal = StaysCalendar.parse((await get("/api/merchant/stays/calendar?from=2026-12-01&to=2026-12-31", other.owner)).json());
    expect(cal.bookings).toEqual([]);
    expect(new Set(cal.rooms.map((r) => r.id))).toEqual(new Set(Object.values(otherRoom)));
    const rooms = Room.array().parse((await get("/api/merchant/rooms", other.owner)).json());
    expect(rooms.map((r) => r.id)).not.toContain(room["Doble 1"]);
    const bookingId = (await admin.query("SELECT id FROM bookings WHERE tenant_id = $1 LIMIT 1", [hotel.tenantId])).rows[0].id;
    expect((await send("POST", `/api/merchant/bookings/${bookingId}/cancel`, {}, other.owner)).statusCode).toBe(404);
    expect((await send("POST", `/api/merchant/bookings/${bookingId}/status`, { status: "no_show" }, other.owner)).statusCode).toBe(404);
  });
});
