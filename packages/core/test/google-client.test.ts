import { describe, expect, it } from "vitest";
import {
  GoogleApiError,
  GoogleAuthRevokedError,
  GoogleCalendarClient,
  GoogleSyncTokenExpiredError,
  GoogleTransientError,
} from "../src/integrations/google.js";
import { FakeGoogle } from "../../../test/support/fake-google.js";

const make = (fake: FakeGoogle, extra: Partial<ConstructorParameters<typeof GoogleCalendarClient>[0]> = {}) =>
  new GoogleCalendarClient({ ...fake.clientOptions(), refreshToken: "rt-secret-xyz", ...extra });

describe("GoogleCalendarClient", () => {
  it("canjea el código por un refresh token y mapea un código malo a error de Google", async () => {
    const fake = new FakeGoogle();
    const c = new GoogleCalendarClient(fake.clientOptions());
    const r = await c.exchangeCode("good-code", "https://app.test/cb");
    expect(r.refreshToken).toBe("refresh-from-code");
    await expect(c.exchangeCode("bad", "https://app.test/cb")).rejects.toBeInstanceOf(GoogleAuthRevokedError);
  });

  it("guarda el access token en memoria hasta casi vencer", async () => {
    const fake = new FakeGoogle();
    let t = 1_000_000;
    const c = make(fake, { now: () => t });
    await c.listCalendars();
    await c.listCalendars();
    expect(fake.tokenCalls).toBe(1);
    t += 3600_000 - 30_000; // faltan 30 s: se renueva
    await c.listCalendars();
    expect(fake.tokenCalls).toBe(2);
  });

  it("renovaciones en paralelo comparten una sola petición de token", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    await Promise.all([c.listCalendars(), c.listCalendars(), c.listCalendars()]);
    expect(fake.tokenCalls).toBe(1);
  });

  it("invalid_grant al renovar -> GoogleAuthRevokedError", async () => {
    const fake = new FakeGoogle();
    fake.revoked = true;
    await expect(make(fake).listCalendars()).rejects.toBeInstanceOf(GoogleAuthRevokedError);
  });

  it("un 401 de la API renueva el token una vez; si sigue, es acceso revocado", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    await c.listCalendars();
    fake.expireAccessTokens();
    await c.listCalendars(); // se recupera sola
    expect(fake.tokenCalls).toBe(2);
    fake.failNext((x) => x.path.startsWith("/users"), 401, { times: 5 });
    await expect(c.listCalendars()).rejects.toBeInstanceOf(GoogleAuthRevokedError);
  });

  it("lista eventos con paginación y devuelve el nextSyncToken de la última página", async () => {
    const fake = new FakeGoogle();
    fake.pageSize = 2;
    for (let i = 0; i < 5; i++) {
      fake.put("cal", { start: { dateTime: `2026-10-1${i}T10:00:00Z` }, end: { dateTime: `2026-10-1${i}T11:00:00Z` } });
    }
    const r = await make(fake).listEvents({ calendarId: "cal", timeMin: new Date("2026-10-01"), timeMax: new Date("2026-11-01") });
    expect(r.events).toHaveLength(5);
    expect(r.nextSyncToken).toMatch(/^st-/);
    expect(fake.callsTo("GET", "/events")).toHaveLength(3);
  });

  it("con syncToken no manda ventana de fechas y un 410 es GoogleSyncTokenExpiredError", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    const first = await c.listEvents({ calendarId: "cal", timeMin: new Date(), timeMax: new Date(Date.now() + 1e9) });
    await c.listEvents({ calendarId: "cal", syncToken: first.nextSyncToken, timeMin: new Date(), timeMax: new Date() });
    const last = fake.callsTo("GET", "/events").at(-1)!;
    expect(last.query.timeMin).toBeUndefined();
    fake.expireSyncTokens = true;
    await expect(c.listEvents({ calendarId: "cal", syncToken: first.nextSyncToken })).rejects.toBeInstanceOf(GoogleSyncTokenExpiredError);
  });

  it("429 y 5xx son pasajeros, con Retry-After", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    fake.failNext((x) => x.method === "POST", 429, { headers: { "Retry-After": "120" } });
    const err = await c.insertEvent("cal", { summary: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(GoogleTransientError);
    expect((err as GoogleTransientError).retryAfterSec).toBe(120);
    fake.failNext((x) => x.method === "POST", 503);
    expect(await c.insertEvent("cal", { summary: "x" }).catch((e) => e)).toBeInstanceOf(GoogleTransientError);
  });

  it("falla de red o tiempo agotado también es pasajera", async () => {
    const fake = new FakeGoogle();
    const boom = make(fake, { fetchImpl: (async (u: any) => (String(u).includes("token") ? fake.fetch(u) : Promise.reject(new TypeError("fetch failed")))) as typeof fetch });
    expect(await boom.listCalendars().catch((e) => e)).toBeInstanceOf(GoogleTransientError);
    const slow = make(fake, {
      timeoutMs: 20,
      fetchImpl: ((_: any, init: RequestInit) =>
        new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as typeof fetch,
    });
    expect(await slow.listCalendars().catch((e) => e)).toBeInstanceOf(GoogleTransientError);
  });

  it("borrar un evento que ya no existe (404/410) cuenta como borrado", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    const { id } = await c.insertEvent("cal", { summary: "x" });
    await c.deleteEvent("cal", id);
    await c.deleteEvent("cal", id); // 410
    fake.failNext((x) => x.method === "DELETE", 404);
    await c.deleteEvent("cal", "nada");
  });

  it("parchear un evento inexistente da 404 (no se confunde con token vencido)", async () => {
    const fake = new FakeGoogle();
    const err = await make(fake).patchEvent("cal", "nope", { summary: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).not.toBeInstanceOf(GoogleSyncTokenExpiredError);
    expect(err.status).toBe(404);
  });

  it("los errores nunca incluyen tokens ni secretos", async () => {
    const fake = new FakeGoogle();
    const c = make(fake);
    fake.failNext(() => true, 403, { body: { error: { code: 403, message: "Bearer at-1 rt-secret-xyz csecret", errors: [{ reason: "forbidden" }] } } });
    const err = (await c.listCalendars().catch((e) => e)) as Error;
    const text = `${err.message} ${JSON.stringify(err)}`;
    for (const secret of ["rt-secret-xyz", "csecret", "at-1", "Bearer"]) expect(text).not.toContain(secret);
  });

  it("revoca el token en Google", async () => {
    const fake = new FakeGoogle();
    await make(fake).revokeToken();
    expect(fake.revokedTokens).toEqual(["rt-secret-xyz"]);
  });

  it("solo habla con las URL base configuradas", async () => {
    const fake = new FakeGoogle();
    await make(fake).listEvents({ calendarId: "../../evil?x=1", timeMin: new Date(), timeMax: new Date() });
    expect(fake.calls[0].path).toContain(encodeURIComponent("../../evil?x=1"));
  });
});
