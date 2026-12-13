import { randomBytes } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BookingService,
  CalendarSyncService,
  eventBusyPeriod,
  findAvailableSlots,
  googleClientFactory,
  saveConnection,
  withTenant,
  type ConversationContext,
  type StaffContext,
} from "../../src/index.js";
import { getMetrics } from "../../src/merchant/metrics.js";
import { dayAgenda } from "../../src/merchant/read.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Importación de Google Calendar -> external_busy y su efecto en la disponibilidad (salón y restaurante de
 * los fixtures, en Nueva York). El hotel (estadías) y el espejo tienen sus propios archivos.
 */

const NY = "America/New_York";
const TUE = "2026-10-13";
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();
const CAL = "ana@salon.test";
const KEY = randomBytes(32).toString("base64");

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let fake: FakeGoogle;
let svc: BookingService;
let sync: CalendarSyncService;
let linkAna: string;

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const ctx = (phone = "+13055550001"): ConversationContext => ({ tenantId: IDS.tenantB, locationId: IDS.locB, verifiedPhone: phone, channel: "whatsapp" });
const staff = (): StaffContext => ({ tenantId: IDS.tenantB, locationId: IDS.locB, userId: "u1" });
const times = async () =>
  (await svc.checkAvailability(ctx(), { serviceId: IDS.corte, date: TUE, partySize: 1, maxResults: 200 })).slots.map((s) => s.time);
const busyRows = (linkId = linkAna) =>
  q("SELECT external_event_id, lower(period) AS s, upper(period) AS e FROM external_busy WHERE link_id = $1 ORDER BY lower(period)", [linkId]);
const iso = (d: Date) => d.toISOString();

async function connect(tenantId: string) {
  await saveConnection(app, tenantId, { accountEmail: "dueno@test.cl", refreshToken: "refresh-1" }, KEY);
}
async function link(tenantId: string, resourceId: string, calendarId: string, opts: { import?: boolean; mirror?: boolean } = {}) {
  const [r] = await q(
    `INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, calendar_name, import, mirror) VALUES ($1, $2, $3, $3, $4, $5) RETURNING id`,
    [tenantId, resourceId, calendarId, opts.import ?? true, opts.mirror ?? false],
  );
  return r.id as string;
}
const timed = (date: string, from: string, to: string, extra: Record<string, unknown> = {}) => ({
  start: { dateTime: ny(date, from).toISOString() },
  end: { dateTime: ny(date, to).toISOString() },
  ...extra,
});

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 }); // rol sin BYPASSRLS
  await seed(admin);
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE booking_calendar_events, external_busy, calendar_links, calendar_connections CASCADE");
  await admin.query("UPDATE booking_policies SET pacing_max_covers = NULL WHERE tenant_id = $1", [IDS.tenantA]);
  now = ny("2026-10-12", "12:00");
  fake = new FakeGoogle();
  svc = new BookingService(app, () => now);
  sync = new CalendarSyncService({
    db: app,
    clientFor: googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() }),
    clock: () => now,
  });
  await connect(IDS.tenantB);
  linkAna = await link(IDS.tenantB, IDS.ana, CAL);
});

describe("eventBusyPeriod (regla de evento -> ocupación)", () => {
  const allDay = (s: string, e: string) => ({ id: "x", start: { date: s }, end: { date: e } });
  it("día completo: medianoche local a medianoche local del día de fin (exclusivo), en cualquier zona", () => {
    // Tokio (UTC+9)
    expect(eventBusyPeriod(allDay("2026-10-12", "2026-10-13"), "Asia/Tokyo")).toEqual({
      start: new Date("2026-10-11T15:00:00Z"),
      end: new Date("2026-10-12T15:00:00Z"),
    });
    // Santiago en octubre (UTC-3)
    expect(eventBusyPeriod(allDay("2026-10-12", "2026-10-14"), "America/Santiago")).toEqual({
      start: new Date("2026-10-12T03:00:00Z"),
      end: new Date("2026-10-14T03:00:00Z"),
    });
    // el día que Nueva York retrasa el reloj dura 25 horas
    const p = eventBusyPeriod(allDay("2026-11-01", "2026-11-02"), NY)!;
    expect((p.end.getTime() - p.start.getTime()) / 3600_000).toBe(25);
  });
  it("sin fecha de fin, un día; fin inválido, un día", () => {
    expect(eventBusyPeriod({ id: "x", start: { date: "2026-10-12" } }, "UTC")!.end).toEqual(new Date("2026-10-13T00:00:00Z"));
    expect(eventBusyPeriod(allDay("2026-10-12", "2026-10-10"), "UTC")!.end).toEqual(new Date("2026-10-13T00:00:00Z"));
  });
  it("ignora cancelados, libres, propios y los de horas inválidas", () => {
    const t = { start: { dateTime: "2026-10-12T10:00:00Z" }, end: { dateTime: "2026-10-12T11:00:00Z" } };
    expect(eventBusyPeriod({ id: "a", ...t }, "UTC")).not.toBeNull();
    expect(eventBusyPeriod({ id: "a", status: "cancelled", ...t }, "UTC")).toBeNull();
    expect(eventBusyPeriod({ id: "a", transparency: "transparent", ...t }, "UTC")).toBeNull();
    expect(eventBusyPeriod({ id: "a", extendedProperties: { private: { hablahoraBooking: "b1" } }, ...t }, "UTC")).toBeNull();
    expect(eventBusyPeriod({ id: "a", start: t.end, end: t.start }, "UTC")).toBeNull();
    expect(eventBusyPeriod({ id: "a" }, "UTC")).toBeNull();
  });
});

describe("importación (syncLink)", () => {
  it("la primera vez trae la ventana de hoy al máximo de anticipación y fija el syncToken", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    fake.put(CAL, timed("2026-10-13", "15:00", "16:00", { summary: "Cita fuera" })); // dentro de la ventana
    fake.put(CAL, { start: { dateTime: ny("2027-03-01", "10:00").toISOString() }, end: { dateTime: ny("2027-03-01", "11:00").toISOString() } }); // más allá de 60 días
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: true, status: "synced", full: true, upserted: 2 });
    const first = fake.callsTo("GET", "/events")[0];
    // hoy a las 00:00 locales y 60 días + 1 (hasta el final del último día reservable)
    expect(first.query.timeMin).toBe(ny("2026-10-12", "00:00").toISOString());
    expect(first.query.timeMax).toBe(ny("2026-12-12", "00:00").toISOString());
    expect(first.query.singleEvents).toBe("true");
    const [l] = await q("SELECT sync_token, full_synced_at, last_synced_at, attempts, status, next_sync_at FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.sync_token).toMatch(/^st-/);
    expect(l.status).toBe("ok");
    expect(l.attempts).toBe(0);
    expect(l.next_sync_at).toEqual(new Date(now.getTime() + 120_000));
  });

  it("usa el max_advance_days de la política del sitio del recurso", async () => {
    await admin.query("UPDATE booking_policies SET max_advance_days = 10 WHERE tenant_id = $1", [IDS.tenantB]);
    await sync.syncLink(IDS.tenantB, linkAna);
    expect(fake.callsTo("GET", "/events")[0].query.timeMax).toBe(ny("2026-10-23", "00:00").toISOString());
  });

  it("el bloqueo quita los horarios que toca (sin buffer) y deja libres los contiguos", async () => {
    expect(await times()).toContain("10:00");
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    const t = await times();
    for (const busy of ["09:30", "09:45", "10:00", "10:15", "10:30", "10:45"]) expect(t).not.toContain(busy);
    expect(t).toContain("09:15"); // 9:15-10:00 termina justo cuando empieza el evento
    expect(t).toContain("11:00"); // empieza justo cuando termina
  });

  it("incremental: usa el syncToken sin ventana, agrega, mueve y borra", async () => {
    const a = fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    const b = fake.put(CAL, timed(TUE, "14:00", "15:00"));
    let r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ status: "synced", full: false, upserted: 1 });
    const call = fake.callsTo("GET", "/events").at(-1)!;
    expect(call.query.syncToken).toMatch(/^st-/);
    expect(call.query.timeMin).toBeUndefined();
    expect(await busyRows()).toHaveLength(2);

    fake.put(CAL, { ...a, ...timed(TUE, "12:00", "13:00") }); // movido
    await sync.syncLink(IDS.tenantB, linkAna);
    expect((await busyRows()).map((x) => iso(x.s))).toEqual([iso(ny(TUE, "12:00")), iso(ny(TUE, "14:00"))]);
    expect(await times()).toContain("10:00");

    fake.remove(CAL, a.id);
    fake.remove(CAL, b.id);
    r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r.removed).toBe(2);
    expect(await busyRows()).toHaveLength(0);
  });

  it("un sondeo sin cambios no escribe filas ni falla", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: true, status: "synced", upserted: 0, removed: 0 });
    expect(await busyRows()).toHaveLength(1);
  });

  it("410: rehace todo en una transacción (lo que ya no existe desaparece)", async () => {
    const a = fake.put(CAL, timed(TUE, "10:00", "11:00"));
    fake.put(CAL, timed(TUE, "14:00", "15:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    fake.remove(CAL, a.id);
    fake.expireSyncTokens = true;
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: true, status: "synced", full: true });
    expect((await busyRows()).map((x) => iso(x.s))).toEqual([iso(ny(TUE, "14:00"))]);
    fake.expireSyncTokens = false;
    const [l] = await q("SELECT sync_token FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.sync_token).toMatch(/^st-/);
  });

  it("repaso completo diario: la ventana vieja del token no se arrastra para siempre", async () => {
    await sync.syncLink(IDS.tenantB, linkAna);
    now = new Date(now.getTime() + 25 * 3600_000);
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r.full).toBe(true);
  });

  it("día completo: bloquea el día entero en la zona del recurso", async () => {
    fake.put(CAL, { start: { date: TUE }, end: { date: "2026-10-14" } });
    await sync.syncLink(IDS.tenantB, linkAna);
    const [row] = await busyRows();
    expect(iso(row.s)).toBe("2026-10-13T04:00:00.000Z"); // 00:00 EDT
    expect(iso(row.e)).toBe("2026-10-14T04:00:00.000Z");
    expect(await times()).toEqual([]);
  });

  it("cancelados, 'libre', propios y la reserva que luego pasa a 'libre' no bloquean", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00", { transparency: "transparent" }));
    fake.put(CAL, timed(TUE, "11:00", "12:00", { status: "cancelled" }));
    fake.put(CAL, timed(TUE, "12:00", "13:00", { extendedProperties: { private: { hablahoraBooking: "b-1" } } }));
    const busy = fake.put(CAL, timed(TUE, "15:00", "16:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    expect(await busyRows()).toHaveLength(1);
    // si el evento pasa a "libre", se libera
    fake.put(CAL, { ...busy, transparency: "transparent" });
    await sync.syncLink(IDS.tenantB, linkAna);
    expect(await busyRows()).toHaveLength(0);
  });

  it("nunca guarda títulos, descripciones ni invitados", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00", { summary: "Dra. Pérez - biopsia confidencial", description: "diagnóstico secreto", attendees: [{ email: "paciente@x.cl" }] }));
    await sync.syncLink(IDS.tenantB, linkAna);
    const dump: string[] = [];
    for (const t of ["external_busy", "calendar_links", "calendar_connections", "booking_calendar_events"]) {
      for (const r of await q(`SELECT row_to_json(x)::text AS j FROM ${t} x`)) dump.push(r.j);
    }
    const text = dump.join("\n");
    for (const secret of ["biopsia", "Pérez", "diagnóstico", "paciente@x.cl"]) expect(text).not.toContain(secret);
    const cols = await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'external_busy' ORDER BY 1");
    expect(cols.map((c) => c.column_name)).toEqual(["external_event_id", "id", "link_id", "period", "resource_id", "tenant_id", "updated_at"]);
  });

  it("apagar la importación borra los bloqueos del vínculo", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    await admin.query("UPDATE calendar_links SET import = false WHERE id = $1", [linkAna]);
    // mientras tanto no cuenta aunque la fila siga allí
    expect(await times()).toContain("10:00");
    expect((await sync.syncLink(IDS.tenantB, linkAna)).status).toBe("skipped");
    expect(await busyRows()).toHaveLength(0);
  });
});

describe("fallas de Google", () => {
  it("500: retroceso exponencial, el estado sigue ok y no pierde lo importado", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    fake.failNext((c) => c.path.includes("/events"), 500, { times: 10 });
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: false, status: "retry" });
    let [l] = await q("SELECT status, attempts, next_sync_at, last_error FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l).toMatchObject({ status: "ok", attempts: 1 });
    expect(l.next_sync_at).toEqual(new Date(now.getTime() + 60_000));
    expect(l.last_error).toBeTruthy();
    await sync.syncLink(IDS.tenantB, linkAna);
    [l] = await q("SELECT attempts, next_sync_at FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.attempts).toBe(2);
    expect(l.next_sync_at).toEqual(new Date(now.getTime() + 120_000));
    expect(await busyRows()).toHaveLength(1); // el bloqueo sigue
  });

  it("al recuperarse Google, los intentos vuelven a cero", async () => {
    fake.failNext((c) => c.path.includes("/events"), 500, { times: 1 });
    expect((await sync.syncLink(IDS.tenantB, linkAna)).status).toBe("retry");
    expect((await sync.syncLink(IDS.tenantB, linkAna)).status).toBe("synced");
    const [l] = await q("SELECT attempts, last_error FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l).toEqual({ attempts: 0, last_error: null });
  });

  it("429 con Retry-After manda sobre el retroceso", async () => {
    fake.failNext((c) => c.path.includes("/events"), 429, { headers: { "Retry-After": "600" } });
    await sync.syncLink(IDS.tenantB, linkAna);
    const [l] = await q("SELECT next_sync_at FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.next_sync_at).toEqual(new Date(now.getTime() + 600_000));
  });

  it("token revocado: conexión 'revoked', vínculos en error y sin tormenta de reintentos", async () => {
    fake.revoked = true;
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: false, status: "revoked" });
    const [c] = await q("SELECT status, last_error FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantB]);
    expect(c.status).toBe("revoked");
    const [l] = await q("SELECT status FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.status).toBe("error");
    const tokenCalls = fake.tokenCalls;
    for (let i = 0; i < 3; i++) expect((await sync.syncLink(IDS.tenantB, linkAna)).status).toBe("skipped");
    expect(fake.tokenCalls).toBe(tokenCalls);
    expect(await q("SELECT * FROM calendar_sync_due($1, 50)", [new Date(now.getTime() + 3600_000)])).toHaveLength(0);
  });

  it("calendario inexistente o sin permiso: el vínculo queda en error legible", async () => {
    fake.failNext((c) => c.path.includes("/events"), 404, { body: { error: { code: 404, errors: [{ reason: "notFound" }] } } });
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r.status).toBe("error");
    const [l] = await q("SELECT status, last_error FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.status).toBe("error");
    expect(l.last_error).toMatch(/calendario/i);
  });

  it("más páginas que el máximo: el vínculo queda en error y NO se toca lo importado (todo o nada)", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    expect(await busyRows()).toHaveLength(1);
    const [before] = await q("SELECT sync_token, full_synced_at FROM calendar_links WHERE id = $1", [linkAna]);
    // 51 eventos de a una página: una más que el máximo (50), así que quedaría una lista parcial
    fake.pageSize = 1;
    for (let i = 0; i < 51; i++) fake.put(CAL, timed("2026-10-14", "10:00", "11:00"));
    now = new Date(now.getTime() + 25 * 3600_000); // toca el repaso completo
    const r = await sync.syncLink(IDS.tenantB, linkAna);
    expect(r).toMatchObject({ ok: false, status: "error" });
    expect(r.error).toMatch(/demasiados eventos/);
    const [l] = await q("SELECT status, last_error, sync_token, full_synced_at FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l.status).toBe("error");
    expect(l.last_error).toMatch(/demasiados eventos en la ventana/);
    expect(l.sync_token).toBe(before.sync_token);
    expect(l.full_synced_at).toEqual(before.full_synced_at);
    expect(await busyRows()).toHaveLength(1); // intacto
  });

  it("si cambian el calendario del vínculo mientras se espera a Google, lo traído se descarta", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    const inner = googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() });
    const racing = new CalendarSyncService({
      db: app,
      clock: () => now,
      clientFor: async (t) => {
        const c = await inner(t);
        return {
          listEvents: async (a) => {
            const out = await c.listEvents(a);
            await admin.query("UPDATE calendar_links SET calendar_id = 'otro@salon.test', sync_token = NULL WHERE id = $1", [linkAna]);
            return out;
          },
          findEventByBooking: (cal, id) => c.findEventByBooking(cal, id),
          insertEvent: (cal, e) => c.insertEvent(cal, e),
          patchEvent: (cal, id, e) => c.patchEvent(cal, id, e),
          deleteEvent: (cal, id) => c.deleteEvent(cal, id),
        };
      },
    });
    expect(await racing.syncLink(IDS.tenantB, linkAna)).toMatchObject({ ok: true, status: "skipped" });
    expect(await busyRows()).toHaveLength(0); // nada del calendario anterior
    const [l] = await q("SELECT calendar_id, sync_token FROM calendar_links WHERE id = $1", [linkAna]);
    expect(l).toEqual({ calendar_id: "otro@salon.test", sync_token: null });
  });

  it("si apagan la importación mientras se espera a Google, no se escribe nada", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    const inner = googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() });
    const racing = new CalendarSyncService({
      db: app,
      clock: () => now,
      clientFor: async (t) => {
        const c = await inner(t);
        return {
          listEvents: async (a) => {
            const out = await c.listEvents(a);
            await admin.query("UPDATE calendar_links SET import = false WHERE id = $1", [linkAna]);
            return out;
          },
          findEventByBooking: (cal, id) => c.findEventByBooking(cal, id),
          insertEvent: (cal, e) => c.insertEvent(cal, e),
          patchEvent: (cal, id, e) => c.patchEvent(cal, id, e),
          deleteEvent: (cal, id) => c.deleteEvent(cal, id),
        };
      },
    });
    expect(await racing.syncLink(IDS.tenantB, linkAna)).toMatchObject({ ok: true, status: "skipped" });
    expect(await busyRows()).toHaveLength(0);
  });

  it("nunca lanza, ni con una base rota", async () => {
    const broken = new CalendarSyncService({ db: { connect: async () => { throw new Error("sin base"); } } as unknown as pg.Pool, clientFor: async () => { throw new Error("x"); } });
    await expect(broken.syncLink(IDS.tenantB, linkAna)).resolves.toMatchObject({ ok: false, status: "error" });
    await expect(broken.mirrorLink(IDS.tenantB, linkAna)).resolves.toMatchObject({ ok: false });
    await expect(sync.syncLink(IDS.tenantB, "00000000-0000-4000-8000-000000000000")).resolves.toMatchObject({ ok: false });
  });
});

describe("disponibilidad con bloqueos externos", () => {
  it("mesas: el bloqueo de una mesa deja la otra; con las dos, sin horario", async () => {
    await connect(IDS.tenantA);
    const l1 = await link(IDS.tenantA, IDS.mesa1, "mesa1@cal");
    const l2 = await link(IDS.tenantA, IDS.mesa2, "mesa2@cal");
    const day = "2026-10-13";
    const slots = async () =>
      (await svc.checkAvailability({ tenantId: IDS.tenantA, locationId: IDS.locA, verifiedPhone: "+13055550009", channel: "whatsapp" }, { serviceId: IDS.cena, date: day, partySize: 2, maxResults: 200 })).slots;
    expect((await slots()).map((s) => s.time)).toContain("20:00");
    fake.put("mesa1@cal", timed(day, "20:00", "21:00"));
    await sync.syncLink(IDS.tenantA, l1);
    const one = (await slots()).find((s) => s.time === "20:00");
    expect(one?.resourceName).toBe("Mesa 2");
    fake.put("mesa2@cal", timed(day, "19:00", "22:00"));
    await sync.syncLink(IDS.tenantA, l2);
    expect((await slots()).map((s) => s.time)).not.toContain("20:00");
  });

  it("no cuenta en el tope de cubiertos (pacing) aunque se le dé tamaño", () => {
    const base = {
      timezone: NY,
      date: TUE,
      partySize: 2,
      now,
      service: { id: "s", resourceKind: "table", durationMin: 60, bufferAfterMin: 0, resourceIds: ["m1"] },
      resources: [{ id: "m1", kind: "table", capacityMin: 1, capacityMax: 4, isActive: true }],
      rules: [{ resourceId: null, weekday: 2 as const, startTime: "18:00", endTime: "22:00" }],
      exceptions: [],
      policy: { slotIntervalMin: 60, minLeadTimeMin: 0, maxAdvanceDays: 30, pacingMaxCovers: 4 },
    };
    const external = { bookingId: null, resourceId: "other", start: ny(TUE, "20:00"), end: ny(TUE, "21:00"), bookingStartsAt: ny(TUE, "20:00"), partySize: 99, external: true };
    const r = findAvailableSlots({ ...base, busy: [external] });
    expect(r.slots.map((s) => s.localTime)).toContain("20:00");
  });

  it("las reservas del equipo fuera de horario también chocan, con motivo claro, y no se pisa la original", async () => {
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    await sync.syncLink(IDS.tenantB, linkAna);
    const input = { serviceId: IDS.corte, date: TUE, time: "10:15", customer: { name: "Pedro", phone: "+13055550002" }, outsideHours: true };
    expect(await svc.staffCreateBooking(staff(), input)).toEqual({ ok: false, reason: "external_busy" });
    expect(await svc.staffCreateBooking(staff(), { ...input, outsideHours: false })).toMatchObject({ ok: false, reason: "slot_unavailable" });
    expect(await q("SELECT 1 FROM bookings WHERE tenant_id = $1", [IDS.tenantB])).toHaveLength(0);

    // mover una reserva existente a una hora bloqueada falla y la reserva sigue intacta
    const ok = await svc.staffCreateBooking(staff(), { ...input, time: "13:00" });
    expect(ok.ok).toBe(true);
    const id = (ok as { booking: { id: string } }).booking.id;
    const moved = await svc.staffReschedule(staff(), id, { date: TUE, time: "10:15", outsideHours: true });
    expect(moved).toEqual({ ok: false, reason: "external_busy" });
    const [b] = await q("SELECT status, starts_at FROM bookings WHERE id = $1", [id]);
    expect(b.status).toBe("confirmed");
    expect(b.starts_at).toEqual(ny(TUE, "13:00"));
    expect(await q("SELECT 1 FROM booking_resources WHERE booking_id = $1 AND is_active", [id])).toHaveLength(1);
  });

  it("agenda (salvo sus bloques grises), métricas y 'mis reservas' no cambian por los bloqueos externos", async () => {
    const held = await svc.holdSlot(ctx("+13055550002"), { serviceId: IDS.corte, date: TUE, time: "13:00", partySize: 1, customerName: "Pedro" });
    expect(held.ok).toBe(true);
    await svc.confirmBooking(ctx("+13055550002"), (held as { booking: { id: string } }).booking.id);
    const mine = JSON.stringify(await svc.listMyBookings(ctx("+13055550002")));
    const read = () =>
      withTenant(app, IDS.tenantB, async (tx) => ({
        agenda: await dayAgenda(tx, TUE, now),
        metrics: await getMetrics(tx, { from: "2026-10-12", to: "2026-10-18" }),
      }), { locationId: IDS.locB });
    // las reservas, horarios y métricas no cambian; la agenda solo suma `busy` (ver el describe de bloques)
    const strip = (r: Awaited<ReturnType<typeof read>>) => JSON.stringify({ ...r, agenda: { ...r.agenda, busy: [] } });
    const before = strip(await read());
    fake.put(CAL, timed(TUE, "10:00", "11:00"));
    fake.put(CAL, { start: { date: "2026-10-14" }, end: { date: "2026-10-15" } });
    await sync.syncLink(IDS.tenantB, linkAna);
    expect(await busyRows()).toHaveLength(2);
    expect(strip(await read())).toBe(before);
    expect(JSON.stringify(await svc.listMyBookings(ctx("+13055550002")))).toBe(mine);
    expect(await svc.listMyBookings(ctx("+13055550002"))).toHaveLength(1);
    expect(await svc.listMyBookings(ctx("+13055550077"))).toHaveLength(0);
  });
});

describe("trigger de booking_resources y carreras", () => {
  const insertBooking = async (resourceId: string, from: string, to: string, opts: { active?: boolean } = {}) => {
    const [c] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, $2, 'T') RETURNING id", [IDS.tenantB, `+1305${Math.floor(Math.random() * 1e7)}`]);
    const [b] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 'confirmed', 'staff') RETURNING id`,
      [IDS.tenantB, IDS.locB, IDS.corte, c.id, ny(TUE, from), ny(TUE, to)],
    );
    return { id: b.id as string, insert: (tx: pg.PoolClient) =>
      tx.query("INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period, is_active) VALUES ($1, $2, $3, tstzrange($4, $5, '[)'), $6)", [b.id, resourceId, IDS.tenantB, ny(TUE, from), ny(TUE, to), opts.active ?? true]) };
  };

  beforeEach(async () => {
    await admin.query(
      "INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, 'e1', tstzrange($4, $5, '[)'))",
      [IDS.tenantB, IDS.ana, linkAna, ny(TUE, "10:00"), ny(TUE, "11:00")],
    );
  });

  it("rechaza una reserva activa que solapa y deja pasar la contigua, la inactiva y otra hora", async () => {
    const run = (from: string, to: string, active = true) =>
      insertBooking(IDS.ana, from, to, { active }).then((b) => withTenant(app, IDS.tenantB, (tx) => b.insert(tx)));
    await expect(run("10:30", "11:30")).rejects.toMatchObject({ code: "23P01", message: expect.stringContaining("calendario externo") });
    await expect(run("09:00", "10:01")).rejects.toMatchObject({ code: "23P01" });
    await run("09:00", "10:00"); // termina justo al empezar el evento
    await run("11:00", "12:00");
    await run("10:00", "11:00", false); // inactiva: no choca
  });

  it("cancelar (is_active=false) una reserva que ya solapaba no se bloquea", async () => {
    // reserva previa al bloqueo: se insertó con la fila externa recién borrada
    await admin.query("DELETE FROM external_busy");
    const b = await insertBooking(IDS.ana, "10:00", "10:45");
    await withTenant(app, IDS.tenantB, (tx) => b.insert(tx));
    await admin.query(
      "INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, 'e2', tstzrange($4, $5, '[)'))",
      [IDS.tenantB, IDS.ana, linkAna, ny(TUE, "10:00"), ny(TUE, "11:00")],
    );
    await withTenant(app, IDS.tenantB, async (tx) => {
      await tx.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [b.id]);
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [b.id]);
    });
  });

  it("otro recurso sin bloqueo no se afecta", async () => {
    await withTenant(app, IDS.tenantB, async () => {});
    const [r2] = await q(`INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', 'Beto') RETURNING id`, [IDS.tenantB, IDS.locB]);
    const b = await insertBooking(r2.id, "10:00", "10:45");
    await withTenant(app, IDS.tenantB, (tx) => b.insert(tx));
  });

  it("carrera: un bloqueo importado a medio commit gana a la reserva que ya revisó la disponibilidad", async () => {
    // el choque ya está en external_busy desde el beforeEach; aquí uno nuevo, a las 14:00, se escribe sin confirmar
    const importer = await app.connect();
    try {
      await importer.query("BEGIN");
      await importer.query("SELECT set_config('app.tenant_id', $1, true)", [IDS.tenantB]);
      await importer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`calendar_busy:${IDS.ana}`]);
      await importer.query(
        "INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, 'e-race', tstzrange($4, $5, '[)'))",
        [IDS.tenantB, IDS.ana, linkAna, ny(TUE, "14:00"), ny(TUE, "15:00")],
      );
      let settled = false;
      const hold = svc.holdSlot(ctx("+13055550044"), { customerName: "Cliente", serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 }).finally(() => {
        settled = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false); // el trigger espera el candado del importador
      await importer.query("COMMIT");
      const result = await hold;
      expect(result).toMatchObject({ ok: false, reason: "slot_taken" });
    } finally {
      importer.release();
    }
    expect(await q("SELECT 1 FROM booking_resources WHERE resource_id = $1 AND is_active AND period && tstzrange($2, $3)", [IDS.ana, ny(TUE, "14:00"), ny(TUE, "15:00")])).toHaveLength(0);
  });

  it("carrera: la reserva que entra antes gana y la importación espera (sin doble ocupación silenciosa)", async () => {
    const booker = await app.connect();
    try {
      await booker.query("BEGIN");
      await booker.query("SELECT set_config('app.tenant_id', $1, true)", [IDS.tenantB]);
      const b = await insertBooking(IDS.ana, "15:00", "15:45");
      await b.insert(booker); // toma el candado del recurso y no confirma todavía
      fake.put(CAL, timed(TUE, "15:00", "16:00"));
      let done = false;
      const importing = sync.syncLink(IDS.tenantB, linkAna).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false);
      await booker.query("COMMIT");
      expect(await importing).toMatchObject({ ok: true, status: "synced" });
    } finally {
      booker.release();
    }
    // la reserva sigue (una realidad que el negocio creó en Google después) y el bloqueo quedó registrado
    expect(await q("SELECT 1 FROM external_busy WHERE link_id = $1 AND lower(period) = $2", [linkAna, ny(TUE, "15:00")])).toHaveLength(1);
  });

  it("carrera con dos recursos: el hold prueba el siguiente cuando el primero se bloquea a medias", async () => {
    await connect(IDS.tenantA);
    const l1 = await link(IDS.tenantA, IDS.mesa1, "mesa1@cal");
    const importer = await app.connect();
    const day = "2026-10-13";
    try {
      await importer.query("BEGIN");
      await importer.query("SELECT set_config('app.tenant_id', $1, true)", [IDS.tenantA]);
      await importer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`calendar_busy:${IDS.mesa1}`]);
      await importer.query(
        "INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, 'r1', tstzrange($4, $5, '[)'))",
        [IDS.tenantA, IDS.mesa1, l1, ny(day, "20:00"), ny(day, "21:00")],
      );
      const hold = svc.holdSlot({ tenantId: IDS.tenantA, locationId: IDS.locA, verifiedPhone: "+13055550045", channel: "whatsapp" }, { customerName: "Cliente", serviceId: IDS.cena, date: day, time: "20:00", partySize: 2 });
      await new Promise((r) => setTimeout(r, 400));
      await importer.query("COMMIT");
      const r = await hold;
      expect(r.ok).toBe(true);
      expect((r as { booking: { resourceNames: string[] } }).booking.resourceNames).toEqual(["Mesa 2"]);
    } finally {
      importer.release();
    }
  });
});

describe("agenda: bloques de Google (solo recurso y tramo)", () => {
  const LOC2 = "b0000000-0000-4000-8000-0000000000a2";
  const ZOE = "b0000000-0000-4000-8000-0000000000a3";
  const read = (tenant: string, date: string, locationId: string | null = null) =>
    withTenant(app, tenant, (tx) => dayAgenda(tx, date, now, locationId), { locationId: tenant === IDS.tenantB ? IDS.locB : IDS.locA });
  const busy = async (resource: string, linkId: string, tenant: string, from: Date, to: Date, ev: string) =>
    q(`INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, $4, tstzrange($5, $6))`, [
      tenant,
      resource,
      linkId,
      ev,
      from,
      to,
    ]);
  const min = (date: string, time: string) => Math.round((ny(date, time).getTime() - ny(date, "00:00").getTime()) / 60_000);

  beforeEach(async () => {
    await q("DELETE FROM resource_locations WHERE location_id = $1", [LOC2]);
    await q("DELETE FROM resources WHERE id = $1", [ZOE]);
    await q("DELETE FROM locations WHERE id = $1", [LOC2]);
    await q(`INSERT INTO locations (id, tenant_id, name, timezone) VALUES ($1, $2, 'Otro sitio', $3)`, [LOC2, IDS.tenantB, NY]);
    await q(`INSERT INTO resources (id, tenant_id, location_id, kind, name, sort_order) VALUES ($1, $2, $3, 'staff', 'Zoe', 9)`, [ZOE, IDS.tenantB, LOC2]);
    await q(`INSERT INTO resource_locations (tenant_id, resource_id, location_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [IDS.tenantB, ZOE, LOC2]);
  });
  afterAll(async () => {
    await q("DELETE FROM external_busy WHERE resource_id = $1", [ZOE]);
    await q("DELETE FROM resource_locations WHERE location_id = $1", [LOC2]);
    await q("DELETE FROM resources WHERE id = $1", [ZOE]);
    await q("DELETE FROM locations WHERE id = $1", [LOC2]);
  });

  it("devuelve solo resourceId, inicio y fin, del día y del sitio pedidos", async () => {
    const linkZoe = await link(IDS.tenantB, ZOE, "zoe@salon.test");
    await busy(IDS.ana, linkAna, IDS.tenantB, ny(TUE, "10:00"), ny(TUE, "11:30"), "titulo-secreto-1");
    await busy(IDS.ana, linkAna, IDS.tenantB, ny("2026-10-14", "10:00"), ny("2026-10-14", "11:00"), "otro-dia");
    await busy(ZOE, linkZoe, IDS.tenantB, ny(TUE, "12:00"), ny(TUE, "13:00"), "otro-sitio");

    const site = await read(IDS.tenantB, TUE, IDS.locB);
    expect(site.busy).toEqual([{ resourceId: IDS.ana, start: min(TUE, "10:00"), end: min(TUE, "11:30") }]);
    expect(Object.keys(site.busy[0]!).sort()).toEqual(["end", "resourceId", "start"]);
    expect(JSON.stringify(site)).not.toContain("titulo-secreto");
    // sin filtro: las dos columnas
    expect((await read(IDS.tenantB, TUE)).busy.map((b) => b.resourceId).sort()).toEqual([IDS.ana, ZOE].sort());
    // del otro sitio
    expect((await read(IDS.tenantB, TUE, LOC2)).busy.map((b) => b.resourceId)).toEqual([ZOE]);
    // otro día: solo el suyo
    expect((await read(IDS.tenantB, "2026-10-14", IDS.locB)).busy).toHaveLength(1);
    expect((await read(IDS.tenantB, "2026-10-15", IDS.locB)).busy).toEqual([]);
  });

  it("un bloque que cruza la medianoche aparece en los dos días", async () => {
    await busy(IDS.ana, linkAna, IDS.tenantB, ny(TUE, "22:00"), ny("2026-10-14", "02:00"), "noche");
    expect((await read(IDS.tenantB, TUE, IDS.locB)).busy).toEqual([{ resourceId: IDS.ana, start: 22 * 60, end: 26 * 60 }]);
    expect((await read(IDS.tenantB, "2026-10-14", IDS.locB)).busy).toEqual([{ resourceId: IDS.ana, start: 0, end: 120 }]);
  });

  it("no cruza entre negocios (RLS)", async () => {
    const linkMesa = await link(IDS.tenantA, IDS.mesa1, "mesa@trattoria.test");
    await busy(IDS.mesa1, linkMesa, IDS.tenantA, ny(TUE, "19:00"), ny(TUE, "20:00"), "mesa");
    expect((await read(IDS.tenantA, TUE)).busy).toEqual([{ resourceId: IDS.mesa1, start: 19 * 60, end: 20 * 60 }]);
    expect((await read(IDS.tenantB, TUE)).busy).toEqual([]);
  });
});
