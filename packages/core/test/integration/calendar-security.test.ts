import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  googleClientFactory,
  readRefreshToken,
  saveConnection,
  SecretCryptoError,
  withTenant,
} from "../../src/index.js";
import { IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** RLS de las cuatro tablas, función de trabajos (solo ids) y cifrado del token guardado. */

const KEY = randomBytes(32).toString("base64");
const TABLES = ["calendar_connections", "calendar_links", "external_busy", "booking_calendar_events"];

let admin: pg.Pool;
let app: pg.Pool;
let linkA: string;
let linkB: string;
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

async function populate(tenantId: string, resourceId: string, locationId: string, serviceId: string, customerPhone: string) {
  await saveConnection(app, tenantId, { accountEmail: `${tenantId.slice(0, 4)}@x.cl`, refreshToken: "tok" }, KEY);
  const [l] = await q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id) VALUES ($1, $2, 'c') RETURNING id", [tenantId, resourceId]);
  await q("INSERT INTO external_busy (tenant_id, resource_id, link_id, external_event_id, period) VALUES ($1, $2, $3, 'e', tstzrange(now(), now() + interval '1 hour'))", [tenantId, resourceId, l.id]);
  const [c] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, $2, 'C') RETURNING id", [tenantId, customerPhone]);
  const [b] = await q(
    `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
     VALUES ($1, $2, $3, $4, now(), now() + interval '1 hour', 1, 'confirmed', 'staff') RETURNING id`,
    [tenantId, locationId, serviceId, c.id],
  );
  await q("INSERT INTO booking_calendar_events (booking_id, link_id, tenant_id, external_event_id, fingerprint) VALUES ($1, $2, $3, 'ev', 'fp')", [b.id, l.id, tenantId]);
  return l.id as string;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 5 });
  await seed(admin);
});
afterAll(async () => {
  await admin.query("DROP ROLE IF EXISTS calendar_outsider");
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await admin.query("TRUNCATE booking_calendar_events, external_busy, calendar_links, calendar_connections, bookings, booking_resources, customers CASCADE");
  linkA = await populate(IDS.tenantA, IDS.mesa1, IDS.locA, IDS.cena, "+13055550001");
  linkB = await populate(IDS.tenantB, IDS.ana, IDS.locB, IDS.corte, "+13055550002");
});

describe("RLS de las tablas de calendario", () => {
  it("cada negocio ve solo lo suyo en las cuatro tablas", async () => {
    for (const table of TABLES) {
      const a = await withTenant(app, IDS.tenantA, async (tx) => (await tx.query(`SELECT tenant_id FROM ${table}`)).rows);
      expect(a.length, table).toBe(1);
      expect(a.every((r) => r.tenant_id === IDS.tenantA)).toBe(true);
      const b = await withTenant(app, IDS.tenantB, async (tx) => (await tx.query(`SELECT tenant_id FROM ${table}`)).rows);
      expect(b.every((r) => r.tenant_id === IDS.tenantB)).toBe(true);
    }
  });

  it("sin negocio fijado no se ve nada", async () => {
    for (const table of TABLES) expect((await app.query(`SELECT 1 FROM ${table}`)).rows, table).toHaveLength(0);
  });

  it("no se puede escribir, modificar ni borrar lo de otro negocio", async () => {
    await expect(
      withTenant(app, IDS.tenantA, (tx) => tx.query("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id) VALUES ($1, $2, 'x')", [IDS.tenantB, IDS.ana])),
    ).rejects.toMatchObject({ code: "42501" });
    await withTenant(app, IDS.tenantA, async (tx) => {
      expect((await tx.query("UPDATE calendar_links SET calendar_id = 'hack' WHERE id = $1", [linkB])).rowCount).toBe(0);
      expect((await tx.query("DELETE FROM external_busy WHERE link_id = $1", [linkB])).rowCount).toBe(0);
      expect((await tx.query("UPDATE calendar_connections SET status = 'revoked' WHERE tenant_id = $1", [IDS.tenantB])).rowCount).toBe(0);
    });
    expect(await q("SELECT 1 FROM external_busy WHERE link_id = $1", [linkB])).toHaveLength(1);
    expect((await q("SELECT status FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantB]))[0].status).toBe("ok");
  });

  it("todas están con RLS activado y forzado", async () => {
    const rows = await q("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1)", [TABLES]);
    expect(rows).toHaveLength(4);
    for (const r of rows) expect(r).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("un vínculo por recurso", async () => {
    await expect(q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id) VALUES ($1, $2, 'otro')", [IDS.tenantA, IDS.mesa1])).rejects.toMatchObject({ code: "23505" });
  });
});

describe("calendar_sync_due()", () => {
  const due = async (at = new Date(Date.now() + 3600_000), limit = 50) =>
    (await app.query("SELECT * FROM calendar_sync_due($1, $2)", [at, limit])).rows;

  it("devuelve solo (tenant_id, link_id), de todos los negocios, sin fijar tenant", async () => {
    const r = await due();
    expect(r.map((x) => Object.keys(x).sort())).toEqual([["link_id", "tenant_id"], ["link_id", "tenant_id"]]);
    expect(r.map((x) => x.link_id).sort()).toEqual([linkA, linkB].sort());
  });

  it("excluye vínculos en error, conexiones no ok, no vencidos y sin ninguna opción activa; respeta el límite", async () => {
    expect(await due(new Date(Date.now() - 3600_000))).toHaveLength(0); // todavía no toca
    await admin.query("UPDATE calendar_links SET status = 'error' WHERE id = $1", [linkA]);
    expect((await due()).map((x) => x.link_id)).toEqual([linkB]);
    await admin.query("UPDATE calendar_links SET status = 'ok' WHERE id = $1", [linkA]);
    await admin.query("UPDATE calendar_connections SET status = 'revoked' WHERE tenant_id = $1", [IDS.tenantA]);
    expect((await due()).map((x) => x.link_id)).toEqual([linkB]);
    await admin.query("UPDATE calendar_connections SET status = 'ok' WHERE tenant_id = $1", [IDS.tenantA]);
    await admin.query("UPDATE calendar_links SET import = false, mirror = false WHERE id = $1", [linkA]);
    expect((await due()).map((x) => x.link_id)).toEqual([linkB]);
    await admin.query("UPDATE calendar_links SET mirror = true WHERE id = $1", [linkA]);
    expect(await due(undefined, 1)).toHaveLength(1);
  });

  it("solo la app puede ejecutarla (no PUBLIC)", async () => {
    await admin.query("DROP ROLE IF EXISTS calendar_outsider");
    await admin.query("CREATE ROLE calendar_outsider NOLOGIN");
    const c = await admin.connect();
    try {
      await c.query("SET ROLE calendar_outsider");
      await expect(c.query("SELECT * FROM calendar_sync_due()")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.query("RESET ROLE");
      c.release();
    }
  });
});

describe("token de la cuenta cifrado en reposo", () => {
  it("se guarda cifrado (nunca en claro), se descifra con la clave y usa el token real contra Google", async () => {
    await saveConnection(app, IDS.tenantA, { accountEmail: "dueno@x.cl", refreshToken: "1//refresh-super-secreto" }, KEY);
    const [row] = await q("SELECT refresh_token_enc, account_email FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantA]);
    expect(Buffer.isBuffer(row.refresh_token_enc)).toBe(true);
    expect(row.refresh_token_enc.includes(Buffer.from("refresh-super-secreto"))).toBe(false);
    expect(await q("SELECT 1 FROM calendar_connections WHERE refresh_token_enc::text LIKE '%secreto%'")).toHaveLength(0);

    expect(await readRefreshToken(app, IDS.tenantA, KEY)).toBe("1//refresh-super-secreto");
    await expect(readRefreshToken(app, IDS.tenantA, randomBytes(32).toString("base64"))).rejects.toBeInstanceOf(SecretCryptoError);
    expect(await withTenant(app, IDS.tenantA, async () => readRefreshToken(app, IDS.tenantB, KEY))).toBe("tok");

    const fake = new FakeGoogle();
    const client = await googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() })(IDS.tenantA);
    await client.listCalendars();
    expect(fake.refreshTokensSeen).toEqual(["1//refresh-super-secreto"]);
  });

  it("reconectar reemplaza el token, vuelve a 'ok' y limpia el error", async () => {
    await admin.query("UPDATE calendar_connections SET status = 'revoked', last_error = 'x' WHERE tenant_id = $1", [IDS.tenantA]);
    await saveConnection(app, IDS.tenantA, { accountEmail: "nuevo@x.cl", refreshToken: "nuevo" }, KEY);
    const [c] = await q("SELECT status, last_error, account_email FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantA]);
    expect(c).toEqual({ status: "ok", last_error: null, account_email: "nuevo@x.cl" });
    expect(await readRefreshToken(app, IDS.tenantA, KEY)).toBe("nuevo");
  });

  it("un blob copiado a la fila de otro negocio no se descifra (ligado al negocio con AAD)", async () => {
    await saveConnection(app, IDS.tenantA, { accountEmail: "a@x.cl", refreshToken: "token-de-A" }, KEY);
    await admin.query(
      "UPDATE calendar_connections SET refresh_token_enc = (SELECT refresh_token_enc FROM calendar_connections WHERE tenant_id = $1) WHERE tenant_id = $2",
      [IDS.tenantA, IDS.tenantB],
    );
    await expect(readRefreshToken(app, IDS.tenantB, KEY)).rejects.toBeInstanceOf(SecretCryptoError);
    await expect(googleClientFactory({ db: app, key: KEY, ...new FakeGoogle().clientOptions() })(IDS.tenantB)).rejects.toBeInstanceOf(SecretCryptoError);
    expect(await readRefreshToken(app, IDS.tenantA, KEY)).toBe("token-de-A");
    await saveConnection(app, IDS.tenantB, { accountEmail: "b@x.cl", refreshToken: "tok" }, KEY); // deja B como estaba
  });

  it("el cliente en memoria no sobrevive a olvidar, a perder la conexión ni a reemplazarla", async () => {
    const fake = new FakeGoogle();
    const factory = googleClientFactory({ db: app, key: KEY, ...fake.clientOptions() });
    const first = await factory(IDS.tenantA);
    expect(await factory(IDS.tenantA)).toBe(first); // se reutiliza
    expect(factory.size()).toBe(1);
    factory.forget(IDS.tenantA);
    expect(factory.size()).toBe(0);
    const second = await factory(IDS.tenantA);
    expect(second).not.toBe(first);
    await saveConnection(app, IDS.tenantA, { accountEmail: "nuevo@x.cl", refreshToken: "otro-token" }, KEY);
    const third = await factory(IDS.tenantA); // token guardado distinto: cliente nuevo
    expect(third).not.toBe(second);
    expect(factory.size()).toBe(1);
    await admin.query("DELETE FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantA]);
    await expect(factory(IDS.tenantA)).rejects.toThrow(/conectada/);
    expect(factory.size()).toBe(0); // sin conexión no queda ningún cliente
  });

  it("sin conexión no hay cliente", async () => {
    await admin.query("DELETE FROM calendar_connections WHERE tenant_id = $1", [IDS.tenantA]);
    await expect(googleClientFactory({ db: app, key: KEY, ...new FakeGoogle().clientOptions() })(IDS.tenantA)).rejects.toThrow(/conectada/);
  });
});
