import { BookingList, Closure } from "@hablahora/contracts";
import { BookingService, MemoryEmailSender, type ConversationContext } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

// Un cierre solo deja de ofrecer horas: las reservas que ya existían siguen en pie. Aquí se comprueba que
// la API cuente y liste las reservas activas que el cierre toca, para que el negocio las revise.

const TZ = AURORA.timezone;
const TUE = "2026-10-13";
const WED = "2026-10-14";
const THU = "2026-10-15";
const FRI = "2026-10-16";
const SAT = "2026-10-17";
const local = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: TZ }).toJSDate();

// otro negocio, para el aislamiento
const NORTE = {
  tenant: "b0b0b0b0-0000-4000-8000-000000000011",
  location: "b0b0b0b0-0000-4000-8000-000000000012",
  slug: "barberia-norte-cierres",
  owner: { email: "duena@norte-cierres.test", name: "Marta" },
};

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let now: Date;
let bookings: BookingService;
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
  const clock = () => now;
  bookings = new BookingService(app, clock);
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock } });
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
  await seedNorte();
  now = local("2026-10-12", "12:00");
});

async function seedNorte() {
  for (const t of ["booking_policies", "availability_rules", "service_resources", "services", "resources", "locations"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [NORTE.tenant]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [NORTE.tenant]);
  await authDb.query(`DELETE FROM organization WHERE slug = $1`, [NORTE.slug]);
  await authDb.query(`DELETE FROM "user" WHERE email = $1`, [NORTE.owner.email]);
  await admin.query(
    `INSERT INTO tenants (id, name, business_type_id) VALUES ($1, 'Barbería Norte', (SELECT id FROM business_types WHERE key = 'salon'))`,
    [NORTE.tenant],
  );
  await admin.query(
    `INSERT INTO locations (id, tenant_id, name, timezone, web_chat_slug) VALUES ($1, $2, 'Norte', 'America/Chicago', $3)`,
    [NORTE.location, NORTE.tenant, NORTE.slug],
  );
  const { user } = await auth.api.createUser({ body: { ...NORTE.owner, password: DEV_PASSWORD } });
  const org = await auth.api.createOrganization({ body: { name: "Barbería Norte", slug: NORTE.slug, userId: user.id } });
  await admin.query("UPDATE tenants SET auth_organization_id = $2 WHERE id = $1", [NORTE.tenant, org!.id]);
}

const as = async (email: string) => {
  const b = browser(server.app);
  expect((await b.signIn(email, DEV_PASSWORD)).statusCode).toBe(200);
  return b;
};
const valeria = () => as(AURORA_USERS.valeria.email);

async function post(b: ReturnType<typeof browser>, url: string, payload: unknown) {
  return server.app.inject({ method: "POST", url, headers: { cookie: b.cookie, origin: ORIGIN }, payload: payload as any });
}

/** Reserva confirmada con el motor (como si viniera del chat de WhatsApp). */
async function book(serviceId: string, date: string, time: string, phone = "+13055550001") {
  const c: ConversationContext = { tenantId: AURORA.tenant, locationId: AURORA.location, channel: "whatsapp", verifiedPhone: phone };
  const h = await bookings.holdSlot(c, { serviceId, date, time, partySize: 1, customerName: "Cliente" });
  if (!h.ok) throw new Error(`no se pudo apartar: ${h.reason}`);
  await bookings.confirmBooking(c, h.booking.id);
  return h.booking.id;
}

const createClosure = async (b: ReturnType<typeof browser>, body: object) => {
  const res = await post(b, "/api/merchant/closures", body);
  expect(res.statusCode).toBe(201);
  return Closure.parse(res.json());
};
const affected = async (b: ReturnType<typeof browser>, id: string) => {
  const res = await b.get(`/api/merchant/closures/${id}/bookings`);
  expect(res.statusCode).toBe(200);
  return BookingList.parse(res.json()).items;
};

describe("reservas afectadas por un cierre", () => {
  it("un cierre de todo el local cuenta solo las reservas activas de esos días", async () => {
    const v = await valeria();
    const color = await book(AURORA.services.color, WED, "11:00");
    const manicure = await book(AURORA.services.manicure, WED, "12:00");
    await book(AURORA.services.manicure, THU, "11:00"); // fuera del rango
    const cancelled = await book(AURORA.services.manicure, WED, "14:00");
    const expired = await book(AURORA.services.manicure, WED, "13:00");
    await admin.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [cancelled]);
    await admin.query("UPDATE bookings SET status = 'expired' WHERE id = $1", [expired]);

    const closure = await createClosure(v, { from: WED, to: WED, reason: "Fumigación" });
    expect(closure.affectedBookings).toBe(2);
    const items = await affected(v, closure.id);
    expect(items.map((b) => b.id)).toEqual([color, manicure]);

    // el listado trae el mismo número y nada se canceló
    const listed = Closure.array().parse((await v.get("/api/merchant/closures")).json());
    expect(listed.find((c) => c.id === closure.id)?.affectedBookings).toBe(2);
    const st = await admin.query("SELECT status FROM bookings WHERE id = ANY($1) ORDER BY id", [[color, manicure]]);
    expect(st.rows.every((r) => r.status === "confirmed")).toBe(true);
  });

  it("sin reservas en el rango, el conteo es 0 y la lista vacía", async () => {
    const v = await valeria();
    const closure = await createClosure(v, { from: FRI, to: SAT });
    expect(closure.affectedBookings).toBe(0);
    expect(await affected(v, closure.id)).toEqual([]);
  });

  it("un cierre de un profesional cuenta solo las reservas de ese profesional", async () => {
    const v = await valeria();
    const color = await book(AURORA.services.color, WED, "11:00"); // solo Valeria
    const color2 = await book(AURORA.services.color, THU, "11:00");
    await book(AURORA.services.manicure, WED, "12:00"); // solo Camila

    const closure = await createClosure(v, { from: WED, to: THU, staffId: AURORA.staff.valeria });
    expect(closure.affectedBookings).toBe(2);
    expect((await affected(v, closure.id)).map((b) => b.id)).toEqual([color, color2]);

    const camila = await createClosure(v, { from: WED, to: WED, staffId: AURORA.staff.camila });
    expect(camila.affectedBookings).toBe(1);
  });

  it("los límites del cierre no afectan: terminar justo al empezar o empezar justo al terminar", async () => {
    const v = await valeria();
    const before = await book(AURORA.services.color, TUE, "11:00");
    const after = await book(AURORA.services.color, FRI, "11:00");
    const inside = await book(AURORA.services.color, WED, "11:00");
    // la de antes termina exactamente cuando empieza el cierre (miércoles 00:00); la de después empieza cuando termina (viernes 00:00)
    await admin.query("UPDATE bookings SET starts_at = $2, ends_at = $3 WHERE id = $1", [before, local(TUE, "23:00"), local(WED, "00:00")]);
    await admin.query("UPDATE bookings SET starts_at = $2, ends_at = $3 WHERE id = $1", [after, local(FRI, "00:00"), local(FRI, "01:00")]);

    const closure = await createClosure(v, { from: WED, to: THU });
    expect(closure.affectedBookings).toBe(1);
    expect((await affected(v, closure.id)).map((b) => b.id)).toEqual([inside]);
  });

  it("una estadía que cruza el cierre cuenta aunque empiece antes y termine después", async () => {
    const v = await valeria();
    const stay = await book(AURORA.services.color, TUE, "11:00");
    await admin.query("UPDATE bookings SET starts_at = $2, ends_at = $3, nights = 4 WHERE id = $1", [stay, local(TUE, "15:00"), local(SAT, "12:00")]);

    const whole = await createClosure(v, { from: WED, to: WED });
    expect(whole.affectedBookings).toBe(1);
    const resource = await createClosure(v, { from: THU, to: THU, staffId: AURORA.staff.valeria });
    expect(resource.affectedBookings).toBe(1);
    expect((await affected(v, resource.id)).map((b) => b.id)).toEqual([stay]);
  });

  it("devuelve a lo más 50 reservas", async () => {
    const v = await valeria();
    const id = await book(AURORA.services.manicure, WED, "11:00");
    const row = (await admin.query("SELECT * FROM bookings WHERE id = $1", [id])).rows[0];
    for (let i = 0; i < 54; i++) {
      await admin.query(
        `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
         VALUES ($1, $2, $3, $4, $5, $6, 1, 'confirmed', 'whatsapp')`,
        [row.tenant_id, row.location_id, row.service_id, row.customer_id, local(WED, "09:00"), local(WED, "09:30")],
      );
    }
    const closure = await createClosure(v, { from: WED, to: WED });
    expect(closure.affectedBookings).toBe(55);
    expect(await affected(v, closure.id)).toHaveLength(50);
  });
});

describe("permisos y aislamiento", () => {
  it("el equipo lee; sin sesión 401; plataforma sin membresía 403", async () => {
    const v = await valeria();
    await book(AURORA.services.color, WED, "11:00");
    const closure = await createClosure(v, { from: WED, to: WED });
    const url = `/api/merchant/closures/${closure.id}/bookings`;

    const camila = await as(AURORA_USERS.camila.email);
    expect((await camila.get(url)).statusCode).toBe(200);
    expect((await server.app.inject({ url })).statusCode).toBe(401);
    expect((await (await as(AURORA_USERS.platformAdmin.email)).get(url)).statusCode).toBe(403);
  });

  it("un cierre de otro negocio, uno inexistente o un id inválido responden 404", async () => {
    const v = await valeria();
    await book(AURORA.services.color, WED, "11:00");
    const closure = await createClosure(v, { from: WED, to: WED });
    const marta = await as(NORTE.owner.email);

    expect((await marta.get(`/api/merchant/closures/${closure.id}/bookings`)).statusCode).toBe(404);
    expect((await v.get("/api/merchant/closures/00000000-0000-4000-8000-000000000000/bookings")).statusCode).toBe(404);
    expect((await v.get("/api/merchant/closures/no-es-un-id/bookings")).statusCode).toBe(404);

    // el cierre de Norte, el mismo día, no cuenta las reservas de Aurora
    const norte = await createClosure(marta, { from: WED, to: WED });
    expect(norte.affectedBookings).toBe(0);
    expect(await affected(marta, norte.id)).toEqual([]);
  });
});
