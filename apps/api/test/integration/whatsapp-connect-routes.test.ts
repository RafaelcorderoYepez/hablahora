import { randomBytes, randomUUID } from "node:crypto";
import {
  WhatsAppConnectResult,
  WhatsAppSetupInfo,
  WhatsAppStatus,
  WhatsAppTemplateSetting,
} from "@hablahora/contracts";
import { AgentRunner, BookingService, ChannelConnectionService, createBusinessRecords, MemoryEmailSender, WhatsAppConnectionService, WhatsAppGraphClient } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { createWhatsAppOwn, whatsappWebhookUrl } from "../../src/whatsapp-setup.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FakeLlm, FAKE_MODEL } from "../../../../test/support/fake-llm.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";
import { hmac, silent } from "../../../../test/support/whatsapp-own.js";

/**
 * Conexión de WhatsApp por sitio y plantillas desde la consola, por HTTP: permisos por rol, guardia de origen, aislamiento
 * entre negocios, validación, errores de Meta con motivos fijos, secretos que no salen (salvo /setup), rotación y baja del
 * webhook, ajustes de plantillas, comprobación con límite y avisos recientes sin datos personales.
 */

const KEY = randomBytes(32).toString("base64");
const W = "/api/merchant/integrations/whatsapp";
const SITE = AURORA.location;
const NORTE = AURORA_NORTE.location;
const tenant: string = AURORA.tenant;
const PHONE = "111111111111";
const WABA = "900000000000001";
const SECRET = "app-secret-aurora-0123456789";
const BODY = (token: string) => ({ phoneNumberId: PHONE, wabaId: WABA, accessToken: token, appSecret: SECRET });

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let graph: FakeWhatsAppGraph;
let now = new Date("2026-10-12T16:00:00Z");
let server: ReturnType<typeof buildServer>;
let bare: ReturnType<typeof buildServer>;
let own: ReturnType<typeof createWhatsAppOwn>;
let other: { tenantId: string; locationId: string };
let token: string;
/** todo lo que respondió la API en el test (para buscar secretos) */
let seen: { url: string; body: string }[] = [];
const servers: ReturnType<typeof buildServer>[] = [];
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
  graph = new FakeWhatsAppGraph();
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app, () => now), clock: () => now, model: FAKE_MODEL, llm: new FakeLlm().client });
  own = createWhatsAppOwn({ db: app, runner, connections: new ChannelConnectionService(app, KEY), config: { key: KEY, graphVersion: "v23.0" }, clock: () => now, log: silent, fetchImpl: (i, n) => graph.fetch(i, n) });
  const wa = { connections: own.service, reminders: own.reminders };
  const parts = { whatsappOwn: { connections: own.service, pipeline: own.pipeline, sender: own.sender, reminders: own.reminders } };
  server = buildServer({ ...parts, auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, whatsappConnect: wa, clock: () => now } });
  bare = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN } });
  servers.push(server, bare);
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio whatsapp",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `wa-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { tenantId: r.tenantId, locationId: r.locationId };
});

afterAll(async () => {
  for (const s of servers) await s.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

let run = 0;
beforeEach(async () => {
  now = new Date(Date.parse("2026-10-12T16:00:00Z") + ++run * 3_600_000); // el límite de comprobaciones es de todo el servidor
  seen = [];
  graph = new FakeWhatsAppGraph();
  token = graph.add(PHONE, { waba: WABA, name: "Salón Aurora" }).token;
  await admin.query("TRUNCATE channel_connections, whatsapp_template_settings, booking_reminders CASCADE");
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: tenant, slug: AURORA.slug });
});

/** Ningún secreto sale en ninguna respuesta (el token de verificación y la clave solo salen por /setup). */
afterEach(async () => {
  const [c] = await q("SELECT webhook_key FROM channel_connections WHERE provider = 'whatsapp' LIMIT 1");
  for (const r of seen) {
    expect(r.body, r.url).not.toContain(token);
    expect(r.body, r.url).not.toContain(SECRET);
    if (!r.url.endsWith("/setup") && c?.webhook_key) expect(r.body, r.url).not.toContain(c.webhook_key);
  }
});

async function login(who: keyof typeof AURORA_USERS) {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, o: { origin?: string | null } = {}) => {
    const res = await server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
    seen.push({ url, body: res.body });
    return res;
  };
  return {
    send,
    get: (url: string) => send("GET", url),
    post: (url: string, p: unknown = {}) => send("POST", url, p),
    put: (url: string, p: unknown) => send("PUT", url, p),
    del: (url: string) => send("DELETE", url),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff
type Who = Awaited<ReturnType<typeof valeria>>;

const connect = async (v: Who, locationId = SITE) => {
  const res = await v.put(`${W}/connection/${locationId}`, BODY(token));
  expect(res.statusCode).toBe(200);
  return res;
};
const setupOf = async (v: Who, locationId = SITE) => WhatsAppSetupInfo.parse((await v.get(`${W}/connection/${locationId}/setup`)).json());
const hook = (url: string) => new URL(url).pathname;
const verify = (path: string, tok: string) => server.app.inject({ url: `${path}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(tok)}&hub.challenge=77` });

describe("construcción de la URL del webhook", () => {
  it("usa el origen de la base y el camino con la clave, sin importar barras ni rutas de más", () => {
    expect(whatsappWebhookUrl("https://app.hablahora.cl", "/api/webhooks/whatsapp/abc")).toBe("https://app.hablahora.cl/api/webhooks/whatsapp/abc");
    expect(whatsappWebhookUrl("https://app.hablahora.cl/consola/?x=1", "/api/webhooks/whatsapp/abc")).toBe("https://app.hablahora.cl/api/webhooks/whatsapp/abc");
    expect(whatsappWebhookUrl("http://localhost:3000", "api/webhooks/whatsapp/abc")).toBe("http://localhost:3000/api/webhooks/whatsapp/abc");
  });
});

describe("permisos y guardia", () => {
  const ROUTES: [string, string, unknown?][] = [
    ["GET", `${W}/status`],
    ["GET", `${W}/connection/${SITE}/setup`],
    ["PUT", `${W}/connection/${SITE}`, {}],
    ["POST", `${W}/connection/${SITE}/rotate-webhook`],
    ["DELETE", `${W}/connection/${SITE}`],
    ["GET", `${W}/templates/${SITE}`],
    ["PUT", `${W}/templates/${SITE}`, {}],
    ["POST", `${W}/templates/${SITE}/check`],
    ["GET", `${W}/reminders`],
  ];

  it("sin sesión, todo es 401 (con origen de confianza en las escrituras)", async () => {
    for (const [method, url, payload] of ROUTES) {
      const res = await server.app.inject({ method: method as any, url, headers: { origin: ORIGIN }, ...(payload !== undefined ? { payload: payload as any } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("el equipo lee estado, plantillas y avisos; nunca los datos del webhook ni escribe", async () => {
    const v = await valeria();
    await connect(v);
    const c = await camila();
    for (const url of [`${W}/status`, `${W}/templates/${SITE}`, `${W}/reminders`]) expect((await c.get(url)).statusCode, url).toBe(200);
    expect((await c.get(`${W}/connection/${SITE}/setup`)).statusCode).toBe(403);
    expect((await c.put(`${W}/connection/${SITE}`, BODY(token))).statusCode).toBe(403);
    expect((await c.post(`${W}/connection/${SITE}/rotate-webhook`)).statusCode).toBe(403);
    expect((await c.del(`${W}/connection/${SITE}`)).statusCode).toBe(403);
    expect((await c.put(`${W}/templates/${SITE}`, { event: "booking_reminder", enabled: true })).statusCode).toBe(403);
    expect((await c.post(`${W}/templates/${SITE}/check`)).statusCode).toBe(403);
    // y nada de eso tocó la conexión
    expect((await q("SELECT 1 FROM channel_connections WHERE provider = 'whatsapp'")).length).toBe(1);
  });

  it("las escrituras exigen un origen de confianza", async () => {
    const v = await valeria();
    for (const o of ["https://evil.example", null]) {
      expect((await v.send("PUT", `${W}/connection/${SITE}`, BODY(token), { origin: o })).statusCode).toBe(403);
      expect((await v.send("POST", `${W}/connection/${SITE}/rotate-webhook`, {}, { origin: o })).statusCode).toBe(403);
      expect((await v.send("DELETE", `${W}/connection/${SITE}`, undefined, { origin: o })).statusCode).toBe(403);
      expect((await v.send("PUT", `${W}/templates/${SITE}`, { event: "booking_reminder" }, { origin: o })).statusCode).toBe(403);
      expect((await v.send("POST", `${W}/templates/${SITE}/check`, {}, { origin: o })).statusCode).toBe(403);
    }
    expect(graph.calls).toHaveLength(0);
  });

  it("un negocio suspendido solo lee", async () => {
    const v = await valeria();
    await connect(v);
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [tenant]);
    try {
      expect((await v.get(`${W}/status`)).statusCode).toBe(200);
      expect((await v.del(`${W}/connection/${SITE}`)).json()).toMatchObject({ reason: "business_suspended" });
    } finally {
      await admin.query("UPDATE tenants SET status = 'active' WHERE id = $1", [tenant]);
    }
  });
});

describe("estado", () => {
  it("sin INTEGRATIONS_KEY responde configured: false y conectar da 409", async () => {
    const b = browser(bare.app);
    await b.signIn(AURORA_USERS.valeria.email, DEV_PASSWORD);
    const res = await bare.app.inject({ url: `${W}/status`, headers: { cookie: b.cookie } });
    expect(res.json()).toEqual({ configured: false });
    const put = await bare.app.inject({ method: "PUT", url: `${W}/connection/${SITE}`, headers: { cookie: b.cookie, origin: ORIGIN }, payload: BODY(token) });
    expect(put.statusCode).toBe(409);
    expect(put.json()).toMatchObject({ reason: "whatsapp_not_configured" });
  });

  it("sin clave de cifrado en el servicio, el estado dice no configurado y conectar da 409 encryption_unavailable", async () => {
    const noKey = new WhatsAppConnectionService({ db: app, key: null, graph: new WhatsAppGraphClient({ fetchImpl: (i, n) => graph.fetch(i, n) }) });
    const s = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, whatsappConnect: { connections: noKey, reminders: own.reminders } } });
    servers.push(s);
    const b = browser(s.app);
    await b.signIn(AURORA_USERS.valeria.email, DEV_PASSWORD);
    expect((await s.app.inject({ url: `${W}/status`, headers: { cookie: b.cookie } })).json()).toEqual({ configured: false });
    const put = await s.app.inject({ method: "PUT", url: `${W}/connection/${SITE}`, headers: { cookie: b.cookie, origin: ORIGIN }, payload: BODY(token) });
    expect(put.statusCode).toBe(409);
    expect(put.json()).toMatchObject({ reason: "whatsapp_encryption_unavailable" });
  });

  it("lista cada sitio con sus tres plantillas y su conexión, sin secretos", async () => {
    const v = await valeria();
    let s = WhatsAppStatus.parse((await v.get(`${W}/status`)).json());
    expect(s.configured && s.sites.map((x) => [x.locationId, x.connection, x.templates.map((t) => t.event)])).toEqual([
      [SITE, null, ["booking_reminder", "booking_confirmed", "booking_cancelled"]],
      [NORTE, null, ["booking_reminder", "booking_confirmed", "booking_cancelled"]],
    ]);
    await connect(v);
    s = WhatsAppStatus.parse((await v.get(`${W}/status`)).json());
    expect(s.configured && s.sites.find((x) => x.locationId === SITE)?.connection).toEqual({
      mode: "own",
      status: "ok",
      displayNumber: "+56 9 1111 2222",
      verifiedName: "Salón Aurora",
      lastError: null,
    });
    // una conexión caída muestra su texto fijo
    await admin.query("UPDATE channel_connections SET status = 'expired', last_error = 'El acceso de WhatsApp venció: vuelve a conectar el número con un token nuevo'");
    s = WhatsAppStatus.parse((await v.get(`${W}/status`)).json());
    expect(s.configured && s.sites.find((x) => x.locationId === SITE)?.connection).toMatchObject({ status: "expired", lastError: expect.stringContaining("venció") });
  });
});

describe("conectar", () => {
  it("valida contra Meta, guarda cifrado y responde sin secretos; el webhook y el token salen solo por /setup", async () => {
    const v = await valeria();
    const res = await connect(v);
    expect(WhatsAppConnectResult.parse(res.json())).toEqual({ locationId: SITE, displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora" });
    expect(Object.keys(res.json()).sort()).toEqual(["displayNumber", "locationId", "verifiedName"]);
    expect(graph.stepCalls("phone")[0].auth).toBe(token);
    const [c] = await q("SELECT * FROM channel_connections WHERE provider = 'whatsapp'");
    expect(c).toMatchObject({ tenant_id: tenant, location_id: SITE, external_account_id: PHONE, mode: "own", status: "ok" });
    expect(Buffer.from(c.token_enc).includes(token)).toBe(false);
    expect(Buffer.from(c.secret_enc).includes(SECRET)).toBe(false);
  });

  it("/setup (solo administradores, sin caché) trae la URL con la clave y el token de verificación, y el webhook responde con ellos", async () => {
    const v = await valeria();
    await connect(v);
    const res = await v.get(`${W}/connection/${SITE}/setup`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const info = WhatsAppSetupInfo.parse(res.json());
    const [c] = await q("SELECT webhook_key FROM channel_connections");
    expect(info.webhookUrl).toBe(`${ORIGIN}/api/webhooks/whatsapp/${c.webhook_key}`);
    expect(info).toMatchObject({ locationId: SITE, displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora" });
    expect(info.verifyToken.length).toBeGreaterThan(20);
    const ok = await verify(hook(info.webhookUrl), info.verifyToken);
    expect([ok.statusCode, ok.body]).toEqual([200, "77"]);
    expect((await verify(hook(info.webhookUrl), "otro")).statusCode).toBe(403);
    // sin conexión no hay datos
    expect((await v.get(`${W}/connection/${NORTE}/setup`)).json()).toMatchObject({ reason: "whatsapp_not_connected" });
  });

  it("reconectar conserva la URL y el token de verificación", async () => {
    const v = await valeria();
    await connect(v);
    const a = await setupOf(v);
    await connect(v);
    expect(await setupOf(v)).toEqual(a);
  });

  it("cada motivo de Meta tiene su código y su texto fijo", async () => {
    const v = await valeria();
    const put = (b: object = BODY(token)) => v.put(`${W}/connection/${SITE}`, b);
    graph.fail("phone", 401, { error: { code: 190, message: "SECRETO-DE-META" } });
    let r = await put();
    expect([r.statusCode, r.json().reason]).toEqual([422, "whatsapp_invalid_token"]);
    expect(r.body).not.toContain("SECRETO-DE-META");
    graph.failures.clear();
    r = await put({ ...BODY(token), phoneNumberId: "333333333333" });
    expect([r.statusCode, r.json().reason]).toEqual([422, "whatsapp_number_not_found"]);
    r = await put({ ...BODY(token), wabaId: "900000000000009" });
    expect([r.statusCode, r.json().reason]).toEqual([422, "whatsapp_waba_mismatch"]);
    graph.fail("phone", 500);
    r = await put();
    expect([r.statusCode, r.json().reason]).toEqual([502, "whatsapp_unavailable"]);
    graph.failures.clear();
    expect((await q("SELECT 1 FROM channel_connections")).length).toBe(0);
  });

  it("un número ya conectado en otro negocio da account_in_use sin decir de quién", async () => {
    await own.service.connect(other.tenantId, other.locationId, { phoneNumberId: PHONE, wabaId: WABA, accessToken: token, appSecret: SECRET });
    const r = await (await valeria()).put(`${W}/connection/${SITE}`, BODY(token));
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "whatsapp_account_in_use" });
    expect(r.body).not.toContain(other.tenantId);
    expect(r.body).not.toContain(other.locationId);
    // y la conexión ajena sigue ahí
    expect((await q("SELECT tenant_id FROM channel_connections")).map((x) => x.tenant_id)).toEqual([other.tenantId]);
  });

  it("valida el cuerpo: ids con letras, textos enormes, campos que faltan o de más", async () => {
    const v = await valeria();
    const bad: object[] = [
      {},
      { ...BODY(token), phoneNumberId: "12ab" },
      { ...BODY(token), phoneNumberId: "1".repeat(31) },
      { ...BODY(token), wabaId: "" },
      { ...BODY(token), accessToken: "corto" },
      { ...BODY(token), accessToken: "a".repeat(1001) },
      { ...BODY(token), accessToken: "con espacios en el token 1234" },
      { ...BODY(token), appSecret: "x".repeat(201) },
      { ...BODY(token), appSecret: "x".repeat(15) },
      { ...BODY(token), appSecret: 123 },
      { ...BODY(token), extra: 1 },
    ];
    for (const b of bad) expect((await v.put(`${W}/connection/${SITE}`, b)).statusCode, JSON.stringify(b).slice(0, 80)).toBe(400);
    expect((await v.put(`${W}/connection/no-es-uuid`, BODY(token))).statusCode).toBe(404);
    expect(graph.calls).toHaveLength(0);
  });

  it("aislamiento: un sitio ajeno o inexistente no existe para nadie (conectar, ver datos, rotar, desconectar, plantillas)", async () => {
    await own.service.connect(other.tenantId, other.locationId, { phoneNumberId: "222222222222", wabaId: "900000000000002", accessToken: graph.add("222222222222", { waba: "900000000000002" }).token, appSecret: SECRET });
    const before = await q("SELECT id, webhook_key FROM channel_connections");
    const v = await valeria();
    for (const loc of [other.locationId, randomUUID()]) {
      expect((await v.put(`${W}/connection/${loc}`, BODY(token))).json()).toMatchObject({ reason: "location_not_found" });
      expect((await v.get(`${W}/connection/${loc}/setup`)).statusCode).toBe(404);
      expect((await v.post(`${W}/connection/${loc}/rotate-webhook`)).statusCode).toBe(404);
      expect((await v.del(`${W}/connection/${loc}`)).statusCode).toBe(404);
      expect((await v.get(`${W}/templates/${loc}`)).statusCode).toBe(404);
      expect((await v.post(`${W}/templates/${loc}/check`)).statusCode).toBe(404);
      expect((await v.get(`${W}/reminders?locationId=${loc}`)).statusCode).toBe(404);
    }
    expect((await v.put(`${W}/templates/${other.locationId}`, { event: "booking_reminder", templateName: "x" })).statusCode).toBe(404);
    expect(await q("SELECT id, webhook_key FROM channel_connections")).toEqual(before);
    expect(await q("SELECT 1 FROM whatsapp_template_settings")).toHaveLength(0);
    const s = WhatsAppStatus.parse((await v.get(`${W}/status`)).json());
    expect(s.configured && s.sites.map((x) => x.locationId)).toEqual([SITE, NORTE]);
  });
});

describe("rotar y desconectar", () => {
  it("rotar da URL y token nuevos: la anterior deja de funcionar y la nueva sí", async () => {
    const v = await valeria();
    await connect(v);
    const a = await setupOf(v);
    const res = await v.post(`${W}/connection/${SITE}/rotate-webhook`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    const b = await setupOf(v);
    expect(b.webhookUrl).not.toBe(a.webhookUrl);
    expect(b.verifyToken).not.toBe(a.verifyToken);
    expect((await verify(hook(a.webhookUrl), a.verifyToken)).statusCode).toBe(403);
    expect((await server.app.inject({ method: "POST", url: hook(a.webhookUrl), payload: "{}", headers: { "content-type": "application/json", "x-hub-signature-256": hmac("{}", SECRET) } })).statusCode).toBe(401);
    expect((await verify(hook(b.webhookUrl), b.verifyToken)).statusCode).toBe(200);
    expect((await server.app.inject({ method: "POST", url: hook(b.webhookUrl), payload: "{}", headers: { "content-type": "application/json", "x-hub-signature-256": hmac("{}", SECRET) } })).statusCode).toBe(200);
    // sin conexión no hay nada que rotar
    expect((await v.post(`${W}/connection/${NORTE}/rotate-webhook`)).json()).toMatchObject({ reason: "whatsapp_not_connected" });
  });

  it("desconectar borra la conexión, mata el webhook y apaga las plantillas", async () => {
    const v = await valeria();
    await connect(v);
    const a = await setupOf(v);
    for (const event of ["booking_reminder", "booking_confirmed"]) {
      expect((await v.put(`${W}/templates/${SITE}`, { event, templateName: `plantilla_${event}`, enabled: true })).statusCode).toBe(200);
    }
    expect((await v.del(`${W}/connection/${SITE}`)).statusCode).toBe(204);
    expect(await q("SELECT 1 FROM channel_connections")).toHaveLength(0);
    expect((await q("SELECT event, enabled FROM whatsapp_template_settings ORDER BY event")).map((r) => r.enabled)).toEqual([false, false]);
    expect((await verify(hook(a.webhookUrl), a.verifyToken)).statusCode).toBe(403);
    const s = WhatsAppStatus.parse((await v.get(`${W}/status`)).json());
    expect(s.configured && s.sites[0].connection).toBeNull();
    expect((await v.del(`${W}/connection/${SITE}`)).json()).toMatchObject({ reason: "whatsapp_not_connected" });
  });
});

describe("plantillas", () => {
  it("guarda un evento a la vez y devuelve los tres; lo que no se envía se conserva", async () => {
    const v = await valeria();
    await connect(v);
    let res = await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", templateName: "recordatorio_cita", language: "es_CL", enabled: true, hoursBefore: 12 });
    expect(res.statusCode).toBe(200);
    let list = WhatsAppTemplateSetting.array().parse(res.json());
    expect(list.map((t) => t.event)).toEqual(["booking_reminder", "booking_confirmed", "booking_cancelled"]);
    expect(list[0]).toMatchObject({ configured: true, templateName: "recordatorio_cita", language: "es_CL", enabled: true, hoursBefore: 12, status: "unchecked", statusCheckedAt: null });
    expect(list[1]).toMatchObject({ configured: false, enabled: false });
    res = await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", enabled: false });
    list = WhatsAppTemplateSetting.array().parse(res.json());
    expect(list[0]).toMatchObject({ templateName: "recordatorio_cita", language: "es_CL", enabled: false, hoursBefore: 12 });
    expect(WhatsAppTemplateSetting.array().parse((await (await camila()).get(`${W}/templates/${SITE}`)).json())).toEqual(list);
  });

  it("valida nombre, idioma, horas y campos de más", async () => {
    const v = await valeria();
    await connect(v);
    const bad: object[] = [
      {},
      { event: "otro" },
      { event: "booking_reminder", templateName: "Con Mayúsculas" },
      { event: "booking_reminder", templateName: "con-guion" },
      { event: "booking_reminder", templateName: "" },
      { event: "booking_reminder", templateName: "a".repeat(256) },
      { event: "booking_reminder", language: "español" },
      { event: "booking_reminder", language: "es_cl" },
      { event: "booking_reminder", hoursBefore: 0 },
      { event: "booking_reminder", hoursBefore: 169 },
      { event: "booking_reminder", hoursBefore: 1.5 },
      { event: "booking_reminder", enabled: "si" },
      { event: "booking_reminder", extra: 1 },
    ];
    for (const b of bad) expect((await v.put(`${W}/templates/${SITE}`, b)).statusCode, JSON.stringify(b)).toBe(400);
    // activar sin nombre (el motor lo rechaza)
    expect((await v.put(`${W}/templates/${SITE}`, { event: "booking_confirmed", enabled: true })).statusCode).toBe(400);
    expect(await q("SELECT 1 FROM whatsapp_template_settings")).toHaveLength(0);
  });

  it("activar un evento exige una conexión propia del sitio", async () => {
    const v = await valeria();
    const res = await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", templateName: "recordatorio", enabled: true });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "whatsapp_not_connected" });
    // dejarlo apagado sí se puede guardar
    expect((await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", templateName: "recordatorio" })).statusCode).toBe(200);
  });

  it("conectar se limita a 5 intentos por minuto y por negocio (429 con motivo fijo), y la ventana se renueva", async () => {
    const v = await valeria();
    const bad = BODY("EAAG-token-equivocado-0000000");
    for (let i = 0; i < 5; i++) expect((await v.put(`${W}/connection/${SITE}`, bad)).statusCode).toBe(422);
    const callsBefore = graph.stepCalls("phone").length;
    const res = await v.put(`${W}/connection/${SITE}`, BODY(token));
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: "too_many_requests", reason: "whatsapp_connect_rate_limited" });
    expect(res.headers["retry-after"]).toBe("60");
    expect(graph.stepCalls("phone")).toHaveLength(callsBefore); // ni siquiera se consultó a Meta
    expect(await q("SELECT 1 FROM channel_connections")).toHaveLength(0);
    now = new Date(now.getTime() + 61_000);
    expect((await v.put(`${W}/connection/${SITE}`, BODY(token))).statusCode).toBe(200);
  });

  it("verificar pregunta a Meta, devuelve los estados y se limita a una vez cada 30 s por sitio", async () => {
    const v = await valeria();
    await connect(v);
    graph.addTemplate(WABA, "recordatorio", "es", "APPROVED");
    graph.addTemplate(WABA, "confirmacion", "es", "PENDING");
    await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", templateName: "recordatorio", enabled: true });
    await v.put(`${W}/templates/${SITE}`, { event: "booking_confirmed", templateName: "confirmacion", enabled: true });
    await v.put(`${W}/templates/${SITE}`, { event: "booking_cancelled", templateName: "no_existe" });
    let res = await v.post(`${W}/templates/${SITE}/check`);
    expect(res.statusCode).toBe(200);
    expect(WhatsAppTemplateSetting.array().parse(res.json()).map((t) => t.status)).toEqual(["approved", "pending", "not_found"]);
    expect(res.json()[0].statusCheckedAt).toBe(now.toISOString());
    const callsAfterFirst = graph.stepCalls("templates").length;
    res = await v.post(`${W}/templates/${SITE}/check`);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ reason: "whatsapp_check_rate_limited" });
    expect(res.headers["retry-after"]).toBe("30");
    expect(graph.stepCalls("templates")).toHaveLength(callsAfterFirst);
    now = new Date(now.getTime() + 31_000);
    graph.addTemplate(WABA, "confirmacion", "es", "APPROVED");
    res = await v.post(`${W}/templates/${SITE}/check`);
    expect(res.statusCode).toBe(200);
    expect(res.json()[1].status).toBe("approved");
  });

  it("verificar sin conexión propia es 409 y un token rechazado deja el evento en error sin texto de Meta", async () => {
    const v = await valeria();
    expect((await v.post(`${W}/templates/${SITE}/check`)).json()).toMatchObject({ reason: "whatsapp_not_connected" });
    await connect(v);
    await v.put(`${W}/templates/${SITE}`, { event: "booking_reminder", templateName: "recordatorio", enabled: true });
    graph.fail("templates", 401, { error: { code: 190, message: "SECRETO-DE-META" } });
    const res = await v.post(`${W}/templates/${SITE}/check`);
    expect(res.statusCode).toBe(200);
    expect(res.json()[0].status).toBe("error");
    expect(res.body).not.toContain("SECRETO-DE-META");
  });
});

describe("avisos recientes", () => {
  it("lista evento, estado, hora local de la cita y un motivo fijo, sin teléfonos, nombres ni ids de Meta", async () => {
    const [{ id: svc }] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [tenant]);
    const [{ id: cu }] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, '+56911112222', 'Clienta Secreta') RETURNING id", [tenant]);
    const [{ id: bk }] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
       VALUES ($1, $2, $3, $4, '2026-10-15T13:30:00Z', '2026-10-15T14:30:00Z', 1, 'confirmed', 'staff') RETURNING id`,
      [tenant, SITE, svc, cu],
    );
    await q(
      "INSERT INTO booking_reminders (tenant_id, booking_id, location_id, event, state, skip_reason, wamid) VALUES ($1, $2, $3, 'booking_confirmed', 'skipped', 'no_consent', 'wamid.SECRETO')",
      [tenant, bk, SITE],
    );
    const v = await valeria();
    const c = await camila();
    for (const who of [v, c]) {
      const res = await who.get(`${W}/reminders?locationId=${SITE}&limit=5`);
      expect(res.statusCode).toBe(200);
      const [r] = res.json();
      expect(r).toMatchObject({ locationId: SITE, event: "booking_confirmed", state: "skipped", bookingStart: "2026-10-15T10:30", reason: "no_consent" });
      expect(Object.keys(r).sort()).toEqual(["bookingStart", "createdAt", "event", "id", "locationId", "reason", "state"]);
      expect(res.body).not.toMatch(/56911112222|Clienta|wamid|SECRETO/);
    }
    expect((await v.get(`${W}/reminders?locationId=${NORTE}`)).json()).toEqual([]);
    expect((await v.get(`${W}/reminders?limit=0`)).statusCode).toBe(400);
    expect((await v.get(`${W}/reminders?limit=101`)).statusCode).toBe(400);
    expect((await v.get(`${W}/reminders?locationId=no`)).statusCode).toBe(400);
  });
});
