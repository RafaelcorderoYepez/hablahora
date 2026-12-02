import { randomBytes, randomUUID } from "node:crypto";
import { InstagramSelection, InstagramStatus } from "@hablahora/contracts";
import { ChannelConnectionService, createBusinessRecords, decryptSecret, MemoryEmailSender } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { MetaOAuthState } from "../../src/meta-oauth.js";
import { createInstagramConnect } from "../../src/instagram-setup.js";
import { createMessengerConnect } from "../../src/messenger-setup.js";
import { PendingSelections } from "../../src/messenger-selection.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FAKE_PAGE, FAKE_PAGE_2, FakeFacebook, FakeMeta, type FakeIgAccount } from "../../../../test/support/fake-meta.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * Conectar Instagram desde la consola (Unified Login) por HTTP: `state` firmado y ligado a sesión, negocio y sitio (con su
 * propio dominio); una cuenta se conecta directo y varias pasan por una selección pendiente (en memoria, cifrada, solo de
 * quien la inició, aislada de la de Messenger); permisos por rol y guardia de origen; aislamiento entre negocios; el token
 * cifrado (sin vencimiento si Meta no lo informa) que nunca sale; reconexión y baja. Meta es un falso en memoria
 * (test/support/fake-meta.ts).
 */

const KEY = randomBytes(32).toString("base64");
const CALLBACK = `${ORIGIN}/api/merchant/integrations/instagram/callback`;
const I = "/api/merchant/integrations/instagram";
const MSG = "/api/merchant/integrations/messenger";
const OTHER_ADMIN = { email: "otro-admin-ig@salon-aurora.test", name: "Otro admin" };
const IG1: FakeIgAccount = { id: "17841400000000001", username: "salon.aurora" };
const IG2: FakeIgAccount = { id: "17841400000000002", username: "aurora.norte" };
const IG3: FakeIgAccount = { id: "17841400000000003", username: "otra.cuenta" };

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let fake: FakeMeta;
let fakeFb: FakeFacebook;
let now = new Date("2026-06-01T15:00:00Z");
let server: ReturnType<typeof buildServer>;
let bare: ReturnType<typeof buildServer>;
let connections: ChannelConnectionService;
let other: { tenantId: string; locationId: string };

const tenant: string = AURORA.tenant;
const SITE = AURORA.location;
const NORTE = AURORA_NORTE.location;
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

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
  fake = new FakeMeta();
  fakeFb = new FakeFacebook();
  connections = new ChannelConnectionService(app, KEY);
  // un solo almacén de selecciones compartido (como en main.ts): cada proveedor ve solo las suyas
  const selections = new PendingSelections(KEY, () => now.getTime());
  const ig = createInstagramConnect({
    db: app,
    connections,
    clock: () => now,
    fetchImpl: (input, init) => fake.fetch(input, init),
    selections,
    config: { appId: "app-1", appSecret: "msecret", configId: "1234567890", key: KEY, redirectUri: CALLBACK, oauthBase: "https://fake.facebook", graphBase: "https://fake.graph" },
  });
  const msgr = createMessengerConnect({
    db: app,
    connections,
    clock: () => now,
    fetchImpl: (input, init) => fakeFb.fetch(input, init),
    selections,
    config: { appId: "app-1", appSecret: "msecret", key: KEY, redirectUri: `${ORIGIN}${MSG}/callback`, oauthBase: "https://fake.facebook", graphBase: "https://fake.graph" },
  });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, instagramConnect: ig.routes, messengerConnect: msgr.routes, clock: () => now } });
  bare = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN } });
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio instagram",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `ig-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { tenantId: r.tenantId, locationId: r.locationId };
});

afterAll(async () => {
  await server.app.close();
  await bare.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

let run = 0;
beforeEach(async () => {
  now = new Date(Date.parse("2026-06-01T15:00:00Z") + ++run * 3_600_000 * 24 * 100); // cada test, 100 días después
  fake = new FakeMeta();
  fakeFb = new FakeFacebook();
  fake.account("good-code", [IG1]);
  await admin.query("TRUNCATE channel_connections CASCADE");
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: tenant, slug: AURORA.slug });
  // un segundo administrador del mismo negocio (para probar que la selección es solo de quien la inició)
  await authDb.query(`DELETE FROM "user" WHERE email = $1`, [OTHER_ADMIN.email]);
  const u = (await auth.api.createUser({ body: { ...OTHER_ADMIN, password: DEV_PASSWORD } })).user;
  const [{ auth_organization_id: orgId }] = await q("SELECT auth_organization_id FROM tenants WHERE id = $1", [tenant]);
  await auth.api.addMember({ body: { userId: u.id, organizationId: orgId, role: "admin" } });
});

async function login(who: keyof typeof AURORA_USERS | "otroAdmin", srv = server) {
  const b = browser(srv.app);
  const email = who === "otroAdmin" ? OTHER_ADMIN.email : AURORA_USERS[who].email;
  expect((await b.signIn(email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown, o: { origin?: string | null } = {}) =>
    srv.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    send,
    get: (url: string) => send("GET", url),
    post: (url: string, payload: unknown = {}) => send("POST", url, payload),
    /** el callback lo abre el navegador con la cookie y sin origen (navegación desde Meta) */
    callback: (qs: string, cookie = b.cookie, base = I) => srv.app.inject({ method: "GET", url: `${base}/callback?${qs}`, headers: cookie ? { cookie } : {} }),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff
const otroAdmin = () => login("otroAdmin");
type Session = Awaited<ReturnType<typeof valeria>>;

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const outcome = (res: { statusCode: number; headers: Record<string, any> }) => {
  expect(res.statusCode).toBe(302);
  const u = new URL(String(res.headers.location));
  expect(u.origin + u.pathname).toBe(`${ORIGIN}/integraciones`);
  return { instagram: u.searchParams.get("instagram"), reason: u.searchParams.get("reason"), selection: u.searchParams.get("selection") };
};

/** Conecta un sitio de punta a punta: connect -> consentimiento -> callback. */
async function connect(v: Session, locationId: string = SITE, code = "good-code") {
  const res = await v.post(`${I}/connect`, { locationId });
  expect(res.statusCode).toBe(200);
  return outcome(await v.callback(`code=${code}&state=${encodeURIComponent(stateOf(res.json().url))}`));
}
/** con varias cuentas: llega a la selección y devuelve su id. */
async function toSelection(v: Session, locationId: string = SITE, accounts = [IG1, IG2]) {
  fake.account("multi-code", accounts);
  const r = await connect(v, locationId, "multi-code");
  expect(r).toMatchObject({ instagram: "select", reason: null });
  expect(r.selection).toMatch(/^[\w-]{32}$/);
  return r.selection!;
}
const rows = () => q("SELECT * FROM channel_connections WHERE provider = 'instagram' ORDER BY created_at");

describe("status", () => {
  it("sin la configuración del servidor responde configured: false", async () => {
    const v = await login("valeria", bare);
    const res = await v.get(`${I}/status`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: false });
  });

  it("lista cada sitio del negocio sin conectar; lo lee todo el equipo y exige sesión", async () => {
    for (const who of [await valeria(), await camila()]) {
      const res = await who.get(`${I}/status`);
      expect(res.statusCode).toBe(200);
      const s = InstagramStatus.parse(res.json());
      expect(s.configured && s.sites.map((x) => [x.locationId, x.connected, x.status])).toEqual([
        [SITE, false, null],
        [NORTE, false, null],
      ]);
    }
    expect((await server.app.inject({ method: "GET", url: `${I}/status` })).statusCode).toBe(401);
  });
});

describe("connect", () => {
  it("devuelve la URL del diálogo con config_id, sin scope, con la redirección exacta y el state firmado, sin secretos", async () => {
    const v = await valeria();
    const res = await v.post(`${I}/connect`, { locationId: NORTE });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const u = new URL(res.json().url);
    expect(u.origin + u.pathname).toBe("https://fake.facebook/v23.0/dialog/oauth");
    expect(u.searchParams.get("client_id")).toBe("app-1");
    expect(u.searchParams.get("config_id")).toBe("1234567890");
    expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.has("scope")).toBe(false);
    expect(u.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(res.body).not.toContain("msecret");
  });

  it("pide sesión, rol de administrador y un origen de confianza, y es solo POST", async () => {
    const v = await valeria();
    const c = await camila();
    const body = { locationId: SITE };
    expect((await server.app.inject({ method: "POST", url: `${I}/connect`, headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect((await c.post(`${I}/connect`, body)).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/connect`, body, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/connect`, body, { origin: null })).statusCode).toBe(403);
    expect((await v.get(`${I}/connect`)).statusCode).toBe(404);
  });

  it("valida el cuerpo y el sitio: uno de otro negocio o inexistente no existe (404), uno mal formado es 400", async () => {
    const v = await valeria();
    expect((await v.post(`${I}/connect`, { locationId: other.locationId })).json()).toMatchObject({ reason: "location_not_found" });
    expect((await v.post(`${I}/connect`, { locationId: randomUUID() })).statusCode).toBe(404);
    expect((await v.post(`${I}/connect`, { locationId: "no-es-uuid" })).statusCode).toBe(400);
    expect((await v.post(`${I}/connect`, {})).statusCode).toBe(400);
    expect((await v.post(`${I}/connect`, { locationId: SITE, extra: 1 })).statusCode).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it("sin la configuración del servidor responde 409 instagram_not_configured", async () => {
    const v = await login("valeria", bare);
    const res = await v.post(`${I}/connect`, { locationId: SITE });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "instagram_not_configured" });
  });

  it("ya no existe la renovación: POST /refresh es 404", async () => {
    expect((await (await valeria()).post(`${I}/refresh`, { locationId: SITE })).statusCode).toBe(404);
  });
});

describe("callback con una sola cuenta", () => {
  it("conecta directo: canjea el código, lista las cuentas, guarda cifrado sin vencimiento y suscribe los mensajes", async () => {
    const v = await valeria();
    expect(await connect(v, NORTE)).toEqual({ instagram: "ok", reason: null, selection: null });

    expect(fake.calls.map((c) => c.step)).toEqual(["code", "accounts", "subscribe"]);
    expect(fake.calls[0].host).toBe("fake.graph");
    expect(fake.calls[0].query).toMatchObject({ client_id: "app-1", redirect_uri: CALLBACK, code: "good-code" });
    expect(fake.calls[1].auth).toMatch(/^igtoken-/);
    expect(fake.calls[2].form).toEqual({ subscribed_fields: "messages" });
    expect(fake.subscribed.has(IG1.id)).toBe(true);

    const [c] = await rows();
    expect(c).toMatchObject({ tenant_id: tenant, location_id: NORTE, external_account_id: IG1.id, display_name: "salon.aurora", status: "ok", last_error: null, token_expires_at: null });
    expect(c.token_issued_at.getTime()).toBe(now.getTime());
    expect(Buffer.from(c.token_enc).includes("igtoken-")).toBe(false);
    expect(decryptSecret(c.token_enc, KEY, c.id)).toMatch(/^igtoken-/);
    expect(await connections.readToken(tenant, NORTE, "instagram")).toMatch(/^igtoken-/);

    // y la consola lo ve, sin token
    const res = await v.get(`${I}/status`);
    const s = InstagramStatus.parse(res.json());
    expect(s.configured && s.sites.find((x) => x.locationId === NORTE)).toMatchObject({ connected: true, status: "ok", username: "salon.aurora", expiresAt: null, expiringSoon: false });
    expect(res.body).not.toMatch(/igtoken|token/i);
  });

  it("si Meta informa un vencimiento se guarda tal cual, sin trabajo de renovación", async () => {
    fake.expiresIn = 5_184_000;
    await connect(await valeria());
    const [c] = await rows();
    expect(c.token_expires_at.getTime() - now.getTime()).toBe(5_184_000_000);
  });

  it("sin cuentas compartidas, vuelve con no_accounts y no guarda nada", async () => {
    fake.account("good-code", []);
    expect(await connect(await valeria())).toEqual({ instagram: "error", reason: "no_accounts", selection: null });
    expect(await rows()).toHaveLength(0);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("una cuenta ya conectada a OTRO negocio da account_in_use, sin decir de quién, y no toca esa conexión", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status) VALUES ($1, $2, 'instagram', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, IG1.id],
    );
    const v = await valeria();
    const res = await v.post(`${I}/connect`, { locationId: SITE });
    const cb = await v.callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    expect(outcome(cb)).toMatchObject({ instagram: "error", reason: "account_in_use" });
    expect(String(cb.headers.location)).not.toContain(other.tenantId);
    expect((await rows()).map((r) => [r.tenant_id, r.display_name])).toEqual([[other.tenantId, "ajena"]]);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("la misma cuenta en otro sitio de la misma empresa tampoco se acepta", async () => {
    const v = await valeria();
    await connect(v, SITE);
    expect(await connect(v, NORTE)).toMatchObject({ instagram: "error", reason: "account_in_use" });
  });

  it("si la suscripción falla, la conexión queda guardada en error con texto fijo y el sitio no resuelve", async () => {
    fake.fail("subscribe", 500);
    expect(await connect(await valeria())).toMatchObject({ instagram: "error", reason: "subscribe_failed" });
    const [c] = await rows();
    expect(c).toMatchObject({ status: "error", external_account_id: IG1.id });
    expect(c.last_error).toMatch(/suscribir/);
    expect(c.last_error).not.toMatch(/falla de prueba/); // nunca el texto de Meta
    expect(await q("SELECT * FROM resolve_channel_location('instagram', $1)", [IG1.id])).toHaveLength(0);
  });

  it("fallos de Meta al canjear: exchange_failed, sin guardar nada ni repetir lo recibido", async () => {
    for (const step of ["code", "accounts"] as const) {
      fake = new FakeMeta();
      fake.account("good-code", [IG1]);
      fake.fail(step, 400);
      expect(await connect(await valeria())).toMatchObject({ instagram: "error", reason: "exchange_failed" });
    }
    expect(await rows()).toHaveLength(0);
    expect(await connect(await valeria(), SITE, "codigo-raro")).toMatchObject({ instagram: "error", reason: "exchange_failed" });
  });
});

describe("callback con varias cuentas: selección pendiente", () => {
  it("redirige a la consola con el id de la selección, sin guardar ni suscribir nada todavía", async () => {
    const id = await toSelection(await valeria());
    expect(id).toBeTruthy();
    expect(await rows()).toHaveLength(0);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
    expect(fake.calls.map((c) => c.step)).toEqual(["code", "accounts"]);
  });

  it("GET /selection/:id devuelve el sitio y las cuentas (solo ids y @usuario, nunca tokens)", async () => {
    const v = await valeria();
    const id = await toSelection(v, NORTE);
    const res = await v.get(`${I}/selection/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const sel = InstagramSelection.parse(res.json());
    expect(sel.locationId).toBe(NORTE);
    expect(sel.accounts).toEqual([
      { id: IG1.id, name: IG1.username },
      { id: IG2.id, name: IG2.username },
    ]);
    expect(res.body).not.toMatch(/igtoken|token/i);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(200); // verla no la gasta
  });

  it("solo la ve quien inició el flujo: otro administrador del mismo negocio, el staff y quien no tiene sesión no", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const o = await otroAdmin();
    expect((await o.get(`${I}/selection/${id}`)).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await o.post(`${I}/select`, { selectionId: id, accountId: IG1.id })).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await (await camila()).get(`${I}/selection/${id}`)).statusCode).toBe(403);
    expect((await server.app.inject({ method: "GET", url: `${I}/selection/${id}` })).statusCode).toBe(401);
    expect(await rows()).toHaveLength(0);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(200);
  });

  it("un id inventado, mal formado o vencido es 'no existe' (404 uniforme)", async () => {
    const v = await valeria();
    for (const id of ["x", randomBytes(24).toString("base64url"), "a".repeat(80), "con espacios y ñ"]) {
      const res = await v.get(`${I}/selection/${id}`);
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toMatchObject({ reason: "instagram_selection_expired" });
    }
    const id = await toSelection(v);
    now = new Date(now.getTime() + 11 * 60_000);
    expect((await v.get(`${I}/selection/${id}`)).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await v.post(`${I}/select`, { selectionId: id, accountId: IG1.id })).statusCode).toBe(404);
    expect(await rows()).toHaveLength(0);
  });

  it("POST /select conecta la cuenta elegida (cifrado, sin vencimiento) y consume la selección", async () => {
    const v = await valeria();
    const id = await toSelection(v, NORTE);
    const res = await v.post(`${I}/select`, { selectionId: id, accountId: IG2.id });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ username: IG2.username });
    expect(res.body).not.toMatch(/igtoken|token/i);
    const [c] = await rows();
    expect(c).toMatchObject({ location_id: NORTE, external_account_id: IG2.id, display_name: IG2.username, status: "ok", token_expires_at: null });
    expect(Buffer.from(c.token_enc).includes("igtoken")).toBe(false);
    expect(decryptSecret(c.token_enc, KEY, c.id)).toMatch(/^igtoken-/);
    // solo se suscribe la elegida
    expect([...fake.subscribed]).toEqual([IG2.id]);
    // de un solo uso
    expect((await v.post(`${I}/select`, { selectionId: id, accountId: IG2.id })).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(404);
  });

  it("una cuenta que no está entre las compartidas se rechaza sin gastar la selección", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    for (const accountId of [IG3.id, "no-existe", "0"]) {
      const res = await v.post(`${I}/select`, { selectionId: id, accountId });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ reason: "instagram_account_not_found" });
    }
    expect(await rows()).toHaveLength(0);
    expect((await v.post(`${I}/select`, { selectionId: id, accountId: IG1.id })).statusCode).toBe(200);
  });

  it("account_in_use conserva la selección: se puede elegir otra cuenta y entonces se consume", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status) VALUES ($1, $2, 'instagram', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, IG2.id],
    );
    const v = await valeria();
    const id = await toSelection(v);
    const res = await v.post(`${I}/select`, { selectionId: id, accountId: IG2.id });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "instagram_account_in_use" });
    expect(res.body).not.toContain(other.tenantId);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(200);
    expect((await v.post(`${I}/select`, { selectionId: id, accountId: IG1.id })).statusCode).toBe(200);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(404);
  });

  it("si la suscripción falla al elegir, la conexión queda en error con texto fijo y la selección sigue", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    fake.fail("subscribe", 500);
    const res = await v.post(`${I}/select`, { selectionId: id, accountId: IG1.id });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ reason: "instagram_subscribe_failed" });
    const [c] = await rows();
    expect(c).toMatchObject({ status: "error", external_account_id: IG1.id });
    expect(c.last_error).toMatch(/suscribir/);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(200);
  });

  it("dos elecciones a la vez de la misma selección crean una sola conexión", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const body = { selectionId: id, accountId: IG1.id };
    const codes = (await Promise.all([v.post(`${I}/select`, body), v.post(`${I}/select`, body)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 404]);
    expect(await rows()).toHaveLength(1);
  });

  it("select valida el cuerpo, exige administrador y origen de confianza", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const body = { selectionId: id, accountId: IG1.id };
    expect((await v.post(`${I}/select`, {})).statusCode).toBe(400);
    expect((await v.post(`${I}/select`, { ...body, extra: 1 })).statusCode).toBe(400);
    expect((await v.post(`${I}/select`, { selectionId: "corto", accountId: "1" })).statusCode).toBe(400);
    expect((await (await camila()).post(`${I}/select`, body)).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/select`, body, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/select`, body, { origin: null })).statusCode).toBe(403);
    expect((await server.app.inject({ method: "POST", url: `${I}/select`, headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect(await rows()).toHaveLength(0);
    expect((await v.post(`${I}/select`, body)).statusCode).toBe(200);
  });

  it("cancelar descarta la selección (DELETE) sin tocar la de otro", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const o = await otroAdmin();
    expect((await o.send("DELETE", `${I}/selection/${id}`)).statusCode).toBe(204);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(200);
    expect((await v.send("DELETE", `${I}/selection/${id}`)).statusCode).toBe(204);
    expect((await v.get(`${I}/selection/${id}`)).statusCode).toBe(404);
  });

  it("una selección de Instagram no se ve ni se consume desde las rutas de Messenger, ni al revés", async () => {
    const v = await valeria();
    const igId = await toSelection(v);
    expect((await v.get(`${MSG}/selection/${igId}`)).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await v.post(`${MSG}/select`, { selectionId: igId, pageId: IG1.id })).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await v.send("DELETE", `${MSG}/selection/${igId}`)).statusCode).toBe(204); // no la descarta
    expect((await v.get(`${I}/selection/${igId}`)).statusCode).toBe(200);
    // y una de Messenger no sirve en Instagram
    fakeFb.authorize("fb-multi", [FAKE_PAGE, FAKE_PAGE_2]);
    const st = stateOf((await v.post(`${MSG}/connect`, { locationId: SITE })).json().url);
    const cb = new URL(String((await v.callback(`code=fb-multi&state=${encodeURIComponent(st)}`, undefined, MSG)).headers.location));
    expect(cb.searchParams.get("messenger")).toBe("select");
    const msgId = cb.searchParams.get("selection")!;
    expect((await v.get(`${I}/selection/${msgId}`)).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await v.post(`${I}/select`, { selectionId: msgId, accountId: FAKE_PAGE.id })).json()).toMatchObject({ reason: "instagram_selection_expired" });
    expect((await v.get(`${MSG}/selection/${msgId}`)).statusCode).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  it("sin la configuración del servidor, las rutas de selección responden 409", async () => {
    const v = await login("valeria", bare);
    expect((await v.get(`${I}/selection/${randomBytes(24).toString("base64url")}`)).json()).toMatchObject({ reason: "instagram_not_configured" });
    expect((await v.post(`${I}/select`, { selectionId: randomBytes(24).toString("base64url"), accountId: "1" })).json()).toMatchObject({ reason: "instagram_not_configured" });
  });
});

describe("callback: el state y la sesión", () => {
  it("el usuario canceló, Meta devolvió un error o faltan datos: vuelve con un motivo de la lista cerrada", async () => {
    const v = await valeria();
    const st = encodeURIComponent(stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url));
    expect(outcome(await v.callback(`error=access_denied&error_reason=user_denied&state=${st}`))).toMatchObject({ instagram: "error", reason: "denied" });
    expect(outcome(await v.callback(`error=server_error&state=${st}`))).toMatchObject({ instagram: "error", reason: "provider_error" });
    expect(outcome(await v.callback(`code=good-code`))).toMatchObject({ reason: "invalid_state" }); // sin state
    expect(outcome(await v.callback(`state=${st}`))).toMatchObject({ reason: "invalid_state" }); // sin código
    expect(outcome(await v.callback(``))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${"x".repeat(2000)}`))).toMatchObject({ reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
  });

  it("el state no sirve alterado, repetido, vencido ni sin sesión", async () => {
    const v = await valeria();
    const st = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st.slice(0, -3) + "AAA")}`))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ instagram: "ok" });
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "invalid_state" }); // repetirlo no sirve
    const st2 = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    now = new Date(now.getTime() + 11 * 60_000);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st2)}`))).toMatchObject({ reason: "expired_state" });
    const st3 = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await server.app.inject({ method: "GET", url: `${I}/callback?code=good-code&state=${encodeURIComponent(st3)}` }))).toMatchObject({ reason: "no_session" });
  });

  it("un state de otro usuario no sirve, y quien no es administrador no conecta aunque tenga un state", async () => {
    const v = await valeria();
    const c = await camila();
    const st = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await c.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "forbidden" });
    const o = await otroAdmin();
    expect(outcome(await o.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "invalid_state" });
    expect(await rows()).toHaveLength(0);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ instagram: "ok" });
  });

  it("un state de Messenger (mismo negocio, usuario y sitio, misma clave) se rechaza en el callback de Instagram", async () => {
    const [{ id: userId }] = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.valeria.email])).rows;
    const fb = new MetaOAuthState(KEY, () => now.getTime(), "messenger").issue(tenant, userId, SITE);
    expect(outcome(await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(fb)}`))).toMatchObject({ instagram: "error", reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("un state de otro negocio no sirve", async () => {
    const [{ id: userId }] = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.valeria.email])).rows;
    const st = new MetaOAuthState(KEY, () => now.getTime(), "instagram").issue(other.tenantId, userId, other.locationId);
    expect(outcome(await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "invalid_state" });
    expect(await rows()).toHaveLength(0);
  });

  it("sin la configuración del servidor, vuelve con not_configured", async () => {
    const v = await login("valeria", bare);
    expect(outcome(await v.callback("code=x&state=y"))).toMatchObject({ instagram: "error", reason: "not_configured" });
  });

  it("ningún token ni secreto llega a una respuesta", async () => {
    const v = await valeria();
    const res = await v.post(`${I}/connect`, { locationId: SITE });
    const cb = await v.callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    const everything = JSON.stringify([res.body, cb.body, cb.headers, (await v.get(`${I}/status`)).body]);
    expect(everything).not.toMatch(/igtoken-|msecret|good-code/);
  });
});

describe("reconectar un sitio", () => {
  it("con otra cuenta reemplaza la conexión (misma fila) y da de baja la suscripción de la anterior", async () => {
    const v = await valeria();
    expect(await connect(v, SITE)).toMatchObject({ instagram: "ok" });
    const [before] = await rows();
    const oldToken = await connections.readToken(tenant, SITE, "instagram");
    fake.account("code-2", [IG2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ instagram: "ok" });
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, external_account_id: IG2.id, display_name: IG2.username, status: "ok" });
    // la anterior se desuscribió con SU token; la nueva quedó suscrita
    expect(fake.stepCalls("unsubscribe").map((c) => [c.path, c.auth])).toEqual([[`/${IG1.id}/subscribed_apps`, oldToken]]);
    expect([...fake.subscribed]).toEqual([IG2.id]);
    expect(await q("SELECT * FROM resolve_channel_location('instagram', $1)", [IG1.id])).toHaveLength(0);
  });

  it("también al elegir entre varias cuentas; y reconectar la misma cuenta no la desuscribe", async () => {
    const v = await valeria();
    await connect(v, SITE);
    const id = await toSelection(v, SITE, [IG1, IG2]);
    expect((await v.post(`${I}/select`, { selectionId: id, accountId: IG2.id })).statusCode).toBe(200);
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    fake.account("code-2", [IG2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ instagram: "ok" });
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("aunque Meta falle al desuscribir la anterior, el cambio se hace", async () => {
    const v = await valeria();
    await connect(v, SITE);
    fake.fail("unsubscribe", 500);
    fake.account("code-2", [IG2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ instagram: "ok" });
    expect((await rows())[0]).toMatchObject({ external_account_id: IG2.id, status: "ok" });
  });

  it("un sitio no se mezcla con otro", async () => {
    const v = await valeria();
    await connect(v, SITE);
    fake.account("code-2", [IG2]);
    await connect(v, NORTE, "code-2");
    expect((await rows()).map((r) => [r.location_id, r.external_account_id])).toEqual([
      [SITE, IG1.id],
      [NORTE, IG2.id],
    ]);
  });
});

describe("disconnect", () => {
  it("da de baja: quita la suscripción, la fila y el token; el sitio deja de resolver", async () => {
    const v = await valeria();
    await connect(v);
    const res = await v.post(`${I}/disconnect`, { locationId: SITE });
    expect(res.statusCode).toBe(204);
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    expect(fake.subscribed.has(IG1.id)).toBe(false);
    expect(await rows()).toHaveLength(0);
    expect(await q("SELECT * FROM resolve_channel_location('instagram', $1)", [IG1.id])).toHaveLength(0);
    expect((await v.post(`${I}/disconnect`, { locationId: SITE })).json()).toMatchObject({ reason: "instagram_not_connected" });
  });

  it("aunque Meta falle al quitar la suscripción, la baja local se hace", async () => {
    const v = await valeria();
    await connect(v);
    fake.fail("unsubscribe", 500);
    expect((await v.post(`${I}/disconnect`, { locationId: SITE })).statusCode).toBe(204);
    expect(await rows()).toHaveLength(0);
  });

  it("es del administrador, con origen de confianza, y no alcanza a otro negocio", async () => {
    const v = await valeria();
    await connect(v);
    const c = await camila();
    expect((await c.post(`${I}/disconnect`, { locationId: SITE })).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/disconnect`, { locationId: SITE }, { origin: "https://evil.example" })).statusCode).toBe(403);
    await admin.query(`INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, status) VALUES ($1, $2, 'instagram', 'ajena-1', 'ok')`, [other.tenantId, other.locationId]);
    expect((await v.post(`${I}/disconnect`, { locationId: other.locationId })).json()).toMatchObject({ reason: "instagram_not_connected" });
    expect(await rows()).toHaveLength(2);
  });
});

describe("estado de la conexión en la consola", () => {
  it("marca vencida solo una conexión cuyo vencimiento (informado por Meta) ya pasó; nunca avisa 'vence pronto'", async () => {
    fake.expiresIn = 3 * 86_400; // 3 días
    const v = await valeria();
    await connect(v);
    const site = async () => {
      const s = InstagramStatus.parse((await v.get(`${I}/status`)).json());
      return s.configured ? s.sites.find((x) => x.locationId === SITE)! : null;
    };
    expect(await site()).toMatchObject({ status: "ok", expiringSoon: false });
    now = new Date(now.getTime() + 4 * 86_400_000);
    expect(await site()).toMatchObject({ status: "expired", expiringSoon: false });
  });
});
