import { AURORA, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, describe } from "vitest";
import { dbChannelDue, runChannelTick } from "../../src/channel-jobs.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Mantenimiento de canales contra Postgres real: con Unified Login no hay renovación de tokens, solo la limpieza de
 * `inbound_events` (función SECURITY DEFINER que solo devuelve la cantidad borrada, RLS por negocio).
 */

let admin: pg.Pool;
let app: pg.Pool;
const errors: unknown[] = [];

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 5 });
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  errors.length = 0;
  await seedSalonAurora(admin);
});

const deps = () => ({
  purge: dbChannelDue(app).purge,
  log: { error: (d: unknown) => void errors.push(d) },
});

describe("limpieza de inbound_events", () => {
  const events = async () => (await admin.query("SELECT event_id FROM inbound_events ORDER BY event_id")).rows.map((r) => r.event_id as string);
  const put = (id: string, ageDays: number) =>
    admin.query("INSERT INTO inbound_events (provider, event_id, tenant_id, created_at) VALUES ('instagram', $1, $2, now() - make_interval(days => $3))", [id, AURORA.tenant, ageDays]);

  it("borra lo de más de 7 días, conserva lo reciente (la deduplicación sigue) y solo devuelve la cantidad", async () => {
    await admin.query("TRUNCATE inbound_events");
    await put("viejo-1", 8);
    await put("viejo-2", 30);
    await put("reciente-1", 6);
    await put("reciente-2", 0);
    const res = await app.query("SELECT inbound_events_purge() AS n");
    expect(res.rows).toEqual([{ n: 2 }]);
    expect(await events()).toEqual(["reciente-1", "reciente-2"]);
    // un reintento reciente sigue siendo duplicado
    const dup = await admin.query("INSERT INTO inbound_events (provider, event_id, tenant_id) VALUES ('instagram', 'reciente-1', $1) ON CONFLICT DO NOTHING RETURNING event_id", [AURORA.tenant]);
    expect(dup.rowCount).toBe(0);
  });

  it("el lote es acotado y la pasada del trabajo borra el resto", async () => {
    await admin.query("TRUNCATE inbound_events");
    for (let i = 0; i < 7; i++) await put(`v${i}`, 10);
    expect((await app.query("SELECT inbound_events_purge(interval '7 days', 3) AS n")).rows[0].n).toBe(3);
    const res = await runChannelTick(deps());
    expect(res.purged).toBe(4);
    expect(await events()).toEqual([]);
  });

  it("app_user no puede leer ni borrar la tabla sin negocio (RLS), solo llamar a la función", async () => {
    await admin.query("TRUNCATE inbound_events");
    await put("x", 20);
    expect((await app.query("SELECT count(*)::int AS n FROM inbound_events")).rows[0].n).toBe(0);
    expect((await app.query("DELETE FROM inbound_events")).rowCount).toBe(0);
    expect((await app.query("SELECT inbound_events_purge() AS n")).rows[0].n).toBe(1);
  });
});
