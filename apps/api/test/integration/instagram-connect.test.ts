import { randomBytes, randomUUID } from "node:crypto";
import { InstagramStatus } from "@hablahora/contracts";
import { ChannelConnectionService, createBusinessRecords, MemoryEmailSender } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { createInstagramConnect } from "../../src/instagram-setup.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FakeMeta } from "../../../../test/support/fake-meta.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * Conectar Instagram desde la consola (M3) por HTTP: OAuth con `state` firmado y ligado a sesión, negocio y sitio;
 * permisos por rol y guardia de origen; aislamiento entre negocios; token cifrado que nunca sale; baja y renovación.
 * Instagram es un falso en memoria (test/support/fake-meta.ts).
 */

const KEY = randomBytes(32).toString("base64");
const CALLBACK = `${ORIGIN}/api/merchant/integrations/instagram/callback`;
const I = "/api/merchant/integrations/instagram";
const DAY = 86_400_000;
const IG_ID = "17841400000000001";

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let fake: FakeMeta;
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
  connections = new ChannelConnectionService(app, KEY);
  const ig = createInstagramConnect({
    db: app,
    connections,
    clock: () => now,
    fetchImpl: (input, init) => fake.fetch(input, init),
    config: { appId: "app-1", appSecret: "msecret", key: KEY, redirectUri: CALLBACK, oauthBase: "https://fake.meta", apiBase: "https://fake.meta" },
  });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, instagramConnect: ig.routes, clock: () => now } });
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
  fake.account("good-code");
  await admin.query("TRUNCATE channel_connections CASCADE");
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: tenant, slug: AURORA.slug });
});

async function login(who: keyof typeof AURORA_USERS, srv = server) {
  const b = browser(srv.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "POST", url: string, payload?: unknown, o: { origin?: string | null } = {}) =>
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
    /** el callback lo abre el navegador con la cookie y sin origen (navegación desde Instagram) */
    callback: (qs: string, cookie = b.cookie) => srv.app.inject({ method: "GET", url: `${I}/callback?${qs}`, headers: cookie ? { cookie } : {} }),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const outcome = (res: { statusCode: number; headers: Record<string, any> }) => {
  expect(res.statusCode).toBe(302);
  const u = new URL(String(res.headers.location));
  expect(u.origin + u.pathname).toBe(`${ORIGIN}/integraciones`);
  return { instagram: u.searchParams.get("instagram"), reason: u.searchParams.get("reason") };
};

/** Conecta un sitio de punta a punta: connect -> consentimiento -> callback. */
async function connect(v: Awaited<ReturnType<typeof valeria>>, locationId: string = SITE, code = "good-code") {
  const res = await v.post(`${I}/connect`, { locationId });
  expect(res.statusCode).toBe(200);
  return outcome(await v.callback(`code=${code}&state=${encodeURIComponent(stateOf(res.json().url))}`));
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
  it("devuelve la URL del consentimiento con los permisos, el sitio dentro del state firmado y sin secretos", async () => {
    const v = await valeria();
    const res = await v.post(`${I}/connect`, { locationId: NORTE });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const u = new URL(res.json().url);
    expect(u.origin + u.pathname).toBe("https://fake.meta/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("app-1");
    expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe("instagram_business_basic,instagram_business_manage_messages");
    expect(u.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
    expect(res.body).not.toContain("msecret");
  });

  it("pide sesión, rol de administrador y un origen de confianza", async () => {
    const v = await valeria();
    const c = await camila();
    const body = { locationId: SITE };
    expect((await server.app.inject({ method: "POST", url: `${I}/connect`, headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect((await c.post(`${I}/connect`, body)).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/connect`, body, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${I}/connect`, body, { origin: null })).statusCode).toBe(403);
    expect((await v.get(`${I}/connect`)).statusCode).toBe(404); // crear un state es una escritura: solo POST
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
});

describe("callback", () => {
  it("conecta el sitio: canjea el código, pide el token largo, lee la cuenta, guarda cifrado y suscribe los mensajes", async () => {
    const v = await valeria();
    expect(await connect(v, NORTE)).toEqual({ instagram: "ok", reason: null });

    expect(fake.calls.map((c) => c.step)).toEqual(["code", "long", "me", "subscribe"]);
    expect(fake.calls[0].form).toMatchObject({ client_id: "app-1", grant_type: "authorization_code", redirect_uri: CALLBACK, code: "good-code" });
    expect(fake.calls[1].query).toMatchObject({ grant_type: "ig_exchange_token" });
    expect(fake.subscribed.has(IG_ID)).toBe(true);
    expect(fake.calls[3].form).toEqual({ subscribed_fields: "messages" });

    const [c] = await rows();
    expect(c).toMatchObject({ tenant_id: tenant, location_id: NORTE, external_account_id: IG_ID, display_name: "salon.aurora", status: "ok", last_error: null });
    // vence a los 60 días y el token está cifrado (nunca en claro) pero se descifra con la clave
    expect(c.token_expires_at.getTime() - now.getTime()).toBe(60 * DAY);
    expect(c.token_issued_at.getTime()).toBe(now.getTime());
    expect(Buffer.from(c.token_enc).includes("long-")).toBe(false);
    expect(await connections.readToken(tenant, NORTE, "instagram")).toMatch(/^long-/);

    // y la consola lo ve, sin token
    const res = await v.get(`${I}/status`);
    const s = InstagramStatus.parse(res.json());
    expect(s.configured && s.sites.find((x) => x.locationId === NORTE)).toMatchObject({ connected: true, status: "ok", username: "salon.aurora", expiringSoon: false });
    expect(res.body).not.toMatch(/long-|short-|token/i);
  });

  it("reconectar el mismo sitio reemplaza la conexión y un sitio no se mezcla con otro", async () => {
    const v = await valeria();
    await connect(v, SITE);
    fake.account("code-2", { userId: "17841400000000002", username: "aurora.norte" });
    expect(await connect(v, NORTE, "code-2")).toEqual({ instagram: "ok", reason: null });
    expect((await rows()).map((r) => [r.location_id, r.external_account_id])).toEqual([
      [SITE, IG_ID],
      [NORTE, "17841400000000002"],
    ]);
    // la misma cuenta en otro sitio de la misma empresa tampoco se acepta
    fake.account("code-3");
    expect(await connect(v, NORTE, "code-3")).toEqual({ instagram: "error", reason: "account_in_use" });
  });

  it("una cuenta que no es profesional no se conecta", async () => {
    fake.account("good-code", { accountType: "PERSONAL" });
    expect(await connect(await valeria())).toEqual({ instagram: "error", reason: "not_professional" });
    expect(await rows()).toHaveLength(0);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
    // una cuenta de creador sí
    fake.account("good-code", { accountType: "MEDIA_CREATOR" });
    expect(await connect(await valeria())).toEqual({ instagram: "ok", reason: null });
  });

  it("una cuenta ya conectada a OTRO negocio da account_in_use, sin decir de quién, y no toca esa conexión", async () => {
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, display_name, status)
       VALUES ($1, $2, 'instagram', $3, 'ajena', 'ok')`,
      [other.tenantId, other.locationId, IG_ID],
    );
    const res = await (await valeria()).post(`${I}/connect`, { locationId: SITE });
    const cb = await (await valeria()).callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    expect(outcome(cb)).toEqual({ instagram: "error", reason: "account_in_use" });
    expect(String(cb.headers.location)).not.toContain(other.tenantId);
    expect((await rows()).map((r) => [r.tenant_id, r.display_name])).toEqual([[other.tenantId, "ajena"]]);
    expect(fake.stepCalls("subscribe")).toHaveLength(0);
  });

  it("si la suscripción de webhooks falla, la conexión queda guardada en error (con texto fijo) y se avisa", async () => {
    fake.fail("subscribe", 500);
    expect(await connect(await valeria())).toEqual({ instagram: "error", reason: "subscribe_failed" });
    const [c] = await rows();
    expect(c).toMatchObject({ status: "error", external_account_id: IG_ID });
    expect(c.last_error).toMatch(/suscribir/);
    expect(c.last_error).not.toMatch(/falla de prueba/); // nunca el texto de Meta
    // en error no resuelve el sitio: los mensajes no se contestan hasta reconectar
    expect((await q("SELECT * FROM resolve_channel_location('instagram', $1)", [IG_ID]))).toHaveLength(0);
  });

  it("fallos de Instagram al canjear: exchange_failed, sin guardar nada ni repetir lo recibido", async () => {
    for (const step of ["code", "long", "me"] as const) {
      fake = new FakeMeta();
      fake.account("good-code");
      fake.fail(step, 400);
      const outcomeOf = await connect(await valeria());
      expect(outcomeOf).toEqual({ instagram: "error", reason: "exchange_failed" });
    }
    expect(await rows()).toHaveLength(0);
    // código que Meta no reconoce
    expect(await connect(await valeria(), SITE, "codigo-raro")).toEqual({ instagram: "error", reason: "exchange_failed" });
  });

  it("el usuario canceló, Meta devolvió un error o faltan datos: vuelve con un motivo de la lista cerrada", async () => {
    const v = await valeria();
    const st = encodeURIComponent(stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url));
    expect(outcome(await v.callback(`error=access_denied&error_reason=user_denied&state=${st}`))).toEqual({ instagram: "error", reason: "denied" });
    expect(outcome(await v.callback(`error=server_error&state=${st}`))).toEqual({ instagram: "error", reason: "provider_error" });
    expect(outcome(await v.callback(`code=good-code`))).toEqual({ instagram: "error", reason: "invalid_state" }); // sin state
    expect(outcome(await v.callback(`state=${st}`))).toEqual({ instagram: "error", reason: "invalid_state" }); // sin código
    expect(outcome(await v.callback(``))).toEqual({ instagram: "error", reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${"x".repeat(2000)}`))).toEqual({ instagram: "error", reason: "invalid_state" });
    expect(fake.calls).toHaveLength(0);
  });

  it("el state no sirve alterado, repetido, vencido ni sin sesión", async () => {
    const v = await valeria();
    const url = (await v.post(`${I}/connect`, { locationId: SITE })).json().url;
    const st = stateOf(url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st.slice(0, -3) + "AAA")}`))).toMatchObject({ reason: "invalid_state" });
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ instagram: "ok", reason: null });
    // repetirlo no sirve
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "invalid_state" });
    // vencido: pasados 10 minutos
    const st2 = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    now = new Date(now.getTime() + 11 * 60_000);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st2)}`))).toMatchObject({ reason: "expired_state" });
    // sin sesión
    const st3 = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await server.app.inject({ method: "GET", url: `${I}/callback?code=good-code&state=${encodeURIComponent(st3)}` }))).toMatchObject({ reason: "no_session" });
  });

  it("un state de otro usuario no sirve, y quien no es administrador no conecta aunque tenga un state", async () => {
    const v = await valeria();
    const c = await camila();
    const st = stateOf((await v.post(`${I}/connect`, { locationId: SITE })).json().url);
    expect(outcome(await c.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toMatchObject({ reason: "forbidden" });
    expect(await rows()).toHaveLength(0);
    // y el state de Valeria sigue siendo suyo
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ instagram: "ok", reason: null });
  });

  it("sin la configuración del servidor, vuelve con not_configured", async () => {
    const v = await login("valeria", bare);
    expect(outcome(await v.callback("code=x&state=y"))).toEqual({ instagram: "error", reason: "not_configured" });
  });

  it("ningún token ni secreto llega a una respuesta", async () => {
    const v = await valeria();
    const res = await v.post(`${I}/connect`, { locationId: SITE });
    const cb = await v.callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
    const everything = JSON.stringify([res.body, cb.body, cb.headers, (await v.get(`${I}/status`)).body]);
    expect(everything).not.toMatch(/long-|short-|msecret|good-code/);
  });
});

describe("disconnect", () => {
  it("da de baja: quita la suscripción, la fila y el token; el sitio deja de resolver", async () => {
    const v = await valeria();
    await connect(v);
    const res = await v.post(`${I}/disconnect`, { locationId: SITE });
    expect(res.statusCode).toBe(204);
    expect(fake.stepCalls("unsubscribe")).toHaveLength(1);
    expect(fake.subscribed.has(IG_ID)).toBe(false);
    expect(await rows()).toHaveLength(0);
    expect(await q("SELECT * FROM resolve_channel_location('instagram', $1)", [IG_ID])).toHaveLength(0);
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
    // un sitio de otro negocio: como si no tuviera conexión (sin revelar nada), y su conexión sigue intacta
    await admin.query(
      `INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, status) VALUES ($1, $2, 'instagram', 'ajena-1', 'ok')`,
      [other.tenantId, other.locationId],
    );
    expect((await v.post(`${I}/disconnect`, { locationId: other.locationId })).json()).toMatchObject({ reason: "instagram_not_connected" });
    expect(await rows()).toHaveLength(2);
  });
});

describe("refresh", () => {
  it("renueva el token y el vencimiento; con menos de 24 h dice que es muy pronto", async () => {
    const v = await valeria();
    await connect(v);
    const before = (await rows())[0];
    const oldToken = await connections.readToken(tenant, SITE, "instagram");
    expect((await v.post(`${I}/refresh`, { locationId: SITE })).json()).toMatchObject({ reason: "instagram_refresh_too_early" });
    expect(fake.stepCalls("refresh")).toHaveLength(0);

    now = new Date(now.getTime() + 50 * DAY);
    expect((await v.post(`${I}/refresh`, { locationId: SITE })).statusCode).toBe(204);
    const after = (await rows())[0];
    expect(after.token_expires_at.getTime()).toBe(now.getTime() + 60 * DAY);
    expect(after.token_issued_at.getTime()).toBe(now.getTime());
    expect(Buffer.compare(after.token_enc, before.token_enc)).not.toBe(0);
    expect(after.status).toBe("ok");
    const newToken = await connections.readToken(tenant, SITE, "instagram");
    expect(newToken).toMatch(/^long-/);
    expect(newToken).not.toBe(oldToken);
    expect(fake.stepCalls("refresh")[0].query?.access_token).toBe(oldToken);
  });

  it("si Meta rechaza la renovación, la conexión queda en error y no se puede renovar hasta reconectar", async () => {
    const v = await valeria();
    await connect(v);
    now = new Date(now.getTime() + 55 * DAY);
    fake.fail("refresh", 400, { error: { message: "token inválido", code: 190 } });
    expect((await v.post(`${I}/refresh`, { locationId: SITE })).json()).toMatchObject({ reason: "instagram_refresh_failed" });
    const [c] = await rows();
    expect(c.status).toBe("error");
    expect(c.last_error).toMatch(/renovar/);
    expect(c.last_error).not.toMatch(/inválido/);
    expect((await v.post(`${I}/refresh`, { locationId: SITE })).json()).toMatchObject({ reason: "instagram_needs_reconnect" });
    expect(fake.stepCalls("refresh")).toHaveLength(1);
  });

  it("un fallo transitorio de Meta no daña la conexión", async () => {
    const v = await valeria();
    await connect(v);
    now = new Date(now.getTime() + 55 * DAY);
    fake.fail("refresh", 503);
    const res = await v.post(`${I}/refresh`, { locationId: SITE });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ reason: "instagram_unavailable" });
    expect((await rows())[0].status).toBe("ok");
  });

  it("es del administrador y exige conexión", async () => {
    const v = await valeria();
    expect((await v.post(`${I}/refresh`, { locationId: SITE })).json()).toMatchObject({ reason: "instagram_not_connected" });
    expect((await (await camila()).post(`${I}/refresh`, { locationId: SITE })).statusCode).toBe(403);
    expect((await v.post(`${I}/refresh`, { locationId: other.locationId })).json()).toMatchObject({ reason: "instagram_not_connected" });
  });
});

describe("estado de la conexión en la consola", () => {
  it("avisa 7 días antes de vencer y marca vencida la que ya pasó de fecha", async () => {
    const v = await valeria();
    await connect(v);
    const site = async () => {
      const s = InstagramStatus.parse((await v.get(`${I}/status`)).json());
      return s.configured ? s.sites.find((x) => x.locationId === SITE)! : null;
    };
    now = new Date(now.getTime() + 52 * DAY);
    expect(await site()).toMatchObject({ status: "ok", expiringSoon: false });
    now = new Date(now.getTime() + 2 * DAY); // faltan 6 días
    expect(await site()).toMatchObject({ status: "ok", expiringSoon: true });
    now = new Date(now.getTime() + 7 * DAY);
    expect(await site()).toMatchObject({ status: "expired", expiringSoon: false });
  });
});
