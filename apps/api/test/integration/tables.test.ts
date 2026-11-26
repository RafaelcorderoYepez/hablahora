import { DayAgenda, Metrics, MerchantBooking, Policies, Service, Table, TablePatchResult } from "@hablahora/contracts";
import { createBusinessRecords, MemoryEmailSender } from "@hablahora/core";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { DEV_PASSWORD } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

// Un negocio del rubro "restaurante" (modelo de mesas) usado desde la consola del merchant.

const TZ = "America/Santiago";
const DAY = "2026-10-14"; // miércoles: el rubro abre de martes a domingo
const OWNER = { email: "duena@mesa-norte.test", name: "Irene" };
const SLUG = "mesa-norte-tables";

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let server: ReturnType<typeof buildServer>;
let auth: ReturnType<typeof createAuth>["auth"];
let tenantId: string;
let now: Date;
let owner: ReturnType<typeof browser>;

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
  now = DateTime.fromISO("2026-10-12T12:00", { zone: TZ }).toJSDate();
  server = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock: () => now },
  });
  await cleanup();
  const { user } = await auth.api.createUser({ body: { ...OWNER, password: DEV_PASSWORD } });
  const org = await auth.api.createOrganization({ body: { name: "Mesa Norte", slug: SLUG, userId: user.id } });
  const type = await admin.query("SELECT id FROM business_types WHERE key = 'restaurante'");
  ({ tenantId } = await createBusinessRecords(admin, {
    name: "Mesa Norte",
    country: "CL",
    timezone: TZ,
    locale: "es",
    slug: SLUG,
    organizationId: org!.id,
    businessTypeId: type.rows[0].id,
    ownerName: OWNER.name,
  }));
  owner = browser(server.app);
  expect((await owner.signIn(OWNER.email, DEV_PASSWORD)).statusCode).toBe(200);
});

async function cleanup() {
  const orgs = await authDb.query("SELECT id FROM organization WHERE slug = $1", [SLUG]);
  const t = await admin.query("SELECT id FROM tenants WHERE auth_organization_id = ANY($1)", [orgs.rows.map((r) => r.id)]);
  for (const { id } of t.rows) {
    for (const table of [
      "booking_events",
      "booking_resources",
      "bookings",
      "customers",
      "booking_policies",
      "availability_rules",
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
  // reservas limpias en cada prueba; la configuración la deja cada prueba como la encontró
  for (const table of ["booking_events", "booking_resources", "bookings", "customers"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
  }
});

async function send(method: "PATCH" | "PUT" | "POST", url: string, payload?: unknown) {
  return server.app.inject({ method, url, headers: { cookie: owner.cookie, origin: ORIGIN }, ...(payload !== undefined ? { payload: payload as any } : {}) });
}
const get = async (url: string) => (await owner.get(url)).json();

const tables = async () => Table.array().parse(await get("/api/merchant/tables"));
const services = async () => Service.array().parse(await get("/api/merchant/services"));
const cena = async () => (await services()).find((s) => s.name === "Mesa cena")!;

async function createBooking(over: Record<string, unknown> = {}) {
  const svc = await cena();
  return send("POST", "/api/merchant/bookings", {
    serviceId: svc.id,
    date: DAY,
    time: "20:00",
    customer: { name: "Cliente Mesa", phone: "+56911112222" },
    ...over,
  });
}

const minutes = (b: { time: string; endTime: string }) =>
  DateTime.fromISO(`${DAY}T${b.endTime}`).diff(DateTime.fromISO(`${DAY}T${b.time}`), "minutes").minutes;

describe("mesas: configuración", () => {
  it("lista, crea y modifica mesas con capacidad y servicios", async () => {
    const list = await tables();
    expect(list.map((t) => [t.name, t.capacityMin, t.capacityMax])).toEqual([
      ["Mesa 1", 1, 2],
      ["Mesa 2", 1, 2],
      ["Mesa 3", 2, 4],
      ["Mesa 4", 2, 4],
      ["Mesa 5", 4, 6],
    ]);
    const svc = await cena();

    const created = await send("POST", "/api/merchant/tables", { name: "Terraza 1", capacityMin: 2, capacityMax: 8, serviceIds: [svc.id] });
    expect(created.statusCode).toBe(201);
    const table = Table.parse(created.json());
    expect(table).toMatchObject({ name: "Terraza 1", capacityMin: 2, capacityMax: 8, active: true, serviceIds: [svc.id] });
    expect((await cena()).staffIds).toContain(table.id);

    const patched = await send("PATCH", `/api/merchant/tables/${table.id}`, { capacityMax: 10, active: false, serviceIds: [] });
    expect(Table.parse(patched.json())).toMatchObject({ capacityMin: 2, capacityMax: 10, active: false, serviceIds: [] });
    expect((await cena()).staffIds).not.toContain(table.id);

    // mínimo mayor que máximo: en el cuerpo (400) o contra lo guardado (422)
    expect((await send("POST", "/api/merchant/tables", { name: "X", capacityMin: 5, capacityMax: 2 })).statusCode).toBe(400);
    const clash = await send("PATCH", `/api/merchant/tables/${table.id}`, { capacityMin: 11 });
    expect(clash.statusCode).toBe(422);
    expect(clash.json().reason).toBe("capacity_invalid");
    expect((await send("POST", "/api/merchant/tables", { name: "X", capacityMax: 51 })).statusCode).toBe(400);
    expect((await send("PATCH", `/api/merchant/tables/${table.id}`, { zzz: 1 })).statusCode).toBe(400);
  });

  it("un servicio no acepta ids de otro tipo de recurso ni de otro negocio", async () => {
    const bogus = "00000000-0000-4000-8000-0000000000aa";
    const res = await send("POST", "/api/merchant/services", { name: "Barra", durationMin: 60, staffIds: [bogus] });
    expect(res.statusCode).toBe(422);
    expect(res.json().reason).toBe("staff_not_found");
    // un servicio activo necesita al menos una mesa activa; apagado se puede crear vacío
    const none = await send("POST", "/api/merchant/services", { name: "Barra", durationMin: 60, staffIds: [] });
    expect(none.statusCode).toBe(422);
    expect(none.json().reason).toBe("service_needs_staff");
    expect((await send("POST", "/api/merchant/services", { name: "Barra", durationMin: 60, staffIds: [], active: false })).statusCode).toBe(201);
    // un id de profesional (o de otro negocio) no sirve: el servicio es de mesas
    const [staffRow] = (await admin.query("SELECT id FROM resources WHERE tenant_id <> $1 LIMIT 1", [tenantId])).rows;
    if (staffRow) {
      expect((await send("POST", "/api/merchant/services", { name: "Barra", durationMin: 60, staffIds: [staffRow.id] })).json().reason).toBe("staff_not_found");
    }
  });

  it("las rutas de equipo y de mesas se excluyen según el rubro", async () => {
    const staff = await send("POST", "/api/merchant/staff", { name: "Alguien" });
    expect(staff.statusCode).toBe(409);
    expect(staff.json().reason).toBe("wrong_booking_model");
    expect((await owner.get("/api/merchant/staff")).json()).toEqual([]);
  });

  it("solo merchant_admin escribe mesas y cada origen debe ser de confianza", async () => {
    const bad = await server.app.inject({
      method: "POST",
      url: "/api/merchant/tables",
      headers: { cookie: owner.cookie, origin: "https://malicioso.example" },
      payload: { name: "X", capacityMax: 2 },
    });
    expect(bad.statusCode).toBe(403);
    expect((await server.app.inject({ method: "GET", url: "/api/merchant/tables" })).statusCode).toBe(401);
  });

  it("servicios con duración según el grupo ida y vuelta, y sus límites", async () => {
    const created = await send("POST", "/api/merchant/services", {
      name: "Brunch",
      durationMin: 60,
      durationRules: [
        { partyMax: 2, minutes: 45 },
        { partyMax: 6, minutes: 90 },
      ],
      staffIds: [(await tables())[4].id],
    });
    expect(created.statusCode).toBe(201);
    const svc = Service.parse(created.json());
    expect(svc.durationRules).toEqual([
      { partyMax: 2, minutes: 45 },
      { partyMax: 6, minutes: 90 },
    ]);
    const stored = await admin.query("SELECT duration_rules, resource_kind FROM services WHERE id = $1", [svc.id]);
    expect(stored.rows[0]).toEqual({ duration_rules: [{ party_max: 2, min: 45 }, { party_max: 6, min: 90 }], resource_kind: "table" });

    const patched = await send("PATCH", `/api/merchant/services/${svc.id}`, { durationRules: [] });
    expect(Service.parse(patched.json()).durationRules).toEqual([]);
    // otro cambio no toca los tramos
    const again = await send("PATCH", `/api/merchant/services/${svc.id}`, { durationRules: [{ partyMax: 4, minutes: 50 }] });
    expect(Service.parse(again.json()).durationRules).toHaveLength(1);
    expect(Service.parse((await send("PATCH", `/api/merchant/services/${svc.id}`, { name: "Brunch 2" })).json()).durationRules).toHaveLength(1);

    for (const rules of [
      [{ partyMax: 4, minutes: 60 }, { partyMax: 4, minutes: 70 }], // repetido
      [{ partyMax: 6, minutes: 60 }, { partyMax: 2, minutes: 70 }], // desordenado
      [{ partyMax: 2, minutes: 4 }],
      [{ partyMax: 2, minutes: 721 }],
      [{ partyMax: 0, minutes: 60 }],
      Array.from({ length: 11 }, (_, i) => ({ partyMax: i + 1, minutes: 60 })),
    ]) {
      expect((await send("PATCH", `/api/merchant/services/${svc.id}`, { durationRules: rules })).statusCode).toBe(400);
    }
  });

  it("políticas: máximo de personas y ritmo ida y vuelta", async () => {
    const before = Policies.parse(await get("/api/merchant/policies"));
    expect(before).toMatchObject({ maxPartySize: 6, pacingMaxCovers: 20 });
    const put = await send("PUT", "/api/merchant/policies", { ...before, maxPartySize: 8, pacingMaxCovers: null });
    expect(Policies.parse(put.json())).toMatchObject({ maxPartySize: 8, pacingMaxCovers: null });
    expect((await send("PUT", "/api/merchant/policies", { ...before, maxPartySize: 0 })).statusCode).toBe(400);
    expect((await send("PUT", "/api/merchant/policies", { ...before, pacingMaxCovers: 501 })).statusCode).toBe(400);
    expect((await send("PUT", "/api/merchant/policies", { ...before, maxPartySize: 51 })).statusCode).toBe(400);
    await send("PUT", "/api/merchant/policies", before);
  });
});

describe("mesas: reservas desde la consola", () => {
  it("reserva para 4: toma una mesa con capacidad y dura lo del grupo", async () => {
    const res = await createBooking({ partySize: 4 });
    expect(res.statusCode).toBe(201);
    const b = MerchantBooking.parse(res.json());
    expect(b.partySize).toBe(4);
    expect(["Mesa 3", "Mesa 4"]).toContain(b.staff?.name);
    // "Mesa cena": hasta 6 personas dura 135 min; una persona solo 90
    expect(minutes(b)).toBe(135);

    const solo = MerchantBooking.parse((await createBooking({ time: "20:00" })).json());
    expect(solo.partySize).toBe(1);
    expect(minutes(solo)).toBe(90);
  });

  it("sin partySize vale 1 y un grupo mayor al máximo de la política no cabe", async () => {
    expect((await createBooking({ partySize: 7 })).statusCode).toBe(409);
    expect((await createBooking({ partySize: 51 })).statusCode).toBe(400);
    expect((await createBooking({ partySize: 0 })).statusCode).toBe(400);
  });

  it("disponibilidad con partySize: solo horas donde cabe el grupo", async () => {
    const svc = await cena();
    const one = await get(`/api/merchant/availability?serviceId=${svc.id}&date=${DAY}`);
    const five = await get(`/api/merchant/availability?serviceId=${svc.id}&date=${DAY}&partySize=5`);
    expect(one.times.length).toBeGreaterThan(0);
    for (const t of five.times) expect(t.staffIds).toHaveLength(1); // solo la Mesa 5 (4-6)
    const names = (await tables()).filter((t) => t.capacityMax >= 5).map((t) => t.id);
    for (const t of five.times) expect(names).toContain(t.staffIds[0]);
    expect((await get(`/api/merchant/availability?serviceId=${svc.id}&date=${DAY}&partySize=7`)).times).toEqual([]);
    expect((await owner.get(`/api/merchant/availability?serviceId=${svc.id}&date=${DAY}&partySize=99`)).statusCode).toBe(400);
  });

  it("mover una reserva de 4 mantiene su duración y su capacidad", async () => {
    // 135 min: el último horario de un grupo de 4 es 20:45 (cierra a las 23:00)
    const b = MerchantBooking.parse((await createBooking({ partySize: 4, time: "19:00" })).json());
    const moved = await send("POST", `/api/merchant/bookings/${b.id}/reschedule`, { date: DAY, time: "20:00" });
    expect(moved.statusCode).toBe(200);
    const after = MerchantBooking.parse(moved.json());
    expect(after).toMatchObject({ partySize: 4, time: "20:00" });
    expect(minutes(after)).toBe(135);
    const names = (await tables()).filter((t) => t.capacityMax >= 4).map((t) => t.name);
    expect(names).toContain(after.staff?.name);

    // a una mesa de 2 no cabe, aunque el horario esté libre
    const small = (await tables()).find((t) => t.capacityMax === 2)!;
    const refused = await send("POST", `/api/merchant/bookings/${after.id}/reschedule`, { date: DAY, time: "20:30", staffId: small.id });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().reason).toBe("slot_unavailable");

    // fuera de horario tampoco: la mesa de 2 no recibe a 4
    const outside = await createBooking({ partySize: 4, time: "07:00", outsideHours: true, staffId: small.id });
    expect(outside.statusCode).toBe(409);
    const outsideOk = MerchantBooking.parse((await createBooking({ partySize: 4, time: "07:00", outsideHours: true })).json());
    expect((await tables()).find((t) => t.id === outsideOk.staff!.id)!.capacityMax).toBeGreaterThanOrEqual(4);

    // cambiar el grupo a propósito
    const two = await send("POST", `/api/merchant/bookings/${after.id}/reschedule`, { date: DAY, time: "20:00", partySize: 2 });
    expect(MerchantBooking.parse(two.json())).toMatchObject({ partySize: 2 });
    expect(minutes(MerchantBooking.parse(two.json()))).toBe(90);
  });

  it("agenda: las columnas son las mesas y la reserva sale en la suya con su grupo", async () => {
    const b = MerchantBooking.parse((await createBooking({ partySize: 4 })).json());
    const day = DayAgenda.parse(await get(`/api/merchant/agenda?date=${DAY}`));
    expect(day.staff.map((s) => s.name)).toEqual(expect.arrayContaining(["Mesa 1", "Mesa 2", "Mesa 3", "Mesa 4", "Mesa 5"]));
    const mine = day.bookings.find((x) => x.id === b.id)!;
    expect(mine.partySize).toBe(4);
    expect(day.staff.map((s) => s.id)).toContain(mine.staff!.id);
    const listed = (await get(`/api/merchant/bookings?from=${DAY}&to=${DAY}`)).items.find((x: { id: string }) => x.id === b.id);
    expect(listed.partySize).toBe(4);
  });

  it("métricas: la ocupación es por mesa", async () => {
    const b = MerchantBooking.parse((await createBooking({ partySize: 4 })).json());
    const metrics = Metrics.parse(await get(`/api/merchant/metrics?from=${DAY}&to=${DAY}`));
    expect(metrics.occupancy.map((o) => o.name)).toEqual(expect.arrayContaining(["Mesa 1", "Mesa 5"]));
    const row = metrics.occupancy.find((o) => o.staffId === b.staff!.id)!;
    expect(row.bookedMin).toBe(135);
    expect(row.availableMin).toBeGreaterThan(0);
  });
});


describe("mesas: aviso al modificar o desactivar", () => {
  const patch = (id: string, body: unknown) => send("PATCH", `/api/merchant/tables/${id}`, body);
  const result = async (id: string, body: unknown) => {
    const res = await patch(id, body);
    expect(res.statusCode, res.body).toBe(200);
    return TablePatchResult.parse(res.json());
  };

  it("sin reservas futuras el aviso es 0 y no hay servicios huérfanos", async () => {
    const [t] = await tables();
    expect(await result(t.id, { name: t.name })).toMatchObject({ futureBookings: 0, servicesWithoutTables: [] });
    const off = await result(t.id, { active: false });
    expect(off).toMatchObject({ active: false, futureBookings: 0, servicesWithoutTables: [] });
    await patch(t.id, { active: true });
  });

  it("cuenta las reservas pendientes y confirmadas de esa mesa; ignora pasadas, canceladas y las de otra mesa", async () => {
    const [a, b] = await tables();
    const mk = async (staffId: string, time: string) => MerchantBooking.parse((await createBooking({ staffId, time })).json());
    const confirmed = await mk(a.id, "19:00");
    const pending = await mk(a.id, "21:00");
    await admin.query("UPDATE bookings SET status = 'pending' WHERE id = $1", [pending.id]);
    const cancelled = await mk(a.id, "13:00");
    expect((await send("POST", `/api/merchant/bookings/${cancelled.id}/cancel`, {})).statusCode).toBe(200);
    await mk(b.id, "19:00"); // de otra mesa

    const off = await result(a.id, { active: false });
    expect(off.futureBookings).toBe(2);
    // las reservas siguen en pie
    const rows = await admin.query("SELECT status FROM bookings WHERE id = ANY($1) ORDER BY status", [[confirmed.id, pending.id]]);
    expect(rows.rows.map((r) => r.status).sort()).toEqual(["confirmed", "pending"]);
    expect((await result(b.id, { name: b.name })).futureBookings).toBe(1);

    // pasadas: ya no cuentan
    const before = now;
    now = DateTime.fromISO(`${DAY}T23:59`, { zone: TZ }).plus({ days: 1 }).toJSDate();
    try {
      expect((await result(a.id, { name: a.name })).futureBookings).toBe(0);
    } finally {
      now = before;
    }
    await patch(a.id, { active: true });
  });

  it("lista los servicios activos que se quedan sin mesas activas", async () => {
    const all = await tables();
    for (const t of all.slice(0, -1)) await patch(t.id, { active: false });
    const last = await result(all.at(-1)!.id, { active: false });
    expect(last.servicesWithoutTables).toContain("Mesa cena");
    for (const t of all) await patch(t.id, { active: true });
    expect((await result(all[0].id, { name: all[0].name })).servicesWithoutTables).not.toContain("Mesa cena");
  });

  it("no toca mesas de otro negocio (RLS): responde 404", async () => {
    const [other] = (await admin.query("SELECT id FROM resources WHERE tenant_id <> $1 LIMIT 1", [tenantId])).rows;
    const id = other?.id ?? "00000000-0000-4000-8000-0000000000bb";
    expect((await patch(id, { active: false })).statusCode).toBe(404);
    if (other) expect((await admin.query("SELECT is_active FROM resources WHERE id = $1", [id])).rows[0].is_active).toBe(true);
  });
});
