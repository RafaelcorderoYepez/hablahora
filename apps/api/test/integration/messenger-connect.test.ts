import { randomBytes, randomUUID } from "node:crypto";
import { MessengerSelection, MessengerStatus } from "@hablahora/contracts";
import { ChannelConnectionService, createBusinessRecords, decryptSecret, MemoryEmailSender } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { MetaOAuthState } from "../../src/meta-oauth.js";
import { createMessengerConnect } from "../../src/messenger-setup.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FAKE_PAGE, FAKE_PAGE_2, FAKE_PAGE_3, FakeFacebook } from "../../../../test/support/fake-meta.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * Conectar Messenger desde la consola (Facebook Login) por HTTP: `state` firmado y ligado a sesión, negocio y sitio (con su
 * propio dominio); una página se conecta directo y varias pasan por una selección pendiente (en memoria, cifrada, solo de
 * quien la inició); permisos por rol y guardia de origen; aislamiento entre negocios; el token de la página cifrado con AAD
 * que nunca sale; reconexión, baja. Facebook es un falso en memoria (test/support/fake-meta.ts).
 */

const KEY = randomBytes(32).toString("base64");
const CALLBACK = `${ORIGIN}/api/merchant/integrations/messenger/callback`;
const M = "/api/merchant/integrations/messenger";
const OTHER_ADMIN = { email: "otro-admin@salon-aurora.test", name: "Otro admin" };

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let fake: FakeFacebook;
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
  fake = new FakeFacebook();
  connections = new ChannelConnectionService(app, KEY);
  const msgr = createMessengerConnect({
    db: app,
    connections,
    clock: () => now,
    fetchImpl: (input, init) => fake.fetch(input, init),
    config: { appId: "app-1", appSecret: "msecret", key: KEY, redirectUri: CALLBACK, oauthBase: "https://fake.facebook", graphBase: "https://fake.graph" },
  });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, messengerConnect: msgr.routes, clock: () => now } });
  bare = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN } });
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio messenger",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `msgr-${randomUUID().slice(0, 8)}`,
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
  fake = new FakeFacebook();
  fake.authorize("good-code", [FAKE_PAGE]);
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
    /** el callback lo abre el navegador con la cookie y sin origen (navegación desde Facebook) */
    callback: (qs: string, cookie = b.cookie) => srv.app.inject({ method: "GET", url: `${M}/callback?${qs}`, headers: cookie ? { cookie } : {} }),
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
  return { messenger: u.searchParams.get("messenger"), reason: u.searchParams.get("reason"), selection: u.searchParams.get("selection") };
};

/** connect -> consentimiento -> callback; devuelve lo que dice la redirección. */
async function connect(v: Session, locationId: string = SITE, code = "good-code") {
  const res = await v.post(`${M}/connect`, { locationId });
  expect(res.statusCode).toBe(200);
  return outcome(await v.callback(`code=${code}&state=${encodeURIComponent(stateOf(res.json().url))}`));
}
/** con varias páginas: llega a la selección y devuelve su id. */
async function toSelection(v: Session, locationId: string = SITE, pages = [FAKE_PAGE, FAKE_PAGE_2]) {
  fake.authorize("multi-code", pages);
  const r = await connect(v, locationId, "multi-code");
  expect(r).toMatchObject({ messenger: "select", reason: null });
  expect(r.selection).toMatch(/^[\w-]{32}$/);
  return r.selection!;
}
const rows = () => q("SELECT * FROM channel_connections WHERE provider = 'messenger' ORDER BY created_at");

describe("status", () => {
  it("sin la configuración del servidor responde configured: false", async () => {
    const v = await login("valeria", bare);
    expect((await v.get(`${M}/status`)).json()).toEqual({ configured: false });
  });

  it("lista cada sitio sin conectar; lo lee todo el equipo y exige sesión", async () => {
    for (const who of [await valeria(), await camila()]) {
      const res = await who.get(`${M}/status`);
      expect(res.statusCode).toBe(200);
      const s = MessengerStatus.parse(res.json());
      expect(s.configured && s.sites.map((x) => [x.locationId, x.connected, x.status, x.pageName])).toEqual([
        [SITE, false, null, null],
        [NORTE, false, null, null],
      ]);
    }
    expect((await server.app.inject({ method: "GET", url: `${M}/status` })).statusCode).toBe(401);
  });
});

describe("connect", () => {
  it("devuelve la URL del diálogo de Facebook con la redirección exacta, los permisos y el state firmado, sin secretos", async () => {
    const res = await (await valeria()).post(`${M}/connect`, { locationId: NORTE });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const u = new URL(res.json().url);
    expect(u.origin + u.pathname).toBe("https://fake.facebook/v23.0/dialog/oauth");
    expect(u.searchParams.get("client_id")).toBe("app-1");
    expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe("pages_show_list,pages_messaging,pages_manage_metadata,business_management");
    expect(u.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(res.body).not.toContain("msecret");
  });

  it("pide sesión, rol de administrador y un origen de confianza, y es solo POST", async () => {
    const v = await valeria();
    const body = { locationId: SITE };
    expect((await server.app.inject({ method: "POST", url: `${M}/connect`, headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect((await (await camila()).post(`${M}/connect`, body)).statusCode).toBe(403);
    expect((await v.send("POST", `${M}/connect`, body, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${M}/connect`, body, { origin: null })).statusCode).toBe(403);
    expect((await v.get(`${M}/connect`)).statusCode).toBe(404);
  });

  it("valida el cuerpo y el sitio: uno de otro negocio o inexistente no existe (404), uno mal formado es 400", async () => {
    const v = await valeria();
    expect((await v.post(`${M}/connect`, { locationId: other.locationId })).json()).toMatchObject({ reason: "location_not_found" });
    expect((await v.post(`${M}/connect`, { locationId: randomUUID() })).statusCode).toBe(404);
    expect((await v.post(`${M}/connect`, { locationId: "no-es-uuid" })).statusCode).toBe(400);
    expect((await v.post(`${M}/connect`, {})).statusCode).toBe(400);
    expect((await v.post(`${M}/connect`, { locationId: SITE, extra: 1 })).statusCode).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it("sin la configuración del servidor responde 409 messenger_not_configured", async () => {
    const res = await (await login("valeria", bare)).post(`${M}/connect`, { locationId: SITE });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "messenger_not_configured" });
  });
});

describe("callback con una sola página", () => {
  it("conecta directo: canjea el código, pide el token largo, lista las páginas, guarda cifrado y suscribe los mensajes", async () => {
    const v = await valeria();
    expect(await connect(v, NORTE)).toEqual({ messenger: "ok", reason: null, selection: null });

    expect(fake.calls.map((c) => c.step)).toEqual(["code", "long", "pages", "subscribe"]);
    expect(fake.calls[0].query).toMatchObject({ client_id: "app-1", redirect_uri: CALLBACK, code: "good-code" });
    expect(fake.calls[1].query).toMatchObject({ grant_type: "fb_exchange_token", client_id: "app-1" });
    // el token de usuario solo sirve para listar las páginas; la suscripción usa el de la PÁGINA
    expect(fake.calls[2].auth).toMatch(/^fblong-/);
    expect(fake.calls[3].auth).toBe(FAKE_PAGE.token);
    expect(fake.calls[3].form).toEqual({ subscribed_fields: "messages" });
    expect(fake.subscribed.has(FAKE_PAGE.id)).toBe(true);

    const [c] = await rows();
    expect(c).toMatchObject({ tenant_id: tenant, location_id: NORTE, external_account_id: FAKE_PAGE.id, display_name: FAKE_PAGE.name, status: "ok", last_error: null, token_expires_at: null });
    expect(c.token_issued_at.getTime()).toBe(now.getTime());
    // cifrado con la clave y con el id de la conexión como AAD: nunca en claro, y no sirve en otra fila
    expect(Buffer.from(c.token_enc).includes("pagetoken")).toBe(false);
    expect(Buffer.from(c.token_enc).includes("fblong")).toBe(false);
    expect(decryptSecret(c.token_enc, KEY, c.id)).toBe(FAKE_PAGE.token);
    expect(() => decryptSecret(c.token_enc, KEY, randomUUID())).toThrow();
    expect(await connections.readToken(tenant, NORTE, "messenger")).toBe(FAKE_PAGE.token);
    // el token de usuario no se guarda en ninguna parte
    const all = JSON.stringify(await q("SELECT * FROM channel_connections"));
    expect(all).not.toContain("fblong");

    // la consola lo ve, sin token; sin renovación (no hay vencimiento)
    const res = await v.get(`${M}/status`);
    const s = MessengerStatus.parse(res.json());
    expect(s.configured && s.sites.find((x) => x.locationId === NORTE)).toMatchObject({ connected: true, status: "ok", pageName: FAKE_PAGE.name, lastError: null });
    expect(res.body).not.toMatch(/pagetoken|fblong|fbshort|token/i);
  });

  it("sin páginas autorizadas, vuelve con no_pages y no guarda nada", async () => {
    fake.authorize("sin-paginas", []);
    expect(await connect(await valeria(), SITE, "sin-paginas")).toEqual({ messenger: "error", reason: "no_pages", selection: null });
    expect(await rows()).toHaveLength(0);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("una página ya conectada a OTRO negocio da account_in_use, sin decir de quién, y no toca esa conexión", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status) VALUES ($1, $2, 'messenger', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, FAKE_PAGE.id],
    );
    const res = await (await valeria()).post(`${M}/connect`, { locationId: SITE });
    const cb = await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    expect(outcome(cb)).toMatchObject({ messenger: "error", reason: "account_in_use" });
    expect(String(cb.headers.location)).not.toContain(other.tenantId);
    expect((await rows()).map((r) => [r.tenant_id, r.display_name])).toEqual([[other.tenantId, "ajena"]]);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("la misma página en otro sitio de la misma empresa tampoco se acepta", async () => {
    const v = await valeria();
    expect(await connect(v, SITE)).toMatchObject({ messenger: "ok" });
    expect(await connect(v, NORTE)).toMatchObject({ messenger: "error", reason: "account_in_use" });
  });

  it("si la suscripción falla, la conexión queda guardada en error con texto fijo y el sitio no resuelve", async () => {
    fake.fail("subscribe", 500);
    expect(await connect(await valeria())).toMatchObject({ messenger: "error", reason: "subscribe_failed" });
    const [c] = await rows();
    expect(c).toMatchObject({ status: "error", external_account_id: FAKE_PAGE.id });
    expect(c.last_error).toMatch(/suscribir/);
    expect(c.last_error).not.toMatch(/falla de prueba/);
    expect(await q("SELECT * FROM resolve_channel_location('messenger', $1)", [FAKE_PAGE.id])).toHaveLength(0);
  });

  it("fallos de Facebook al canjear: exchange_failed, sin guardar nada ni repetir lo recibido", async () => {
    for (const step of ["code", "long", "pages"] as const) {
      fake = new FakeFacebook();
      fake.authorize("good-code");
      fake.fail(step, 400);
      expect(await connect(await valeria())).toMatchObject({ messenger: "error", reason: "exchange_failed" });
    }
    expect(await rows()).toHaveLength(0);
    expect(await connect(await valeria(), SITE, "codigo-raro")).toMatchObject({ messenger: "error", reason: "exchange_failed" });
  });
});

describe("callback con varias páginas: selección pendiente", () => {
  it("redirige a la consola con el id de la selección, sin guardar ni suscribir nada todavía", async () => {
    const id = await toSelection(await valeria());
    expect(id).toBeTruthy();
    expect(await rows()).toHaveLength(0);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
    expect(fake.calls.map((c) => c.step)).toEqual(["code", "long", "pages"]);
  });

  it("GET /selection/:id devuelve el sitio y las páginas (solo ids y nombres, nunca tokens)", async () => {
    const v = await valeria();
    const id = await toSelection(v, NORTE);
    const res = await v.get(`${M}/selection/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const sel = MessengerSelection.parse(res.json());
    expect(sel.locationId).toBe(NORTE);
    expect(sel.pages).toEqual([
      { id: FAKE_PAGE.id, name: FAKE_PAGE.name },
      { id: FAKE_PAGE_2.id, name: FAKE_PAGE_2.name },
    ]);
    expect(res.body).not.toMatch(/pagetoken|fblong|token/i);
    // verla no la gasta
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(200);
  });

  it("solo la ve quien inició el flujo: otro administrador del mismo negocio, el staff y quien no tiene sesión no", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const o = await otroAdmin();
    expect((await o.get(`${M}/selection/${id}`)).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await o.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id })).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await (await camila()).get(`${M}/selection/${id}`)).statusCode).toBe(403);
    expect((await server.app.inject({ method: "GET", url: `${M}/selection/${id}` })).statusCode).toBe(401);
    expect(await rows()).toHaveLength(0);
    // y para Valeria sigue viva
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(200);
  });

  it("un id inventado, mal formado o vencido es 'no existe' (404 uniforme)", async () => {
    const v = await valeria();
    for (const id of ["x", randomBytes(24).toString("base64url"), "a".repeat(80), "con espacios y ñ"]) {
      const res = await v.get(`${M}/selection/${id}`);
      expect(res.statusCode, id).toBe(404);
      expect(res.json()).toMatchObject({ reason: "messenger_selection_expired" });
    }
    const id = await toSelection(v);
    now = new Date(now.getTime() + 11 * 60_000);
    expect((await v.get(`${M}/selection/${id}`)).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id })).statusCode).toBe(404);
    expect(await rows()).toHaveLength(0);
  });

  it("POST /select conecta la página elegida (token de ESA página, cifrado) y consume la selección", async () => {
    const v = await valeria();
    const id = await toSelection(v, NORTE);
    const res = await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE_2.id });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pageName: FAKE_PAGE_2.name });
    expect(res.body).not.toMatch(/pagetoken|token/i);
    const [c] = await rows();
    expect(c).toMatchObject({ location_id: NORTE, external_account_id: FAKE_PAGE_2.id, display_name: FAKE_PAGE_2.name, status: "ok", token_expires_at: null });
    expect(Buffer.from(c.token_enc).includes("pagetoken")).toBe(false);
    expect(decryptSecret(c.token_enc, KEY, c.id)).toBe(FAKE_PAGE_2.token);
    // solo se suscribe la elegida
    expect([...fake.subscribed]).toEqual([FAKE_PAGE_2.id]);
    expect(fake.stepCalls("subscribe")[0].auth).toBe(FAKE_PAGE_2.token);
    // de un solo uso
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE_2.id })).json()).toMatchObject({ reason: "messenger_selection_expired" });
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(404);
  });

  it("una página que no está entre las autorizadas se rechaza sin gastar la selección", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    for (const pageId of [FAKE_PAGE_3.id, "no-existe", "0"]) {
      const res = await v.post(`${M}/select`, { selectionId: id, pageId });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ reason: "messenger_page_not_found" });
    }
    expect(await rows()).toHaveLength(0);
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id })).statusCode).toBe(200);
  });

  it("account_in_use conserva la selección: se puede elegir otra página y entonces se consume", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status) VALUES ($1, $2, 'messenger', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, FAKE_PAGE_2.id],
    );
    const v = await valeria();
    const id = await toSelection(v);
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE_2.id })).json()).toMatchObject({ reason: "messenger_account_in_use" });
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(200);
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id })).statusCode).toBe(200);
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(404);
  });

  it("si la suscripción falla, la selección sigue y se puede reintentar", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    fake.fail("subscribe", 500);
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id })).statusCode).toBe(503);
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(200);
  });

  it("dos elecciones a la vez de la misma selección crean una sola conexión", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const body = { selectionId: id, pageId: FAKE_PAGE.id };
    const codes = (await Promise.all([v.post(`${M}/select`, body), v.post(`${M}/select`, body)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 404]);
    expect(await rows()).toHaveLength(1);
  });

  it("select valida el cuerpo, exige administrador y origen de confianza", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const body = { selectionId: id, pageId: FAKE_PAGE.id };
    expect((await v.post(`${M}/select`, {})).statusCode).toBe(400);
    expect((await v.post(`${M}/select`, { ...body, extra: 1 })).statusCode).toBe(400);
    expect((await v.post(`${M}/select`, { selectionId: "corto", pageId: "1" })).statusCode).toBe(400);
    expect((await (await camila()).post(`${M}/select`, body)).statusCode).toBe(403);
    expect((await v.send("POST", `${M}/select`, body, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${M}/select`, body, { origin: null })).statusCode).toBe(403);
    expect((await server.app.inject({ method: "POST", url: `${M}/select`, headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect(await rows()).toHaveLength(0);
    expect((await v.post(`${M}/select`, body)).statusCode).toBe(200);
  });

  it("una página ya conectada a otro negocio da account_in_use (409) sin decir de quién", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status) VALUES ($1, $2, 'messenger', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, FAKE_PAGE_2.id],
    );
    const v = await valeria();
    const id = await toSelection(v);
    const res = await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE_2.id });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "messenger_account_in_use" });
    expect(res.body).not.toContain(other.tenantId);
    expect((await rows()).map((r) => r.display_name)).toEqual(["ajena"]);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("si la suscripción falla al elegir, la conexión queda en error con texto fijo", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    fake.fail("subscribe", 500);
    const res = await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE.id });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ reason: "messenger_subscribe_failed" });
    const [c] = await rows();
    expect(c).toMatchObject({ status: "error", external_account_id: FAKE_PAGE.id });
    expect(c.last_error).toMatch(/suscribir/);
  });

  it("cancelar descarta la selección (DELETE) sin tocar la de otro", async () => {
    const v = await valeria();
    const id = await toSelection(v);
    const o = await otroAdmin();
    expect((await o.send("DELETE", `${M}/selection/${id}`)).statusCode).toBe(204);
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(200);
    expect((await v.send("DELETE", `${M}/selection/${id}`)).statusCode).toBe(204);
    expect((await v.get(`${M}/selection/${id}`)).statusCode).toBe(404);
  });

  it("sin la configuración del servidor, las rutas de selección responden 409", async () => {
    const v = await login("valeria", bare);
    expect((await v.get(`${M}/selection/${randomBytes(24).toString("base64url")}`)).json()).toMatchObject({ reason: "messenger_not_configured" });
    expect((await v.post(`${M}/select`, { selectionId: randomBytes(24).toString("base64url"), pageId: "1" })).json()).toMatchObject({ reason: "messenger_not_configured" });
  });
});

describe("callback: el state y la sesión", () => {
  it("el usuario canceló, Facebook devolvió un error o faltan datos: vuelve con un motivo de la lista cerrada", async () => {
    const v = await valeria();
    const st = encodeURIComponent(stateOf((await v.post(`${M}/connect`, { locationId: SITE })).json().url));
    expect(outcome(await v.callback(`error=access_denied&error_reason=user_denied&state=${st}`))).toMatchObject({ messenger: "error", reason: "denied" });
    expect(outcome(await v.callback(`error=server_error&state=${st}`))).toMatchObject({ reason: "provider_error" });
    expect(outcome(await v.callback(`code=good-code`))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`state=${st}`))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(``))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${"x".repeat(2000)}`))).toMatchObject({ reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
  });

  it("el state no sirve alterado, repetido, vencido ni sin sesión", async () => {
    const v = await valeria();
    const st = stateOf((await v.post(`${M}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st.slice(0, -3) + "AAA")}`))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ messenger: "ok" });
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "invalid_state" }); // repetido
    const st2 = stateOf((await v.post(`${M}/connect`, { locationId: SITE })).json().url);
    now = new Date(now.getTime() + 11 * 60_000);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st2)}`))).toMatchObject({ reason: "expired_state" });
    const st3 = stateOf((await v.post(`${M}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await server.app.inject({ method: "GET", url: `${M}/callback?code=good-code&state=${encodeURIComponent(st3)}` }))).toMatchObject({ reason: "no_session" });
  });

  it("un state de otro usuario no sirve (ni el del mismo negocio), y quien no es administrador no conecta", async () => {
    const v = await valeria();
    const st = encodeURIComponent(stateOf((await v.post(`${M}/connect`, { locationId: SITE })).json().url));
    expect(outcome(await (await camila()).callback(`code=good-code&state=${st}`))).toMatchObject({ reason: "forbidden" });
    expect(outcome(await (await otroAdmin()).callback(`code=good-code&state=${st}`))).toMatchObject({ reason: "invalid_state" });
    expect(await rows()).toHaveLength(0);
    expect(outcome(await v.callback(`code=good-code&state=${st}`))).toMatchObject({ messenger: "ok" });
  });

  it("un state de Instagram (mismo negocio, usuario y sitio, misma clave) se rechaza en el callback de Messenger", async () => {
    const [{ id: userId }] = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.valeria.email])).rows;
    const ig = new MetaOAuthState(KEY, () => now.getTime()).issue(tenant, userId, SITE);
    expect(outcome(await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(ig)}`))).toMatchObject({ messenger: "error", reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  it("un state de otro negocio no sirve", async () => {
    const [{ id: userId }] = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.valeria.email])).rows;
    const foreign = new MetaOAuthState(KEY, () => now.getTime(), "messenger").issue(other.tenantId, userId, other.locationId);
    expect(outcome(await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(foreign)}`))).toMatchObject({ reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
  });

  it("sin la configuración del servidor, vuelve con not_configured", async () => {
    expect(outcome(await (await login("valeria", bare)).callback("code=x&state=y"))).toMatchObject({ messenger: "error", reason: "not_configured" });
  });

  it("ningún token ni secreto llega a una respuesta", async () => {
    const v = await valeria();
    const res = await v.post(`${M}/connect`, { locationId: SITE });
    const cb = await v.callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    const everything = JSON.stringify([res.body, cb.body, cb.headers, (await v.get(`${M}/status`)).body]);
    expect(everything).not.toMatch(/pagetoken|fblong|fbshort|msecret|good-code/);
  });
});

describe("reconectar un sitio", () => {
  it("con otra página reemplaza la conexión (misma fila) y da de baja la suscripción de la anterior", async () => {
    const v = await valeria();
    expect(await connect(v, SITE)).toMatchObject({ messenger: "ok" });
    const [before] = await rows();
    fake.authorize("code-2", [FAKE_PAGE_2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ messenger: "ok" });
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, external_account_id: FAKE_PAGE_2.id, display_name: FAKE_PAGE_2.name, status: "ok" });
    expect(decryptSecret(after[0].token_enc, KEY, after[0].id)).toBe(FAKE_PAGE_2.token);
    // la anterior se desuscribió con SU token; la nueva quedó suscrita
    expect(fake.stepCalls("unsubscribe").map((c) => [c.path, c.auth])).toEqual([[`/${FAKE_PAGE.id}/subscribed_apps`, FAKE_PAGE.token]]);
    expect([...fake.subscribed]).toEqual([FAKE_PAGE_2.id]);
    expect(await q("SELECT * FROM resolve_channel_location('messenger', $1)", [FAKE_PAGE.id])).toHaveLength(0);
  });

  it("también al elegir entre varias páginas; y reconectar la misma página no la desuscribe", async () => {
    const v = await valeria();
    await connect(v, SITE);
    const id = await toSelection(v, SITE, [FAKE_PAGE, FAKE_PAGE_2]);
    expect((await v.post(`${M}/select`, { selectionId: id, pageId: FAKE_PAGE_2.id })).statusCode).toBe(200);
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    // la misma página otra vez
    fake.authorize("code-2", [FAKE_PAGE_2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ messenger: "ok" });
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    expect((await rows())).toHaveLength(1);
  });

  it("aunque Facebook falle al desuscribir la anterior, el cambio se hace", async () => {
    const v = await valeria();
    await connect(v, SITE);
    fake.fail("unsubscribe", 500);
    fake.authorize("code-2", [FAKE_PAGE_2]);
    expect(await connect(v, SITE, "code-2")).toMatchObject({ messenger: "ok" });
    expect((await rows())[0]).toMatchObject({ external_account_id: FAKE_PAGE_2.id, status: "ok" });
  });

  it("un sitio no se mezcla con otro", async () => {
    const v = await valeria();
    await connect(v, SITE);
    fake.authorize("code-2", [FAKE_PAGE_2]);
    await connect(v, NORTE, "code-2");
    expect((await rows()).map((r) => [r.location_id, r.external_account_id])).toEqual([
      [SITE, FAKE_PAGE.id],
      [NORTE, FAKE_PAGE_2.id],
    ]);
  });
});

describe("disconnect", () => {
  it("da de baja: quita la suscripción, la fila y el token; el sitio deja de resolver", async () => {
    const v = await valeria();
    await connect(v);
    const res = await v.post(`${M}/disconnect`, { locationId: SITE });
    expect(res.statusCode).toBe(204);
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    expect(fake.stepCalls("unsubscribe")[0].auth).toBe(FAKE_PAGE.token);
    expect(fake.subscribed.has(FAKE_PAGE.id)).toBe(false);
    expect(await rows()).toHaveLength(0);
    expect(await q("SELECT * FROM resolve_channel_location('messenger', $1)", [FAKE_PAGE.id])).toHaveLength(0);
    expect((await v.post(`${M}/disconnect`, { locationId: SITE })).json()).toMatchObject({ reason: "messenger_not_connected" });
  });

  it("aunque Facebook falle al quitar la suscripción, la baja local se hace", async () => {
    const v = await valeria();
    await connect(v);
    fake.fail("unsubscribe", 500);
    expect((await v.post(`${M}/disconnect`, { locationId: SITE })).statusCode).toBe(204);
    expect(await rows()).toHaveLength(0);
  });

  it("es del administrador, con origen de confianza, y no alcanza a otro negocio", async () => {
    const v = await valeria();
    await connect(v);
    expect((await (await camila()).post(`${M}/disconnect`, { locationId: SITE })).statusCode).toBe(403);
    expect((await v.send("POST", `${M}/disconnect`, { locationId: SITE }, { origin: "https://evil.example" })).statusCode).toBe(403);
    await admin.query(`INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, status) VALUES ($1, $2, 'messenger', 'ajena-1', 'ok')`, [
      other.tenantId,
      other.locationId,
    ]);
    expect((await v.post(`${M}/disconnect`, { locationId: other.locationId })).json()).toMatchObject({ reason: "messenger_not_connected" });
    expect(await rows()).toHaveLength(2);
  });
});
