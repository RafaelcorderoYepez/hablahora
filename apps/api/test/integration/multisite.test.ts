import { BookingList, DayAgenda, LocationList, MerchantBooking, Staff, StaffAvailability } from "@hablahora/contracts";
import { AgentRunner, MemoryEmailSender, WebChatProcessor } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/** Una empresa con dos sitios: un equipo, una agenda; la configuración, por sitio. */

const WED = "2026-10-14"; // Providencia 9–19, Aurora Norte 10–18; Valeria 9–19 en los dos
const A = AURORA;
const N = AURORA_NORTE;

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let now: Date;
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
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock: () => now } });
});

afterAll(async () => {
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: A.tenant, slug: A.slug });
  now = DateTime.fromISO("2026-10-12T12:00", { zone: A.timezone }).toJSDate();
});

/** Consola con sesión; `site` es el sitio elegido (encabezado x-location-id). */
const as = async (who: keyof typeof AURORA_USERS) => {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const request = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown, site?: string) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, origin: ORIGIN, ...(site ? { "x-location-id": site } : {}) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    get: (url: string, site?: string) => request("GET", url, undefined, site),
    post: (url: string, payload: unknown, site?: string) => request("POST", url, payload, site),
    patch: (url: string, payload: unknown, site?: string) => request("PATCH", url, payload, site),
  };
};

const customer = { name: "Luz Rojas", phone: "+56911112222" };

describe("sitios", () => {
  it("lista los sitios y respeta el límite del plan", async () => {
    const v = await as("valeria");
    const list = LocationList.parse((await v.get("/api/merchant/locations")).json());
    expect(list.items.map((l) => l.name)).toEqual(["Providencia", "Aurora Norte"]);
    expect(list.maxLocations).toBe(2);

    const full = await v.post("/api/merchant/locations", { name: "Ñuñoa" });
    expect(full.statusCode).toBe(409);
    expect(full.json().reason).toBe("plan_limit_locations");

    await admin.query("UPDATE plans SET max_locations = 3 WHERE name = 'Profesional'");
    const created = await v.post("/api/merchant/locations", { name: "Ñuñoa", address: "Irarrázaval 100" });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: "Ñuñoa", address: "Irarrázaval 100", webChatSlug: null, chatEnabled: false });
    await admin.query("UPDATE plans SET max_locations = 2 WHERE name = 'Profesional'");
  });

  it("solo el administrador crea sitios", async () => {
    const c = await as("camila");
    expect((await c.post("/api/merchant/locations", { name: "Ñuñoa" })).statusCode).toBe(403);
  });

  it("la configuración es la del sitio elegido", async () => {
    const v = await as("valeria");
    expect((await v.get("/api/merchant/business")).json().locationName).toBe("Providencia");
    expect((await v.get("/api/merchant/business", N.location)).json().locationName).toBe("Aurora Norte");
    const services = (await v.get("/api/merchant/services", N.location)).json();
    expect(services.map((s: { name: string }) => s.name)).toEqual(["Corte de mujer", "Manicure"]);
    const hours = (await v.get("/api/merchant/hours", N.location)).json();
    expect(hours.schedule[0]).toEqual({ weekday: 2, start: "10:00", end: "18:00" });

    const renamed = await v.patch("/api/merchant/business", { locationName: "Recoleta" }, N.location);
    expect(renamed.json().locationName).toBe("Recoleta");
    expect((await v.get("/api/merchant/business")).json().locationName).toBe("Providencia");
  });

  it("cada sitio puede tener el nombre que ven sus clientes", async () => {
    const v = await as("valeria");
    const chat = new WebChatProcessor({ db: app, runner: undefined as never });
    const chatName = async (slug: string) => (await chat.publicInfo(slug))!.name;
    expect(await chatName(N.slug)).toBe("Salón Aurora");

    const res = await v.patch("/api/merchant/business", { publicName: "Aurora Norte Express" }, N.location);
    expect(res.json()).toMatchObject({ name: "Salón Aurora", publicName: "Aurora Norte Express" });
    expect(await chatName(N.slug)).toBe("Aurora Norte Express");
    // el otro sitio sigue con el nombre del negocio
    expect(await chatName(A.slug)).toBe("Salón Aurora");

    // el agente se presenta con ese nombre (y sabe de qué empresa es)
    const runner = new AgentRunner({ db: app, bookings: undefined as never, llm: undefined as never, model: "x" });
    const prompt = runner.systemPrompt({ channel: "web" } as never, {
      tenantName: "Salón Aurora",
      publicName: "Aurora Norte Express",
      locationName: "Aurora Norte",
      country: "CL",
      currency: "CLP",
      businessType: "Salón de belleza",
      timezone: A.timezone,
      tone: "warm",
      instructions: null,
      instructionsEn: null,
      handoff: null,
      handoffEn: null,
      defaultLocale: "es",
      model: "x",
    } as never);
    expect(prompt[0].text).toContain("de Aurora Norte Express (Salón Aurora)");

    // vacío: vuelve al nombre del negocio
    expect((await v.patch("/api/merchant/business", { publicName: "" }, N.location)).json().publicName).toBeNull();
    expect(await chatName(N.slug)).toBe("Salón Aurora");
  });

  it("un sitio de otro negocio no se encuentra", async () => {
    const v = await as("valeria");
    const res = await v.get("/api/merchant/business", "d0d0d0d0-0000-4000-8000-000000000002");
    expect(res.statusCode).toBe(404);
  });
});

describe("equipo de la empresa", () => {
  it("cada persona con sus sitios y los servicios del sitio elegido", async () => {
    const v = await as("valeria");
    const staff = (await v.get("/api/merchant/staff", N.location)).json().map((s: unknown) => Staff.parse(s));
    const byName = Object.fromEntries(staff.map((s: Staff) => [s.name, s]));
    expect(byName.Valeria.locationIds).toEqual([A.location, N.location]);
    expect(byName.Diego.locationIds).toEqual([A.location]);
    expect(byName.Valeria.serviceIds).toEqual([N.services.corteMujer]);
  });

  it("cambiar los servicios en un sitio no toca los del otro", async () => {
    const v = await as("valeria");
    const res = await v.patch(`/api/merchant/staff/${A.staff.valeria}`, { serviceIds: [] }, N.location);
    expect(res.statusCode).toBe(200);
    const home = Staff.parse((await v.get("/api/merchant/staff")).json().find((s: Staff) => s.id === A.staff.valeria));
    expect(home.serviceIds.length).toBe(3);
  });

  it("solo hace servicios de los sitios donde atiende", async () => {
    const v = await as("valeria");
    const res = await v.patch(`/api/merchant/staff/${A.staff.diego}`, { serviceIds: [N.services.corteMujer] }, N.location);
    expect(res.statusCode).toBe(422);
    const ok = await v.patch(
      `/api/merchant/staff/${A.staff.diego}`,
      { locationIds: [A.location, N.location], serviceIds: [N.services.corteMujer] },
      N.location,
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().locationIds).toEqual([A.location, N.location]);
  });

  it("al sacarlo de un sitio deja de hacer sus servicios y avisa si quedan sin nadie", async () => {
    const v = await as("valeria");
    const res = await v.patch(`/api/merchant/staff/${A.staff.camila}`, { locationIds: [A.location] });
    expect(res.statusCode).toBe(200);
    // la manicure de Aurora Norte solo la hacía Camila
    expect(res.json().servicesWithoutStaff).toEqual(["Manicure"]);
    const norte = (await v.get("/api/merchant/services", N.location)).json();
    expect(norte.find((s: { name: string }) => s.name === "Manicure").staffIds).toEqual([]);
  });

  it("un profesional nuevo atiende en el sitio elegido", async () => {
    const v = await as("valeria");
    const res = await v.post("/api/merchant/staff", { name: "Rocío" }, N.location);
    expect(res.statusCode).toBe(201);
    expect(res.json().locationIds).toEqual([N.location]);
  });
});

describe("agenda de la empresa", () => {
  it("una columna por persona, con las reservas de todos los sitios", async () => {
    const v = await as("valeria");
    const providencia = await v.post("/api/merchant/bookings", {
      serviceId: A.services.corteMujer, date: WED, time: "10:00", staffId: A.staff.valeria, customer,
    });
    expect(providencia.statusCode).toBe(201);
    const norte = await v.post("/api/merchant/bookings", {
      serviceId: N.services.corteMujer, date: WED, time: "12:00", staffId: A.staff.valeria, customer, locationId: N.location,
    });
    expect(norte.statusCode).toBe(201);
    expect(MerchantBooking.parse(norte.json()).location).toEqual({ id: N.location, name: "Aurora Norte" });

    const all = DayAgenda.parse((await v.get(`/api/merchant/agenda?date=${WED}`)).json());
    expect(all.locationId).toBeNull();
    expect(all.locations.map((l) => l.name)).toEqual(["Providencia", "Aurora Norte"]);
    expect(all.staff.filter((s) => s.name === "Valeria")).toHaveLength(1);
    expect(all.bookings.map((b) => [b.time, b.location.name])).toEqual([
      ["10:00", "Providencia"],
      ["12:00", "Aurora Norte"],
    ]);

    // filtrado por Aurora Norte: su equipo, y lo que ese equipo tiene en otros sitios
    const only = DayAgenda.parse((await v.get(`/api/merchant/agenda?date=${WED}&locationId=${N.location}`)).json());
    expect(only.staff.map((s) => s.name)).toEqual(["Valeria", "Camila"]);
    expect(only.open).toEqual([{ start: 600, end: 1080 }]);
    expect(only.bookings).toHaveLength(2);

    const list = BookingList.parse((await v.get(`/api/merchant/bookings?from=${WED}&to=${WED}&locationId=${N.location}`)).json());
    expect(list.items.map((b) => b.time)).toEqual(["12:00"]);
  });

  it("no deja reservar a la misma persona a la misma hora en otro sitio", async () => {
    const v = await as("camila");
    await v.post("/api/merchant/bookings", {
      serviceId: A.services.corteMujer, date: WED, time: "11:00", staffId: A.staff.valeria, customer,
    });
    const free = StaffAvailability.parse(
      (await v.get(`/api/merchant/availability?serviceId=${N.services.corteMujer}&date=${WED}&staffId=${A.staff.valeria}&locationId=${N.location}`)).json(),
    );
    expect(free.times.map((t) => t.time)).not.toContain("11:00");
    const clash = await v.post("/api/merchant/bookings", {
      serviceId: N.services.corteMujer, date: WED, time: "11:00", staffId: A.staff.valeria, customer, locationId: N.location,
    });
    expect(clash.statusCode).toBe(409);
  });

  it("el equipo mueve una reserva de un sitio aunque tenga elegido otro", async () => {
    const v = await as("camila");
    const made = MerchantBooking.parse(
      (await v.post("/api/merchant/bookings", {
        serviceId: N.services.corteMujer, date: WED, time: "12:00", staffId: A.staff.valeria, customer, locationId: N.location,
      })).json(),
    );
    // horas libres para moverla: las de su sitio (Aurora Norte abre a las 10:00)
    const free = StaffAvailability.parse(
      (await v.get(`/api/merchant/availability?serviceId=${N.services.corteMujer}&date=${WED}&bookingId=${made.id}`)).json(),
    );
    expect(free.times[0].time).toBe("10:00");
    const moved = await v.post(`/api/merchant/bookings/${made.id}/reschedule`, { date: WED, time: "15:00" }, A.location);
    expect(moved.statusCode).toBe(200);
    expect(MerchantBooking.parse(moved.json()).location.id).toBe(N.location);
  });
});
