import { randomBytes, randomUUID } from "node:crypto";
import { ChannelConnectionService, createBusinessRecords, instagramTokensDue } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dbChannelDue, runChannelTick } from "../../src/channel-jobs.js";
import { createInstagramConnect } from "../../src/instagram-setup.js";
import { FakeMeta } from "../../../../test/support/fake-meta.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Renovación de tokens de Instagram contra Postgres real (función SECURITY DEFINER que solo devuelve ids, RLS por
 * negocio, token cifrado) con reloj inyectado y un Instagram falso.
 */

const KEY = randomBytes(32).toString("base64");
const DAY = 86_400_000;
const NOW = new Date("2026-09-01T12:00:00Z");

let admin: pg.Pool;
let app: pg.Pool;
let connections: ChannelConnectionService;
let fake: FakeMeta;
let now = NOW;
let other: { tenantId: string; locationId: string };
const errors: unknown[] = [];

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 5 });
  connections = new ChannelConnectionService(app, KEY);
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio renovación",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `ren-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { tenantId: r.tenantId, locationId: r.locationId };
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  now = NOW;
  fake = new FakeMeta();
  errors.length = 0;
  await admin.query("TRUNCATE channel_connections CASCADE");
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
});

const ig = () =>
  createInstagramConnect({
    db: app,
    connections,
    clock: () => now,
    fetchImpl: (i, init) => fake.fetch(i, init),
    config: { appId: "app-1", appSecret: "msecret", key: KEY, redirectUri: "http://x/cb", oauthBase: "https://fake.meta", apiBase: "https://fake.meta" },
  });
const deps = (service = ig().service, limit?: number) => ({
  instagram: service,
  due: (n: number) => dbChannelDue(app, () => now).due(limit ?? n),
  purge: dbChannelDue(app).purge,
  log: { error: (d: unknown) => void errors.push(d) },
});

/** Una conexión con un token que Instagram falso reconoce. */
async function conn(tenantId: string, locationId: string, account: string, expiresInDays: number, issuedDaysAgo: number, status = "ok") {
  const token = `long-${account}`;
  fake.tokens.set(token, { userId: account, username: account, accountType: "BUSINESS" });
  const c = await connections.upsert(tenantId, {
    locationId,
    provider: "instagram",
    accountId: account,
    displayName: account,
    token,
    tokenExpiresAt: new Date(now.getTime() + expiresInDays * DAY),
    tokenIssuedAt: new Date(now.getTime() - issuedDaysAgo * DAY),
  });
  if (status !== "ok") await admin.query("UPDATE channel_connections SET status = $2 WHERE id = $1", [c.id, status]);
  return { ...c, token };
}

describe("channel_tokens_due", () => {
  it("selecciona solo conexiones de Instagram en buen estado que vencen en 10 días, con 24 h o más de token, sin vencer", async () => {
    const soon = await conn(AURORA.tenant, AURORA.location, "soon", 9, 51);
    const farther = await conn(AURORA.tenant, AURORA_NORTE.location, "far", 30, 30);
    const tooNew = await conn(other.tenantId, other.locationId, "new", 5, 0.5);
    const dueIds = (await instagramTokensDue(app, now, 50)).map((d) => d.connectionId);
    expect(dueIds).toEqual([soon.id]);
    expect(dueIds).not.toContain(farther.id);
    expect(dueIds).not.toContain(tooNew.id);
    // 24 h cumplidas: entra (de cualquier negocio: la función devuelve ids de todos)
    now = new Date(now.getTime() + DAY);
    expect((await instagramTokensDue(app, now, 50)).map((d) => d.connectionId).sort()).toEqual([soon.id, tooNew.id].sort());
    expect((await instagramTokensDue(app, now, 50)).every((d) => typeof d.tenantId === "string")).toBe(true);
  });

  it("no incluye las que ya no están 'ok', las ya vencidas ni las de otro canal; respeta el límite y ordena por vencimiento", async () => {
    await conn(AURORA.tenant, AURORA.location, "err", 3, 57, "error");
    await conn(AURORA.tenant, AURORA_NORTE.location, "dead", -1, 61);
    const a = await conn(other.tenantId, other.locationId, "a", 2, 58);
    await admin.query("UPDATE channel_connections SET provider = 'messenger' WHERE external_account_id = 'a'");
    expect(await instagramTokensDue(app, now, 50)).toEqual([]);
    await admin.query("UPDATE channel_connections SET provider = 'instagram' WHERE id = $1", [a.id]);
    await admin.query("UPDATE channel_connections SET status = 'ok' WHERE external_account_id = 'err'");
    const all = (await instagramTokensDue(app, now, 50)).map((d) => d.connectionId);
    expect(all).toHaveLength(2);
    expect(all[0]).toBe(a.id); // vence primero (2 días contra 3)
    expect(await instagramTokensDue(app, now, 1)).toEqual([{ tenantId: other.tenantId, connectionId: a.id }]);
  });

  it("app_user puede ejecutarla y la tabla sigue aislada por RLS sin negocio", async () => {
    await conn(AURORA.tenant, AURORA.location, "x", 5, 55);
    expect((await app.query("SELECT count(*)::int AS n FROM channel_connections")).rows[0].n).toBe(0); // sin withTenant, RLS no deja ver nada
    expect(await instagramTokensDue(app, now, 10)).toHaveLength(1);
  });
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

describe("runChannelTick con base real", () => {
  it("renueva: nuevo token cifrado, vencimiento a 60 días, fecha de emisión y estado ok", async () => {
    const c = await conn(AURORA.tenant, AURORA.location, "soon", 6, 54);
    const before = (await q("SELECT token_enc FROM channel_connections WHERE id = $1", [c.id]))[0].token_enc;
    expect(await runChannelTick(deps())).toEqual({ refreshed: 1, failed: 0, deferred: 0, purged: 0 });
    const [row] = await q("SELECT * FROM channel_connections WHERE id = $1", [c.id]);
    expect(row.token_expires_at.getTime()).toBe(now.getTime() + 60 * DAY);
    expect(row.token_issued_at.getTime()).toBe(now.getTime());
    expect(row.status).toBe("ok");
    expect(Buffer.compare(row.token_enc, before)).not.toBe(0);
    expect(Buffer.from(row.token_enc).includes("long-")).toBe(false);
    const fresh = await connections.readToken(AURORA.tenant, AURORA.location, "instagram");
    expect(fresh).not.toBe(c.token);
    expect(fake.stepCalls("refresh")[0].query?.access_token).toBe(c.token);
    // ya no toca: la siguiente pasada no hace nada
    expect(await runChannelTick(deps())).toEqual({ refreshed: 0, failed: 0, deferred: 0, purged: 0 });
    expect(fake.stepCalls("refresh")).toHaveLength(1);
  });

  it("si Meta rechaza, la conexión queda en error con texto fijo y NO se reintenta en las pasadas siguientes", async () => {
    const c = await conn(AURORA.tenant, AURORA.location, "soon", 6, 54);
    fake.fail("refresh", 400, { error: { message: "secreto-de-meta", code: 190 } });
    expect(await runChannelTick(deps())).toEqual({ refreshed: 0, failed: 1, deferred: 0, purged: 0 });
    const [row] = await q("SELECT status, last_error FROM channel_connections WHERE id = $1", [c.id]);
    expect(row.status).toBe("error");
    expect(row.last_error).toMatch(/renovar/);
    expect(row.last_error).not.toContain("secreto-de-meta");
    for (let i = 0; i < 3; i++) {
      now = new Date(now.getTime() + 3 * 3_600_000);
      expect(await runChannelTick(deps())).toEqual({ refreshed: 0, failed: 0, deferred: 0, purged: 0 });
    }
    expect(fake.stepCalls("refresh")).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toMatch(/long-|secreto-de-meta/);
  });

  it("si el token ya estaba vencido por fecha al fallar, queda 'expired'", async () => {
    // vence en 6 días pero el reloj del servicio va adelantado: el rechazo llega con el token ya muerto
    const c = await conn(AURORA.tenant, AURORA.location, "late", 1, 59);
    fake.fail("refresh", 401, { error: { code: 190 } });
    const svc = ig().service;
    now = new Date(now.getTime() + 2 * DAY);
    await expect(svc.refreshConnection(AURORA.tenant, c.id)).rejects.toMatchObject({ reason: "refresh_failed" });
    expect((await q("SELECT status FROM channel_connections WHERE id = $1", [c.id]))[0].status).toBe("expired");
  });

  it("un fallo transitorio no daña la conexión y se reintenta en la próxima pasada", async () => {
    const c = await conn(AURORA.tenant, AURORA.location, "soon", 6, 54);
    fake.fail("refresh", 503);
    expect(await runChannelTick(deps())).toEqual({ refreshed: 0, failed: 0, deferred: 1, purged: 0 });
    expect((await q("SELECT status FROM channel_connections WHERE id = $1", [c.id]))[0].status).toBe("ok");
    fake.failures.clear();
    expect(await runChannelTick(deps())).toEqual({ refreshed: 1, failed: 0, deferred: 0, purged: 0 });
  });

  it("es acotada (un lote por pasada) y atiende cada negocio con el suyo", async () => {
    await conn(AURORA.tenant, AURORA.location, "a1", 4, 56);
    await conn(AURORA.tenant, AURORA_NORTE.location, "a2", 5, 55);
    await conn(other.tenantId, other.locationId, "b1", 6, 54);
    expect(await runChannelTick(deps(undefined, 2))).toEqual({ refreshed: 2, failed: 0, deferred: 0, purged: 0 });
    expect(await runChannelTick(deps(undefined, 2))).toEqual({ refreshed: 1, failed: 0, deferred: 0, purged: 0 });
    const issued = await q("SELECT external_account_id, token_issued_at FROM channel_connections ORDER BY external_account_id");
    expect(issued.every((r) => r.token_issued_at.getTime() === now.getTime())).toBe(true);
  });
});
