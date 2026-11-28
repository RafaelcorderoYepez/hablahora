import { randomBytes } from "node:crypto";
import { BackgroundTasks, CalendarSyncService, googleClientFactory, saveConnection } from "@hablahora/core";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CALENDAR_MIRROR_BATCH, dbCalendarDue, runCalendarTick, startCalendarJob } from "../../src/calendar-jobs.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** El trabajo periódico de Google Calendar contra la base real: qué vínculos toca, token revocado y apagado. */

const KEY = randomBytes(32).toString("base64");
const CAL = "ana@salon.test";
let admin: pg.Pool;
let app: pg.Pool;
let fake: FakeGoogle;
let sync: CalendarSyncService;
let now: Date;
let linkAna: string;
const errors: string[] = [];
const inDays = (d: number, hour = 14, minutes = 0) => new Date(Math.floor(now.getTime() / 86_400_000) * 86_400_000 + d * 86_400_000 + hour * 3600_000 + minutes * 60_000);
const log = { error: (_d: unknown, m: string) => void errors.push(m) };
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
});
afterAll(async () => {
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await seed(admin);
  await clearBookings(admin);
  errors.length = 0;
  now = new Date(); // el trabajo consulta la base con la hora real: el reloj del motor debe ser el mismo
  fake = new FakeGoogle();
  fake.calendar(CAL, "Ana");
  const clientFor = googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() });
  sync = new CalendarSyncService({ db: app, clientFor: (t) => clientFor(t), clock: () => now });
  await saveConnection(app, IDS.tenantB, { accountEmail: "d@x.cl", refreshToken: "refresh-1" }, KEY);
  [{ id: linkAna }] = await q(
    "INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, mirror, import) VALUES ($1, $2, $3, true, true) RETURNING id",
    [IDS.tenantB, IDS.ana, CAL],
  );
});

const deps = () => ({ sync, ...dbCalendarDue(app), log });

describe("pasada del trabajo contra la base", () => {
  it("importa el vínculo que toca y no lo vuelve a tocar hasta su próximo intervalo", async () => {
    fake.put(CAL, { summary: "Privado", start: { dateTime: inDays(2).toISOString() }, end: { dateTime: inDays(2, 15).toISOString() } });
    expect(await runCalendarTick(deps())).toMatchObject({ synced: 1, failed: 0 });
    expect(await q("SELECT 1 FROM external_busy WHERE link_id = $1", [linkAna])).toHaveLength(1);
    const calls = fake.calls.length;
    await runCalendarTick(deps()); // el sondeo siguiente es a los 2 minutos: no importa de nuevo
    expect(fake.callsTo("GET", "/events")).toHaveLength(1);
    expect(fake.calls.length).toBeGreaterThanOrEqual(calls);
    expect(errors).toEqual([]);
  });

  it("las funciones de trabajos solo devuelven ids, y el espejo excluye lo que no corresponde", async () => {
    const rows = (await app.query("SELECT * FROM calendar_mirror_due(10)")).rows;
    expect(rows.map((r) => Object.keys(r).sort())).toEqual([["link_id", "tenant_id"]]);
    expect(rows[0]).toEqual({ tenant_id: IDS.tenantB, link_id: linkAna });
    await admin.query("UPDATE calendar_links SET mirror = false");
    expect((await app.query("SELECT * FROM calendar_mirror_due(10)")).rows).toHaveLength(0);
    await admin.query("UPDATE calendar_links SET mirror = true, status = 'error'");
    expect((await app.query("SELECT * FROM calendar_mirror_due(10)")).rows).toHaveLength(0);
    await admin.query("UPDATE calendar_links SET status = 'ok'");
    await admin.query("UPDATE calendar_connections SET status = 'revoked'");
    expect((await app.query("SELECT * FROM calendar_mirror_due(10)")).rows).toHaveLength(0);
    expect((await app.query("SELECT * FROM calendar_mirror_due(0)")).rows).toHaveLength(0);
  });

  it("con más vínculos que el lote, las pasadas sucesivas atienden a todos (el menos atendido primero)", async () => {
    const extra = CALENDAR_MIRROR_BATCH * 2 + 5;
    try {
      for (let i = 0; i < extra; i++) {
        const [{ id }] = await q("INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', $3) RETURNING id", [IDS.tenantB, IDS.locB, `Extra ${i}`]);
        await q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, mirror, import) VALUES ($1, $2, $3, true, false)", [IDS.tenantB, id, CAL]);
      }
      const total = extra + 1; // más Ana
      const served = new Set<string>();
      const passes = Math.ceil(total / CALENDAR_MIRROR_BATCH);
      for (let i = 0; i < passes; i++) {
        const before = new Set((await q("SELECT id FROM calendar_links WHERE last_mirrored_at IS NOT NULL")).map((r) => r.id as string));
        expect(await runCalendarTick(deps())).toMatchObject({ failed: 0 });
        for (const r of await q("SELECT id FROM calendar_links WHERE last_mirrored_at IS NOT NULL")) served.add(r.id);
        // cada pasada atiende a vínculos nuevos mientras queden sin atender (nadie se repite antes de tiempo)
        expect(served.size - before.size).toBe(Math.min(CALENDAR_MIRROR_BATCH, total - before.size));
      }
      expect(served.size).toBe(total);
      expect(await q("SELECT 1 FROM calendar_links WHERE last_mirrored_at IS NULL")).toHaveLength(0);
    } finally {
      await q("DELETE FROM resources WHERE name LIKE 'Extra %'");
    }
  });

  it("espeja las reservas del recurso en el mismo pase", async () => {
    const [{ id: cu }] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, '+13055550001', 'Cliente Uno') RETURNING id", [IDS.tenantB]);
    const [{ id: bk }] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 'confirmed', 'staff') RETURNING id`,
      [IDS.tenantB, IDS.locB, IDS.corte, cu, inDays(3, 15), inDays(3, 15, 45)],
    );
    await q("INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period) VALUES ($1, $2, $3, tstzrange($4, $5))", [
      bk,
      IDS.ana,
      IDS.tenantB,
      inDays(3, 15),
      inDays(3, 15, 45),
    ]);
    expect(await runCalendarTick(deps())).toMatchObject({ mirrored: 1, failed: 0 });
    expect(fake.ours(CAL)).toHaveLength(1);
    expect(fake.ours(CAL)[0].summary).toContain("Cliente Uno");
    expect(JSON.stringify(fake.ours(CAL)[0])).not.toContain("3055550001"); // sin teléfono
  });

  it("token revocado: una pasada lo detecta y las siguientes no llaman a Google (sin reintentos)", async () => {
    fake.revoked = true;
    const first = await runCalendarTick(deps());
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect((await q("SELECT status FROM calendar_connections"))[0].status).toBe("revoked");
    expect((await q("SELECT status FROM calendar_links"))[0].status).toBe("error");
    const tokenCalls = fake.tokenCalls;
    const apiCalls = fake.calls.length;
    for (let i = 0; i < 3; i++) expect(await runCalendarTick(deps())).toEqual({ synced: 0, mirrored: 0, failed: 0 });
    expect(fake.tokenCalls).toBe(tokenCalls);
    expect(fake.calls.length).toBe(apiCalls);
  });

  it("una falla de Google no se propaga: queda en el vínculo con retroceso", async () => {
    fake.failNext((c) => c.path.includes("/events"), 503, { times: 5 });
    await expect(runCalendarTick(deps())).resolves.toMatchObject({ failed: 1 });
    const [l] = await q("SELECT attempts, status, next_sync_at FROM calendar_links");
    expect(l).toMatchObject({ attempts: 1, status: "ok" });
    expect(l.next_sync_at.getTime()).toBeGreaterThan(now.getTime());
    expect(errors).toEqual([]);
  });

  it("con la base caída registra y devuelve ceros", async () => {
    const dead = new pg.Pool({ connectionString: "postgres://nadie:x@127.0.0.1:1/no" });
    dead.on("error", () => {});
    const r = await runCalendarTick({ sync, ...dbCalendarDue(dead), log });
    expect(r).toEqual({ synced: 0, mirrored: 0, failed: 0 });
    expect(errors).toEqual(["calendar_sync_due falló", "calendar_mirror_due falló"]);
    await dead.end();
  });

  it("startCalendarJob corre solo, termina bajo background y stop() lo apaga", async () => {
    fake.put(CAL, { start: { dateTime: inDays(2).toISOString() }, end: { dateTime: inDays(2, 15).toISOString() } });
    const background = new BackgroundTasks();
    const job = startCalendarJob({ ...deps(), background, intervalMs: 20 });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await q("SELECT 1 FROM external_busy")).length === 0) await new Promise((r) => setTimeout(r, 25));
    job.stop();
    await background.idle();
    expect(await q("SELECT 1 FROM external_busy")).toHaveLength(1);
    const calls = fake.calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.calls.length).toBe(calls);
  });
});
