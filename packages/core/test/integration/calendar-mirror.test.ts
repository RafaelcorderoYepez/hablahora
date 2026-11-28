import { randomBytes } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BookingService,
  CalendarSyncService,
  googleClientFactory,
  saveConnection,
  type ConversationContext,
  type StaffContext,
} from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** Espejo de reservas a Google Calendar (salón de los fixtures, Nueva York; las reservas pasan por el motor real). */

const NY = "America/New_York";
const TUE = "2026-10-13";
const CAL = "ana@salon.test";
const KEY = randomBytes(32).toString("base64");
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let fake: FakeGoogle;
let svc: BookingService;
let sync: CalendarSyncService;
let link: string;

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const ctx = (phone = "+13055550001"): ConversationContext => ({ tenantId: IDS.tenantB, locationId: IDS.locB, verifiedPhone: phone, channel: "whatsapp" });
const staff = (): StaffContext => ({ tenantId: IDS.tenantB, locationId: IDS.locB, userId: "u1" });
const mirror = () => sync.mirrorLink(IDS.tenantB, link);
const posts = () => fake.callsTo("POST", "/events").length;
const rows = () => q("SELECT * FROM booking_calendar_events WHERE link_id = $1", [link]);

async function create(time = "13:00", date = TUE, name = "Pedro"): Promise<string> {
  const r = await svc.staffCreateBooking(staff(), { serviceId: IDS.corte, date, time, customer: { name, phone: "+13055550002", email: "pedro@secreto.cl" } });
  expect(r.ok).toBe(true);
  return (r as { booking: { id: string } }).booking.id;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE booking_calendar_events, external_busy, calendar_links, calendar_connections CASCADE");
  now = ny("2026-10-12", "12:00");
  fake = new FakeGoogle();
  svc = new BookingService(app, () => now);
  sync = new CalendarSyncService({
    db: app,
    clientFor: googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() }),
    clock: () => now,
    consoleUrl: "https://consola.test",
  });
  await saveConnection(app, IDS.tenantB, { accountEmail: "dueno@test.cl", refreshToken: "refresh-1" }, KEY);
  [{ id: link }] = await q(
    "INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, calendar_name, mirror, import) VALUES ($1, $2, $3, 'Ana', true, false) RETURNING id",
    [IDS.tenantB, IDS.ana, CAL],
  );
});

describe("copia de reservas a Google", () => {
  it("crea el evento con título, horas en la zona del sitio y la marca privada; sin teléfono ni correo", async () => {
    const id = await create();
    expect(await mirror()).toMatchObject({ ok: true, status: "synced", created: 1, patched: 0, deleted: 0, remaining: 0 });
    const [ev] = fake.ours(CAL);
    expect(ev.summary).toBe("Corte de pelo — Pedro");
    expect(ev.status).toBe("confirmed");
    expect(ev.start).toEqual({ dateTime: "2026-10-13T13:00:00-04:00", timeZone: NY });
    expect(ev.end).toEqual({ dateTime: "2026-10-13T13:45:00-04:00", timeZone: NY });
    expect(ev.extendedProperties).toEqual({ private: { hablahoraBooking: id } });
    expect(ev.description).toContain("Reservada con HablaHora");
    expect(ev.description).toContain("https://consola.test");
    const body = JSON.stringify(fake.callsTo("POST", "/events")[0].body);
    for (const secret of ["+13055550002", "pedro@secreto.cl", "13055550002"]) expect(body).not.toContain(secret);
    const [row] = await rows();
    expect(row).toMatchObject({ booking_id: id, external_event_id: ev.id, detached: false, attempts: 0 });
    expect(row.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reintento tras una falla entre crear y anotar: no duplica el evento en Google", async () => {
    const id = await create();
    fake.failAfterInsert = 1; // Google crea el evento pero la respuesta se pierde
    expect(await mirror()).toMatchObject({ ok: false, status: "retry", created: 0, failed: 1 });
    expect(fake.ours(CAL)).toHaveLength(1);
    const orphan = fake.ours(CAL)[0].id;
    now = new Date(now.getTime() + 2 * 3600_000); // vence el retroceso
    expect(await mirror()).toMatchObject({ ok: true, created: 1, failed: 0 });
    expect(fake.ours(CAL)).toHaveLength(1); // sin duplicado
    expect(fake.callsTo("POST", "/events")).toHaveLength(1);
    expect(fake.callsTo("GET", "/events").some((c) => c.query.privateExtendedProperty === `hablahoraBooking=${id}`)).toBe(true);
    expect((await rows())[0]).toMatchObject({ booking_id: id, external_event_id: orphan, attempts: 0 });
  });

  it("es idempotente: sin cambios no vuelve a llamar a Google", async () => {
    await create();
    await mirror();
    const calls = fake.calls.length;
    expect(await mirror()).toMatchObject({ created: 0, patched: 0, deleted: 0 });
    expect(fake.calls.length).toBe(calls);
  });

  it("los apartados (hold) no se copian; pendiente va como 'tentativa' y al confirmarla se corrige con un parche", async () => {
    const h = await svc.holdSlot(ctx("+13055550003"), { serviceId: IDS.corte, date: TUE, time: "10:00", partySize: 1, customerName: "Lucía" });
    expect(h.ok).toBe(true);
    const id = (h as { booking: { id: string } }).booking.id;
    await mirror();
    expect(fake.ours(CAL)).toHaveLength(0);
    await svc.confirmBooking(ctx("+13055550003"), id); // el salón confirma a mano: queda pendiente
    expect((await q("SELECT status FROM bookings WHERE id = $1", [id]))[0].status).toBe("pending");
    expect(await mirror()).toMatchObject({ created: 1 });
    expect(fake.ours(CAL)[0].status).toBe("tentative");
    expect((await svc.staffConfirm(staff(), id)).ok).toBe(true);
    expect(await mirror()).toMatchObject({ created: 0, patched: 1 });
    expect(fake.ours(CAL)[0].status).toBe("confirmed");
    expect(fake.ours(CAL)).toHaveLength(1);
  });

  it("mover: se borra el evento de la reserva anterior y se crea el de la nueva", async () => {
    const id = await create("13:00");
    await mirror();
    const old = fake.ours(CAL)[0].id;
    const moved = await svc.staffReschedule(staff(), id, { date: TUE, time: "15:00" });
    expect(moved.ok).toBe(true);
    expect(await mirror()).toMatchObject({ created: 1, deleted: 1 });
    const evs = fake.ours(CAL);
    expect(evs).toHaveLength(1);
    expect(evs[0].id).not.toBe(old);
    expect(evs[0].start).toMatchObject({ dateTime: "2026-10-13T15:00:00-04:00" });
    expect(await rows()).toHaveLength(1);
  });

  it("cancelar y vencer borran el evento y su fila", async () => {
    const a = await create("10:00");
    const b = await create("13:00", TUE, "Rosa");
    await mirror();
    expect(fake.ours(CAL)).toHaveLength(2);
    await svc.staffCancel(staff(), a);
    await admin.query("UPDATE bookings SET status = 'expired' WHERE id = $1", [b]);
    await admin.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [b]);
    expect(await mirror()).toMatchObject({ deleted: 2, created: 0 });
    expect(fake.ours(CAL)).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("cambios visibles (nombre, tamaño del grupo) corrigen el evento; ninguno, no", async () => {
    const id = await create();
    await mirror();
    await admin.query("UPDATE bookings SET guest_name = 'Pedro Pérez', party_size = 3 WHERE id = $1", [id]);
    expect(await mirror()).toMatchObject({ patched: 1 });
    const [ev] = fake.ours(CAL);
    expect(ev.summary).toBe("Corte de pelo — Pedro Pérez");
    expect(ev.description).toContain("Personas: 3");
    await admin.query("UPDATE bookings SET notes = 'solo una nota interna' WHERE id = $1", [id]);
    expect(await mirror()).toMatchObject({ patched: 0 });
  });

  it("movida a otro recurso: se borra del calendario del recurso anterior", async () => {
    const id = await create();
    await mirror();
    const [beto] = await q("INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', 'Beto') RETURNING id", [IDS.tenantB, IDS.locB]);
    await admin.query("UPDATE booking_resources SET resource_id = $2 WHERE booking_id = $1", [id, beto.id]);
    expect(await mirror()).toMatchObject({ deleted: 1 });
    expect(fake.ours(CAL)).toHaveLength(0);
  });

  it("las terminadas con normalidad (completed) se dejan; las de hace más de un día no se crean", async () => {
    const id = await create("09:00", TUE); // luego se retrasa en el tiempo a mano
    await admin.query("UPDATE bookings SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, ny("2026-10-08", "09:00"), ny("2026-10-08", "09:45")]);
    await admin.query("UPDATE booking_resources SET period = tstzrange($2, $3, '[)') WHERE booking_id = $1", [id, ny("2026-10-08", "09:00"), ny("2026-10-08", "09:45")]);
    await mirror();
    expect(fake.ours(CAL)).toHaveLength(0); // demasiado vieja
    const recent = await create("10:00", TUE);
    await mirror();
    expect(fake.ours(CAL)).toHaveLength(1);
    await admin.query("UPDATE bookings SET status = 'completed' WHERE id = $1", [recent]);
    await mirror();
    expect(fake.ours(CAL)).toHaveLength(1); // no se borra el historial
  });

  it("el vínculo sin 'copiar reservas' no hace nada", async () => {
    await create();
    await admin.query("UPDATE calendar_links SET mirror = false WHERE id = $1", [link]);
    expect(await mirror()).toMatchObject({ status: "skipped" });
    expect(fake.calls).toHaveLength(0);
  });

  it("copia inicial por lotes acotados (25) hasta terminar", async () => {
    const [c] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, '+13055550100', 'Masivo') RETURNING id", [IDS.tenantB]);
    for (let i = 0; i < 30; i++) {
      const day = DateTime.fromISO("2026-10-14", { zone: NY }).plus({ days: i }).toISODate()!;
      const [b] = await q(
        `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
         VALUES ($1, $2, $3, $4, $5, $6, 1, 'confirmed', 'staff') RETURNING id`,
        [IDS.tenantB, IDS.locB, IDS.corte, c.id, ny(day, "10:00"), ny(day, "10:45")],
      );
      await q("INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period) VALUES ($1, $2, $3, tstzrange($4, $5, '[)'))", [b.id, IDS.ana, IDS.tenantB, ny(day, "10:00"), ny(day, "10:45")]);
    }
    expect(await mirror()).toMatchObject({ created: 25, remaining: 5 });
    expect(await mirror()).toMatchObject({ created: 5, remaining: 0 });
    expect(fake.ours(CAL)).toHaveLength(30);
  });

  it("el espejo no bloquea la agenda: con importación activa, sus propios eventos se ignoran", async () => {
    await admin.query("UPDATE calendar_links SET import = true WHERE id = $1", [link]);
    await create("13:00");
    await mirror();
    fake.put(CAL, { start: { dateTime: ny(TUE, "09:00").toISOString() }, end: { dateTime: ny(TUE, "09:30").toISOString() } }); // uno del negocio
    await sync.syncLink(IDS.tenantB, link);
    const busy = await q("SELECT lower(period) AS s FROM external_busy WHERE link_id = $1", [link]);
    expect(busy).toHaveLength(1);
    expect(busy[0].s).toEqual(ny(TUE, "09:00"));
  });
});

describe("evento borrado en Google por el negocio", () => {
  it("no se recrea mientras la reserva no cambie; si cambia, se vuelve a crear", async () => {
    const id = await create();
    await mirror();
    const evId = fake.ours(CAL)[0].id;
    fake.remove(CAL, evId);

    await admin.query("UPDATE bookings SET guest_name = 'Pedro S.' WHERE id = $1", [id]);
    await mirror(); // el parche da 404: queda desprendido
    expect((await rows())[0].detached).toBe(true);
    const created = posts();
    await mirror();
    await mirror();
    expect(posts()).toBe(created); // sin recrear
    expect(fake.ours(CAL)).toHaveLength(0);

    await admin.query("UPDATE bookings SET guest_name = 'Pedro Sánchez' WHERE id = $1", [id]);
    expect(await mirror()).toMatchObject({ created: 1 });
    expect(fake.ours(CAL)).toHaveLength(1);
    expect((await rows())[0].detached).toBe(false);
  });

  it("cancelar una reserva cuyo evento ya no existe limpia la fila sin error", async () => {
    const id = await create();
    await mirror();
    fake.remove(CAL, fake.ours(CAL)[0].id);
    await svc.staffCancel(staff(), id);
    expect(await mirror()).toMatchObject({ ok: true, deleted: 1 });
    expect(await rows()).toHaveLength(0);
  });
});

describe("fallas de Google al copiar", () => {
  it("500: no lanza, anota el intento y espera con retroceso exponencial; luego se recupera", async () => {
    const id = await create();
    fake.failNext((c) => c.method === "POST", 500, { times: 2 });
    expect(await mirror()).toMatchObject({ ok: false, status: "retry", failed: 1 });
    let [r] = await rows();
    expect(r).toMatchObject({ booking_id: id, external_event_id: null, attempts: 1 });
    expect(r.next_attempt_at).toEqual(new Date(now.getTime() + 60_000));
    expect(r.last_error).toBeTruthy();

    const calls = fake.calls.length;
    expect(await mirror()).toMatchObject({ created: 0, failed: 0 }); // todavía en espera
    expect(fake.calls.length).toBe(calls);

    now = new Date(now.getTime() + 61_000);
    expect(await mirror()).toMatchObject({ failed: 1 });
    [r] = await rows();
    expect(r.attempts).toBe(2);
    expect(r.next_attempt_at).toEqual(new Date(now.getTime() + 120_000));

    now = new Date(now.getTime() + 121_000);
    expect(await mirror()).toMatchObject({ ok: true, created: 1, failed: 0 });
    [r] = await rows();
    expect(r).toMatchObject({ attempts: 0, next_attempt_at: null, last_error: null });
    expect(r.external_event_id).toBeTruthy();
  });

  it("429 respeta Retry-After", async () => {
    await create();
    fake.failNext((c) => c.method === "POST", 429, { headers: { "Retry-After": "900" } });
    await mirror();
    const [r] = await rows();
    expect(r.next_attempt_at).toEqual(new Date(now.getTime() + 900_000));
  });

  it("una reserva que falla no frena a las demás", async () => {
    await create("10:00");
    await create("13:00", TUE, "Rosa");
    fake.failNext((c) => c.method === "POST", 500, { times: 1 });
    expect(await mirror()).toMatchObject({ created: 1, failed: 1 });
    expect(fake.ours(CAL)).toHaveLength(1);
  });

  it("token revocado: conexión revocada, vínculos en error y una sola ronda (sin tormenta)", async () => {
    await create("10:00");
    await create("13:00", TUE, "Rosa");
    fake.revoked = true;
    expect(await mirror()).toMatchObject({ ok: false, status: "revoked" });
    expect((await q("SELECT status FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantB]))[0].status).toBe("revoked");
    expect((await q("SELECT status FROM calendar_links WHERE id = $1", [link]))[0].status).toBe("error");
    expect(fake.tokenCalls).toBe(1);
    expect(await mirror()).toMatchObject({ status: "skipped" });
    expect(fake.tokenCalls).toBe(1);
  });

  it("sin permiso de escritura (403): el vínculo queda en error legible", async () => {
    await create();
    fake.failNext((c) => c.method === "POST", 403, { body: { error: { code: 403, errors: [{ reason: "forbiddenForServiceAccounts" }] } } });
    expect(await mirror()).toMatchObject({ ok: false, status: "error" });
    const [l] = await q("SELECT status, last_error FROM calendar_links WHERE id = $1", [link]);
    expect(l.status).toBe("error");
    expect(l.last_error).toMatch(/permiso/i);
  });
});
