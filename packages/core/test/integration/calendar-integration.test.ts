import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CalendarSyncService,
  GoogleIntegrationError,
  GoogleIntegrationService,
  googleClientFactory,
  saveConnection,
} from "../../src/index.js";
import { IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** Administración de la integración (`GoogleIntegrationService`): reglas de los vínculos, lotes y desconexión. */

const KEY = randomBytes(32).toString("base64");
const CAL = "ana@salon.test";

let admin: pg.Pool;
let app: pg.Pool;
let fake: FakeGoogle;
let factory: ReturnType<typeof googleClientFactory>;
let svc: GoogleIntegrationService;
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
});
afterAll(async () => {
  await q("DELETE FROM resources WHERE name LIKE 'Extra %'");
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await q("DELETE FROM resources WHERE name LIKE 'Extra %'");
  await admin.query("TRUNCATE booking_calendar_events, external_busy, calendar_links, calendar_connections CASCADE");
  fake = new FakeGoogle();
  fake.calendar(CAL, "Ana");
  factory = googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() });
  const sync = new CalendarSyncService({ db: app, clientFor: (t) => factory(t) });
  svc = new GoogleIntegrationService({ db: app, key: KEY, client: fake.clientOptions(), clientFor: factory, sync });
  await saveConnection(app, IDS.tenantB, { accountEmail: "dueno@test.cl", refreshToken: "refresh-1" }, KEY);
});

describe("updateLink", () => {
  it("encender el espejo en un calendario de solo lectura se rechaza (como al vincular)", async () => {
    fake.calendar(CAL).accessRole = "reader";
    await expect(svc.link(IDS.tenantB, IDS.ana, { calendarId: CAL, mirror: true, import: true })).rejects.toMatchObject({ reason: "google_calendar_read_only" });
    await svc.link(IDS.tenantB, IDS.ana, { calendarId: CAL, mirror: false, import: true });
    const err = await svc.updateLink(IDS.tenantB, IDS.ana, { mirror: true }).catch((e) => e);
    expect(err).toBeInstanceOf(GoogleIntegrationError);
    expect(err.reason).toBe("google_calendar_read_only");
    expect((await q("SELECT mirror FROM calendar_links"))[0].mirror).toBe(false);
    // apagar el espejo o cambiar solo la importación no pide permiso de escritura
    expect(await svc.updateLink(IDS.tenantB, IDS.ana, { import: false })).toMatchObject({ mirror: false, import: false });
    // con permiso de escritura, sí se enciende
    fake.calendar(CAL).accessRole = "writer";
    expect(await svc.updateLink(IDS.tenantB, IDS.ana, { mirror: true })).toMatchObject({ mirror: true });
  });

  it("sin vínculo, not_found; con el calendario fuera de la cuenta, google_calendar_not_found", async () => {
    await expect(svc.updateLink(IDS.tenantB, IDS.ana, { mirror: true })).rejects.toMatchObject({ reason: "not_found" });
    await svc.link(IDS.tenantB, IDS.ana, { calendarId: CAL, mirror: false, import: false });
    await q("UPDATE calendar_links SET calendar_id = 'ya-no-esta@x.cl'");
    await expect(svc.updateLink(IDS.tenantB, IDS.ana, { mirror: true })).rejects.toMatchObject({ reason: "google_calendar_not_found" });
  });
});

describe("syncNow reparte sus lotes", () => {
  it("con más vínculos que el lote, dos pasadas sirven a todos", async () => {
    for (let i = 0; i < 60; i++) {
      const [{ id }] = await q("INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', $3) RETURNING id", [IDS.tenantB, IDS.locB, `Extra ${i}`]);
      await q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, mirror, import) VALUES ($1, $2, $3, false, false)", [IDS.tenantB, id, CAL]);
    }
    await q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id, mirror, import) VALUES ($1, $2, $3, false, false)", [IDS.tenantB, IDS.ana, CAL]);
    const first = await svc.syncNow(IDS.tenantB);
    expect(first.links).toBe(50);
    expect(await q("SELECT 1 FROM calendar_links WHERE last_manual_sync_at IS NOT NULL")).toHaveLength(50);
    const second = await svc.syncNow(IDS.tenantB);
    expect(second.links).toBe(50);
    // los 11 que quedaron fuera la primera vez entraron en la segunda
    expect(await q("SELECT 1 FROM calendar_links WHERE last_manual_sync_at IS NULL")).toHaveLength(0);
  });
});

describe("desconectar", () => {
  it("no deja un cliente de Google en memoria", async () => {
    await factory(IDS.tenantB);
    expect(factory.size()).toBe(1);
    expect(await svc.disconnect(IDS.tenantB)).toBe(true);
    expect(factory.size()).toBe(0);
    expect(await q("SELECT 1 FROM calendar_connections")).toHaveLength(0);
    expect(fake.revokedTokens).toEqual(["refresh-1"]);
  });
});
