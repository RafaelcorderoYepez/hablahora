import { randomBytes, randomUUID } from "node:crypto";
import { GoogleCalendars, GoogleStatus } from "@hablahora/contracts";
import { createBusinessRecords, MemoryEmailSender } from "@hablahora/core";
import { AURORA, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { createGoogle, type GoogleRuntime } from "../../src/google-setup.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FakeGoogle } from "../../../../test/support/fake-google.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * Integración con Google Calendar por HTTP: OAuth con `state` firmado, permisos por rol, guardia de origen,
 * aislamiento entre negocios, validación del calendario, desconexión que limpia las cuatro tablas y límite de
 * la sincronización manual. Google es un falso en memoria (test/support/fake-google.ts).
 */

const KEY = randomBytes(32).toString("base64");
const CALLBACK = `${ORIGIN}/api/merchant/integrations/google/callback`;
const G = "/api/merchant/integrations/google";
const TABLES = ["calendar_connections", "calendar_links", "external_busy", "booking_calendar_events"];

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let fake: FakeGoogle;
let now = new Date("2026-06-01T15:00:00Z");
let google: GoogleRuntime;
let server: ReturnType<typeof buildServer>;
let bare: ReturnType<typeof buildServer>; // sin Google configurado
let other: { tenantId: string; locationId: string; resourceId: string };
let staffResource: string; // un profesional de Aurora
let staffResource2: string;

const tenant: string = AURORA.tenant;
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const count = async (table: string, tenantId = tenant) => Number((await q(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantId]))[0].n);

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
  fake = new FakeGoogle();
  google = createGoogle({
    db: app,
    consoleURL: ORIGIN,
    clock: () => now,
    // el cliente siempre usa el falso vigente (cada test crea uno nuevo)
    fetchImpl: (input, init) => fake.fetch(input, init),
    config: {
      enabled: true,
      clientId: "cid",
      clientSecret: "csecret",
      key: KEY,
      redirectUri: CALLBACK,
      apiBase: "https://fake.google/calendar/v3",
      tokenUrl: "https://fake.google/token",
      revokeUrl: "https://fake.google/revoke",
      authUrl: "https://fake.google/auth",
    },
  });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, google: google.routes, clock: () => now } });
  bare = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN } });
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'restaurante'");
  const r = await createBusinessRecords(admin, {
    name: "Otro negocio google",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `google-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { tenantId: r.tenantId, locationId: r.locationId, resourceId: (await q("SELECT id FROM resources WHERE tenant_id = $1 LIMIT 1", [r.tenantId]))[0].id };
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
  // cada test, diez minutos después: el límite de la sincronización manual vive en el servidor y no se reinicia
  now = new Date(Date.parse("2026-06-01T15:00:00Z") + ++run * 600_000);
  fake = new FakeGoogle();
  fake.calendar("dueno@aurora.test", "Principal"); // el primero es el principal
  fake.calendar("ana@aurora.test", "Agenda de Ana");
  await admin.query(`TRUNCATE ${TABLES.join(", ")} CASCADE`);
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: tenant, slug: AURORA.slug });
  const staff = await q("SELECT id FROM resources WHERE tenant_id = $1 AND kind = 'staff' ORDER BY sort_order, id", [tenant]);
  staffResource = staff[0].id;
  staffResource2 = staff[1].id;
});

async function login(who: keyof typeof AURORA_USERS, srv = server) {
  const b = browser(srv.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown, o: { origin?: string | null; headers?: Record<string, string> } = {}) =>
    srv.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }), ...(o.headers ?? {}) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    send,
    cookie: b.cookie,
    get: (url: string) => send("GET", url),
    post: (url: string, payload: unknown = {}) => send("POST", url, payload),
    put: (url: string, payload: unknown) => send("PUT", url, payload),
    patch: (url: string, payload: unknown) => send("PATCH", url, payload),
    del: (url: string) => send("DELETE", url),
    /** el callback lo abre el navegador con la cookie y sin origen (navegación desde Google) */
    callback: (qs: string, cookie = b.cookie) => srv.app.inject({ method: "GET", url: `${G}/callback?${qs}`, headers: cookie ? { cookie } : {} }),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const back = (res: { statusCode: number; headers: Record<string, any> }) => {
  expect(res.statusCode).toBe(302);
  return new URL(String(res.headers.location));
};
const outcome = (res: { statusCode: number; headers: Record<string, any> }) => {
  const u = back(res);
  expect(u.origin + u.pathname).toBe(`${ORIGIN}/integraciones`);
  return { google: u.searchParams.get("google"), reason: u.searchParams.get("reason") };
};

/** Conecta la cuenta de punta a punta: connect -> consentimiento -> callback. */
async function connect(v: Awaited<ReturnType<typeof valeria>>) {
  const res = await v.post(`${G}/connect`);
  expect(res.statusCode).toBe(200);
  const cb = await v.callback(`code=good-code&state=${encodeURIComponent(stateOf(res.json().url))}`);
  expect(outcome(cb)).toEqual({ google: "ok", reason: null });
}

// ---------------------------------------------------------------------

describe("connect", () => {
  it("devuelve la URL del consentimiento con los alcances mínimos, offline y un state firmado", async () => {
    const v = await valeria();
    for (const res of [await v.post(`${G}/connect`), await v.get(`${G}/connect`)]) {
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const u = new URL(res.json().url);
      expect(u.origin + u.pathname).toBe("https://fake.google/auth");
      expect(u.searchParams.get("client_id")).toBe("cid");
      expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
      expect(u.searchParams.get("response_type")).toBe("code");
      expect(u.searchParams.get("scope")).toBe(
        "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      );
      expect(u.searchParams.get("access_type")).toBe("offline");
      expect(u.searchParams.get("prompt")).toBe("consent");
      expect(u.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
      expect(res.body).not.toContain("csecret");
    }
  });

  it("pide sesión, rol de administrador y un origen de confianza", async () => {
    const v = await valeria();
    const c = await camila();
    expect((await server.app.inject({ method: "POST", url: `${G}/connect`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await server.app.inject({ method: "GET", url: `${G}/connect` })).statusCode).toBe(401);
    expect((await c.post(`${G}/connect`)).statusCode).toBe(403);
    expect((await c.get(`${G}/connect`)).statusCode).toBe(403);
    expect((await v.send("POST", `${G}/connect`, {}, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("POST", `${G}/connect`, {}, { origin: null })).statusCode).toBe(403);
    expect((await v.send("GET", `${G}/connect`, undefined, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("GET", `${G}/connect`, undefined, { origin: null, headers: { "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
    expect((await v.send("GET", `${G}/connect`, undefined, { origin: null })).statusCode).toBe(200);
  });

  it("sin la configuración del servidor responde 409 google_not_configured", async () => {
    const v = await login("valeria", bare);
    const res = await v.post(`${G}/connect`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "google_not_configured" });
  });
});

describe("callback", () => {
  it("canjea el código, guarda el token cifrado con el correo de la cuenta y vuelve a la consola", async () => {
    const v = await valeria();
    await connect(v);
    expect(fake.refreshTokensSeen).toEqual(["refresh-from-code"]); // el calendar list ya usó el token nuevo
    const [row] = await q("SELECT account_email, status, refresh_token_enc FROM calendar_connections WHERE tenant_id = $1", [tenant]);
    expect(row).toMatchObject({ account_email: "dueno@aurora.test", status: "ok" });
    // nunca en claro: ni en la columna ni en la fila entera ni en ninguna tabla
    expect(Buffer.isBuffer(row.refresh_token_enc)).toBe(true);
    expect(row.refresh_token_enc.includes(Buffer.from("refresh-from-code"))).toBe(false);
    for (const t of TABLES) {
      const dump = (await q(`SELECT coalesce(string_agg(x::text, ' '), '') AS s FROM ${t} x`))[0].s as string;
      expect(dump).not.toContain("refresh-from-code");
      expect(dump).not.toContain(Buffer.from("refresh-from-code").toString("hex"));
    }
  });

  it("el state sirve una sola vez (repetirlo no vuelve a guardar nada)", async () => {
    const v = await valeria();
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "ok", reason: null });
    await admin.query("DELETE FROM calendar_connections");
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "invalid_state" });
    expect(await count("calendar_connections")).toBe(0);
  });

  it("un state alterado, vencido, mal formado o ausente vuelve con error y no guarda nada", async () => {
    const v = await valeria();
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    const [payload, sig] = st.split(".");
    const flip = (x: string) => x.slice(0, -2) + (x.endsWith("AA") ? "BB" : "AA");
    for (const bad of [`${payload}.${flip(sig)}`, `${flip(payload)}.${sig}`, "basura", "a.b.c", "x".repeat(1500)]) {
      expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(bad)}`))).toEqual({ google: "error", reason: "invalid_state" });
    }
    expect(outcome(await v.callback("code=good-code"))).toEqual({ google: "error", reason: "invalid_state" });
    expect(outcome(await v.callback(`state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "invalid_state" }); // sin code
    // vencido
    now = new Date(now.getTime() + 11 * 60_000);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "expired_state" });
    expect(await count("calendar_connections")).toBe(0);
    expect(fake.tokenCalls).toBe(0); // ni siquiera se habló con Google
  });

  it("un state firmado para otro usuario o para otro negocio no sirve (nadie conecta con el state o el código de otro)", async () => {
    const v = await valeria();
    const [{ id: valeriaId }] = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.valeria.email])).rows.map((r) => r);
    const otherUser = google.routes.oauth.issue(tenant, "otro-usuario");
    const otherTenant = google.routes.oauth.issue(other.tenantId, valeriaId);
    for (const st of [otherUser, otherTenant]) {
      expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "invalid_state" });
    }
    expect(await count("calendar_connections")).toBe(0);
    expect(await count("calendar_connections", other.tenantId)).toBe(0);
    // el state legítimo de la misma sesión sí vale (los intentos anteriores no lo gastaron)
    const ok = google.routes.oauth.issue(tenant, valeriaId);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(ok)}`)).google).toBe("ok");
  });

  it("sin sesión o sin ser administrador redirige con error, nunca responde 401", async () => {
    const v = await valeria();
    const c = await camila();
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`, ""))).toEqual({ google: "error", reason: "no_session" });
    expect(outcome(await c.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "forbidden" });
    expect(await count("calendar_connections")).toBe(0);
  });

  it("si Google no entrega el token permanente, explica que hay que volver a consentir", async () => {
    const v = await valeria();
    fake.omitRefreshToken = true;
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "no_refresh_token" });
    expect(await count("calendar_connections")).toBe(0);
  });

  it("si el usuario quitó un permiso, no se guarda la conexión", async () => {
    const v = await valeria();
    fake.grantedScope = "https://www.googleapis.com/auth/calendar.events";
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    expect(outcome(await v.callback(`code=good-code&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "missing_scopes" });
    expect(await count("calendar_connections")).toBe(0);
  });

  it("un código que Google rechaza vuelve con error", async () => {
    const v = await valeria();
    const st = stateOf((await v.post(`${G}/connect`)).json().url);
    expect(outcome(await v.callback(`code=otro-codigo&state=${encodeURIComponent(st)}`))).toEqual({ google: "error", reason: "exchange_failed" });
    expect(await count("calendar_connections")).toBe(0);
  });

  it("si el usuario niega el permiso vuelve con reason=denied; otros errores de Google, provider_error, sin repetir lo recibido", async () => {
    const v = await valeria();
    expect(outcome(await v.callback("error=access_denied"))).toEqual({ google: "error", reason: "denied" });
    const res = await v.callback("error=%3Cscript%3Ealert(1)%3C%2Fscript%3E&code=x&state=y");
    expect(outcome(res)).toEqual({ google: "error", reason: "provider_error" });
    expect(String(res.headers.location)).not.toMatch(/script|alert/);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("sin la configuración del servidor vuelve con not_configured", async () => {
    const v = await login("valeria", bare);
    expect(outcome(await v.callback("code=x&state=y"))).toEqual({ google: "error", reason: "not_configured" });
  });

  it("reconectar con la misma cuenta rehabilita los vínculos que estaban en error; con otra cuenta los borra", async () => {
    const v = await valeria();
    await connect(v);
    expect((await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" })).statusCode).toBe(200);
    await server.background.idle();
    await admin.query("UPDATE calendar_connections SET status = 'revoked'");
    await admin.query("UPDATE calendar_links SET status = 'error', last_error = 'revocado'");
    await connect(v);
    expect((await q("SELECT status, last_error FROM calendar_links"))[0]).toEqual({ status: "ok", last_error: null });
    // otra cuenta: los calendarios de la anterior ya no existen para ella
    fake.calendar("otra@cuenta.test"); // no es el primero: el principal sigue siendo dueno@...
    const f2 = new FakeGoogle();
    f2.calendar("otra@cuenta.test", "Otra");
    fake = f2;
    await connect(v);
    expect((await q("SELECT account_email FROM calendar_connections"))[0].account_email).toBe("otra@cuenta.test");
    expect(await count("calendar_links")).toBe(0);
  });
});

describe("status", () => {
  it("sin Google configurado: { configured: false } (lo lee todo el equipo)", async () => {
    for (const who of ["valeria", "camila"] as const) {
      const res = await (await login(who, bare)).get(`${G}/status`);
      expect(res.statusCode).toBe(200);
      expect(GoogleStatus.parse(res.json())).toEqual({ configured: false });
    }
  });

  it("anónimo 401; sin conexión, connected=false; el staff lo puede leer", async () => {
    expect((await server.app.inject({ method: "GET", url: `${G}/status` })).statusCode).toBe(401);
    const res = await (await camila()).get(`${G}/status`);
    expect(res.statusCode).toBe(200);
    expect(GoogleStatus.parse(res.json())).toEqual({ configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] });
  });

  it("con cuenta y vínculos: el correo, el estado y cada vínculo; nunca tokens ni títulos de eventos", async () => {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { summary: "Cita médica privada", start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    expect((await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" })).statusCode).toBe(200);
    await server.background.idle();
    const res = await (await camila()).get(`${G}/status`);
    const s = GoogleStatus.parse(res.json());
    expect(s).toMatchObject({ configured: true, connected: true, accountEmail: "dueno@aurora.test", status: "ok", lastError: null });
    if (!s.configured) throw new Error();
    expect(s.links).toHaveLength(1);
    expect(s.links[0]).toMatchObject({ resourceId: staffResource, calendarId: "ana@aurora.test", calendarName: "Agenda de Ana", mirror: true, import: true, status: "ok" });
    expect(s.links[0].lastSyncedAt).not.toBeNull();
    for (const secret of ["refresh-from-code", "csecret", KEY, "Cita médica", "at-1"]) expect(res.body).not.toContain(secret);
  });

  it("no muestra los vínculos de otro negocio", async () => {
    await q("INSERT INTO calendar_connections (tenant_id, refresh_token_enc, status) VALUES ($1, '\\x00', 'ok')", [other.tenantId]);
    await q("INSERT INTO calendar_links (tenant_id, resource_id, calendar_id) VALUES ($1, $2, 'ajeno@x.test')", [other.tenantId, other.resourceId]);
    const s = GoogleStatus.parse((await (await valeria()).get(`${G}/status`)).json());
    expect(s).toMatchObject({ configured: true, connected: false, links: [] });
  });
});

describe("calendars", () => {
  it("solo el administrador; pide una cuenta conectada; lista los calendarios", async () => {
    const v = await valeria();
    expect((await server.app.inject({ method: "GET", url: `${G}/calendars` })).statusCode).toBe(401);
    expect((await (await camila()).get(`${G}/calendars`)).statusCode).toBe(403);
    const none = await v.get(`${G}/calendars`);
    expect(none.statusCode).toBe(409);
    expect(none.json().reason).toBe("google_not_connected");
    await connect(v);
    const res = await v.get(`${G}/calendars`);
    expect(res.statusCode).toBe(200);
    const body = GoogleCalendars.parse(res.json());
    expect(body.calendars.map((c) => c.id)).toEqual(["dueno@aurora.test", "ana@aurora.test"]);
    expect(body.calendars[0]).toMatchObject({ name: "Principal", primary: true });
  });

  it("si Google revocó el acceso: 409 google_auth_revoked y la conexión queda en revoked", async () => {
    const v = await valeria();
    await connect(v);
    fake.revoked = true;
    fake.expireAccessTokens();
    const res = await v.get(`${G}/calendars`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "google_auth_revoked" });
    const s = GoogleStatus.parse((await v.get(`${G}/status`)).json());
    expect(s).toMatchObject({ connected: true, status: "revoked" });
    // y la siguiente ya no llama a Google
    const tokenCalls = fake.tokenCalls;
    expect((await v.get(`${G}/calendars`)).json().reason).toBe("google_auth_revoked");
    expect(fake.tokenCalls).toBe(tokenCalls);
  });

  it("una falla pasajera de Google es 503 google_unavailable", async () => {
    const v = await valeria();
    await connect(v);
    fake.failNext((c) => c.path.startsWith("/users/me/calendarList"), 503, { times: 1 });
    const res = await v.get(`${G}/calendars`);
    expect(res.statusCode).toBe(503);
    expect(res.json().reason).toBe("google_unavailable");
  });
});

describe("links", () => {
  it("vincula un recurso: valida el calendario contra la cuenta, importa los bloqueos y espeja enseguida", async () => {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { summary: "Reunión", start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    const res = await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ resourceId: staffResource, calendarId: "ana@aurora.test", calendarName: "Agenda de Ana", mirror: true, import: true, status: "ok" });
    await server.background.idle();
    const busy = await q("SELECT resource_id, lower(period) AS s FROM external_busy WHERE tenant_id = $1", [tenant]);
    expect(busy).toHaveLength(1);
    expect(busy[0].resource_id).toBe(staffResource);
    expect((await q("SELECT last_synced_at FROM calendar_links"))[0].last_synced_at).not.toBeNull();
  });

  it("solo el administrador, desde un origen de confianza, con el cuerpo exacto y un uuid", async () => {
    const v = await valeria();
    const c = await camila();
    await connect(v);
    const ok = { calendarId: "ana@aurora.test" };
    expect((await server.app.inject({ method: "PUT", url: `${G}/links/${staffResource}`, headers: { origin: ORIGIN }, payload: ok })).statusCode).toBe(401);
    expect((await c.put(`${G}/links/${staffResource}`, ok)).statusCode).toBe(403);
    expect((await c.patch(`${G}/links/${staffResource}`, { mirror: false })).statusCode).toBe(403);
    expect((await c.del(`${G}/links/${staffResource}`)).statusCode).toBe(403);
    expect((await v.send("PUT", `${G}/links/${staffResource}`, ok, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await v.send("DELETE", `${G}/links/${staffResource}`, undefined, { origin: null })).statusCode).toBe(403);
    expect((await v.put(`${G}/links/${staffResource}`, { ...ok, extra: 1 })).statusCode).toBe(400);
    expect((await v.put(`${G}/links/${staffResource}`, { calendarId: "" })).statusCode).toBe(400);
    expect((await v.put(`${G}/links/${staffResource}`, { calendarId: "x", mirror: "si" })).statusCode).toBe(400);
    expect((await v.put(`${G}/links/no-es-uuid`, ok)).statusCode).toBe(404);
    expect(await count("calendar_links")).toBe(0);
  });

  it("un recurso inexistente o de otro negocio es 404 (y no se toca nada)", async () => {
    const v = await valeria();
    await connect(v);
    for (const id of [other.resourceId, randomUUID()]) {
      const res = await v.put(`${G}/links/${id}`, { calendarId: "ana@aurora.test" });
      expect(res.statusCode).toBe(404);
      expect((await v.patch(`${G}/links/${id}`, { mirror: false })).statusCode).toBe(404);
      expect((await v.del(`${G}/links/${id}`)).statusCode).toBe(404);
    }
    expect(await count("calendar_links", other.tenantId)).toBe(0);
    expect(await count("calendar_links")).toBe(0);
  });

  it("un calendario que no está en la cuenta es 422 google_calendar_not_found", async () => {
    const v = await valeria();
    await connect(v);
    fake.calendar("ajeno@otra-cuenta.test"); // existe en Google, pero no en la lista de ESTA cuenta? (el falso lista todos)
    const res = await v.put(`${G}/links/${staffResource}`, { calendarId: "inventado@x.test" });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: "unprocessable", reason: "google_calendar_not_found" });
    expect(await count("calendar_links")).toBe(0);
  });

  it("sin cuenta conectada es 409 google_not_connected; sin configuración, google_not_configured", async () => {
    const v = await valeria();
    const res = await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("google_not_connected");
    const b = await login("valeria", bare);
    expect((await b.put(`${G}/links/${staffResource}`, { calendarId: "x" })).json().reason).toBe("google_not_configured");
  });

  it("un calendario de solo lectura no admite copiar reservas, pero sí bloquear horas", async () => {
    const v = await valeria();
    await connect(v);
    const orig = fake.fetch;
    fake.fetch = async (input, init) => {
      const res = await orig(input, init);
      if (!String(input).includes("/calendarList")) return res;
      const body = await res.json();
      body.items = body.items.map((i: any) => (i.id === "ana@aurora.test" ? { ...i, accessRole: "reader" } : i));
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const res = await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    expect(res.statusCode).toBe(422);
    expect(res.json().reason).toBe("google_calendar_read_only");
    expect((await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test", mirror: false })).statusCode).toBe(200);
  });

  it("cambiar el calendario de un recurso borra lo importado y lo copiado del anterior", async () => {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    expect(await count("external_busy")).toBe(1);
    const [{ id: linkId }] = await q("SELECT id FROM calendar_links");
    const res = await v.put(`${G}/links/${staffResource}`, { calendarId: "dueno@aurora.test", import: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ calendarId: "dueno@aurora.test", import: false });
    await server.background.idle();
    expect(await count("external_busy")).toBe(0);
    const [l] = await q("SELECT id, status, attempts, sync_token FROM calendar_links");
    expect(l).toMatchObject({ id: linkId, status: "ok", attempts: 0, sync_token: null }); // el mismo vínculo, reiniciado
  });

  it("PATCH cambia solo las opciones: apagar la importación borra los bloqueos", async () => {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    expect(await count("external_busy")).toBe(1);
    expect((await v.patch(`${G}/links/${staffResource}`, {})).statusCode).toBe(400);
    expect((await v.patch(`${G}/links/${staffResource}`, { calendarId: "otro" })).statusCode).toBe(400);
    const res = await v.patch(`${G}/links/${staffResource}`, { import: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ import: false, mirror: true, calendarId: "ana@aurora.test" });
    await server.background.idle();
    expect(await count("external_busy")).toBe(0);
    expect((await v.patch(`${G}/links/${staffResource}`, { mirror: false, import: true })).json()).toMatchObject({ import: true, mirror: false });
    // un recurso sin vínculo
    expect((await v.patch(`${G}/links/${staffResource2}`, { mirror: false })).statusCode).toBe(404);
  });

  it("DELETE desvincula: borra bloqueos y copias, deja los eventos de Google y es 404 la segunda vez", async () => {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    const eventsBefore = fake.events("ana@aurora.test").length;
    expect((await v.del(`${G}/links/${staffResource}`)).statusCode).toBe(204);
    expect(await count("calendar_links")).toBe(0);
    expect(await count("external_busy")).toBe(0);
    expect(fake.events("ana@aurora.test")).toHaveLength(eventsBefore);
    expect((await v.del(`${G}/links/${staffResource}`)).statusCode).toBe(404);
  });
});

describe("disconnect", () => {
  async function populate() {
    const v = await valeria();
    await connect(v);
    fake.put("ana@aurora.test", { start: { dateTime: "2026-06-02T14:00:00Z" }, end: { dateTime: "2026-06-02T15:00:00Z" } });
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    // una copia registrada del espejo
    const [{ id: svc }] = await q("SELECT id FROM services WHERE tenant_id = $1 LIMIT 1", [tenant]);
    const [{ id: loc }] = await q("SELECT id FROM locations WHERE tenant_id = $1 LIMIT 1", [tenant]);
    const [{ id: cu }] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, '+56911112222', 'C') RETURNING id", [tenant]);
    const [{ id: bk }] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, party_size, status, source)
       VALUES ($1, $2, $3, $4, now() + interval '30 days', now() + interval '30 days 1 hour', 1, 'confirmed', 'staff') RETURNING id`,
      [tenant, loc, svc, cu],
    );
    const [{ id: link }] = await q("SELECT id FROM calendar_links");
    await q("INSERT INTO booking_calendar_events (booking_id, link_id, tenant_id, external_event_id, fingerprint) VALUES ($1, $2, $3, 'ev1', 'fp')", [bk, link, tenant]);
    return v;
  }

  it("revoca el token en Google y borra la conexión, los vínculos, los bloqueos y las copias; los eventos de Google quedan", async () => {
    const v = await populate();
    for (const t of TABLES) expect(await count(t)).toBeGreaterThan(0);
    const eventsBefore = fake.events("ana@aurora.test").length;
    const res = await v.post(`${G}/disconnect`);
    expect(res.statusCode).toBe(204);
    for (const t of TABLES) expect(await count(t)).toBe(0);
    expect(fake.revokedTokens).toEqual(["refresh-from-code"]);
    expect(fake.events("ana@aurora.test")).toHaveLength(eventsBefore);
    expect(GoogleStatus.parse((await v.get(`${G}/status`)).json())).toMatchObject({ connected: false, links: [] });
    // desconectar de nuevo: no hay nada
    const again = await v.post(`${G}/disconnect`);
    expect(again.statusCode).toBe(409);
    expect(again.json().reason).toBe("google_not_connected");
  });

  it("aunque Google no responda, se borra todo igual", async () => {
    const v = await populate();
    const orig = fake.fetch;
    fake.fetch = async (input, init) => {
      if (String(input).includes("/revoke")) throw new Error("sin red");
      return orig(input, init);
    };
    expect((await v.post(`${G}/disconnect`)).statusCode).toBe(204);
    for (const t of TABLES) expect(await count(t)).toBe(0);
  });

  it("solo el administrador, con sesión y desde un origen de confianza; no toca a otros negocios", async () => {
    const v = await populate();
    await q("INSERT INTO calendar_connections (tenant_id, refresh_token_enc, status) VALUES ($1, '\\x00', 'ok')", [other.tenantId]);
    expect((await server.app.inject({ method: "POST", url: `${G}/disconnect`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await (await camila()).post(`${G}/disconnect`)).statusCode).toBe(403);
    expect((await v.send("POST", `${G}/disconnect`, {}, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect(await count("calendar_connections")).toBe(1);
    expect((await v.post(`${G}/disconnect`)).statusCode).toBe(204);
    expect(await count("calendar_connections", other.tenantId)).toBe(1);
  });
});

describe("sync", () => {
  it("pide cuenta conectada y administrador", async () => {
    const v = await valeria();
    expect((await v.post(`${G}/sync`)).json().reason).toBe("google_not_connected");
    await connect(v);
    expect((await (await camila()).post(`${G}/sync`)).statusCode).toBe(403);
    expect((await server.app.inject({ method: "POST", url: `${G}/sync`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await v.send("POST", `${G}/sync`, {}, { origin: "https://evil.example" })).statusCode).toBe(403);
  });

  it("sincroniza los vínculos del negocio y se limita a una vez por minuto", async () => {
    const v = await valeria();
    await connect(v);
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    fake.put("ana@aurora.test", { start: { dateTime: "2026-06-03T14:00:00Z" }, end: { dateTime: "2026-06-03T15:00:00Z" } });
    const first = await v.post(`${G}/sync`);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ links: 1, synced: 1, failed: 0 });
    expect(await count("external_busy")).toBe(1); // el evento nuevo
    const second = await v.post(`${G}/sync`);
    expect(second.statusCode).toBe(429);
    expect(second.json()).toMatchObject({ reason: "google_sync_rate_limited" });
    now = new Date(now.getTime() + 59_000);
    expect((await v.post(`${G}/sync`)).statusCode).toBe(429);
    now = new Date(now.getTime() + 2_000);
    expect((await v.post(`${G}/sync`)).statusCode).toBe(200);
  });

  it("reintenta los vínculos que estaban en error", async () => {
    const v = await valeria();
    await connect(v);
    await v.put(`${G}/links/${staffResource}`, { calendarId: "ana@aurora.test" });
    await server.background.idle();
    await admin.query("UPDATE calendar_links SET status = 'error', last_error = 'No se encontró el calendario'");
    expect((await v.post(`${G}/sync`)).json()).toEqual({ links: 1, synced: 1, failed: 0 });
    expect((await q("SELECT status, last_error FROM calendar_links"))[0]).toEqual({ status: "ok", last_error: null });
  });
});
