import { describe, expect, it } from "vitest";
import { INSTAGRAM_MAX_ACCOUNTS, InstagramUnifiedClient, InstagramUnifiedError } from "../src/channels/instagram-unified.js";

/** El cliente de Instagram con Unified Login: URLs (con config_id y sin scope), canje tolerante, cuentas con tope, suscripción y errores sin tokens ni texto de Meta. */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Call = { url: URL; init: RequestInit };
const NOW = new Date("2026-09-01T12:00:00Z");

function client(handler: (c: Call) => Response | Promise<Response>, o: Partial<ConstructorParameters<typeof InstagramUnifiedClient>[0]> = {}) {
  const calls: Call[] = [];
  const c = new InstagramUnifiedClient({
    appId: "app-1",
    appSecret: "secreto-de-la-app",
    configId: "5550001",
    clock: () => NOW,
    fetchImpl: async (input, init) => {
      const call = { url: new URL(String(input)), init: init ?? {} };
      calls.push(call);
      return handler(call);
    },
    ...o,
  });
  return { c, calls };
}

describe("InstagramUnifiedClient", () => {
  it("authorizeUrl: diálogo de Facebook de la versión con client_id, config_id, redirect_uri exacta y state; SIN scope", () => {
    const { c } = client(() => json({}), { graphVersion: "v24.0" });
    const u = new URL(c.authorizeUrl({ redirectUri: "https://app.test/api/merchant/integrations/instagram/callback", state: "est.ado" }));
    expect(u.origin + u.pathname).toBe("https://www.facebook.com/v24.0/dialog/oauth");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "app-1",
      config_id: "5550001",
      redirect_uri: "https://app.test/api/merchant/integrations/instagram/callback",
      response_type: "code",
      state: "est.ado",
    });
    expect(u.searchParams.has("scope")).toBe(false);
    expect(u.toString()).not.toContain("secreto-de-la-app");
  });

  it("exchangeCode: GET a graph.facebook.com con id y secreto de la app, redirect_uri y código; sin redirecciones", async () => {
    const { c, calls } = client(() => json({ access_token: "tok-1", token_type: "bearer" }));
    expect(await c.exchangeCode("el-codigo", "https://app.test/cb")).toEqual({ token: "tok-1", expiresAt: null });
    expect(calls[0].init.method ?? "GET").toBe("GET");
    expect(calls[0].url.origin + calls[0].url.pathname).toBe("https://graph.facebook.com/v23.0/oauth/access_token");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ client_id: "app-1", client_secret: "secreto-de-la-app", redirect_uri: "https://app.test/cb", code: "el-codigo" });
    expect(calls[0].init.redirect).toBe("error");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("exchangeCode es tolerante: expires_in ausente, 0 o raro = sin vencimiento; uno real se guarda como fecha", async () => {
    for (const body of [{ access_token: "t" }, { access_token: "t", expires_in: 0 }, { access_token: "t", expires_in: "nada" }, { access_token: "t", expires_in: -5 }]) {
      expect(await client(() => json(body)).c.exchangeCode("x", "y")).toEqual({ token: "t", expiresAt: null });
    }
    expect(await client(() => json({ access_token: "t", expires_in: 3600 })).c.exchangeCode("x", "y")).toEqual({ token: "t", expiresAt: new Date(NOW.getTime() + 3_600_000) });
    expect((await client(() => json({ access_token: "t", expires_in: "7200", otro: "campo" })).c.exchangeCode("x", "y")).expiresAt).toEqual(new Date(NOW.getTime() + 7_200_000));
  });

  it("una respuesta sin token (o con uno vacío) es un error de autenticación", async () => {
    for (const body of [{ otra: "cosa" }, { access_token: "" }, { access_token: 5 }, null, []]) {
      await expect(client(() => json(body)).c.exchangeCode("x", "y")).rejects.toMatchObject({ name: "InstagramUnifiedError", info: { authProblem: true } });
    }
  });

  it("assignedAccounts: token por cabecera, campos id y username, descarta entradas rotas y repetidas, recorta nombres", async () => {
    const { c, calls } = client(() =>
      json({
        data: [
          { id: "111", username: "  uno  " },
          { id: "111", username: "repetida" },
          { id: "222" },
          { id: "no-numerico", username: "raro" },
          { username: "sin-id" },
          "basura",
          { id: "444", username: "n".repeat(300) },
        ],
      }),
    );
    const accounts = await c.assignedAccounts("tok-usuario", new Date("2027-01-01T00:00:00Z"));
    expect(accounts.map((a) => [a.id, a.username.length > 50 ? "largo" : a.username, a.token])).toEqual([
      ["111", "uno", "tok-usuario"],
      ["222", "222", "tok-usuario"],
      ["444", "largo", "tok-usuario"],
    ]);
    expect(accounts[0].tokenExpiresAt).toEqual(new Date("2027-01-01T00:00:00Z"));
    expect(calls[0].url.pathname).toBe("/v23.0/me/assigned_instagram_accounts");
    expect(calls[0].url.searchParams.get("fields")).toBe("id,username");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer tok-usuario" });
    expect(calls[0].url.toString()).not.toContain("tok-usuario");
  });

  it("assignedAccounts pagina por cursor (sin seguir URLs de la respuesta) y se detiene en el tope", async () => {
    let n = 0;
    const { c, calls } = client(() => {
      const base = n * 100;
      n++;
      return json({
        data: Array.from({ length: 100 }, (_, i) => ({ id: String(base + i + 1), username: `u${base + i}` })),
        paging: { cursors: { after: `cur-${n}` }, next: "https://evil.example/siguiente" },
      });
    });
    expect(await c.assignedAccounts("t")).toHaveLength(INSTAGRAM_MAX_ACCOUNTS);
    expect(calls).toHaveLength(2);
    expect(calls[1].url.searchParams.get("after")).toBe("cur-1");
    expect(calls.every((x) => x.url.host === "graph.facebook.com")).toBe(true);
  });

  it("assignedAccounts: acota las peticiones y un cursor que no avanza no hace un bucle", async () => {
    const { c, calls } = client(() => json({ data: [{ id: "1", username: "a" }], paging: { cursors: { after: "igual" }, next: "x" } }));
    expect(await c.assignedAccounts("t")).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(2);
    let k = 0;
    const lento = client(() => json({ data: [{ id: String(++k), username: "x" }], paging: { cursors: { after: `c${k}` }, next: "x" } }));
    await lento.c.assignedAccounts("t");
    expect(lento.calls.length).toBeLessThanOrEqual(5);
  });

  it("subscribe y unsubscribe usan el token de la cuenta, el campo messages y la base de Facebook", async () => {
    const { c, calls } = client(() => json({ success: true }));
    await c.subscribe("17841", "tok-1");
    await c.unsubscribe("17841", "tok-1");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url.origin + calls[0].url.pathname).toBe("https://graph.facebook.com/v23.0/17841/subscribed_apps");
    expect(Object.fromEntries(calls[0].init.body as URLSearchParams)).toEqual({ subscribed_fields: "messages" });
    expect(calls[1].init.method).toBe("DELETE");
    expect(calls.every((x) => (x.init.headers as Record<string, string>).Authorization === "Bearer tok-1")).toBe(true);
  });

  it("los errores traen estado y código de Meta, nunca tokens, secretos ni el texto de Meta", async () => {
    const { c } = client(() => json({ error: { message: "token igtoken-secreto inválido para codigo-secreto", code: 190, error_subcode: 463 } }, 400));
    const err = await c.exchangeCode("codigo-secreto", "y").catch((e) => e);
    expect(err).toBeInstanceOf(InstagramUnifiedError);
    expect(err.message).toBe("Instagram 400 (190)");
    expect(err.info).toMatchObject({ httpStatus: 400, code: 190, authProblem: true, transient: false });
    expect(JSON.stringify(err.info) + err.message + String(err.stack).split("\n")[0]).not.toMatch(/secreto|igtoken/);
    // un cuerpo que no es JSON tampoco se repite
    const html = await client(() => new Response("<html>token igtoken-secreto</html>", { status: 502 })).c.assignedAccounts("t").catch((e) => e);
    expect(html.message).toBe("Instagram 502");
    expect(html.message).not.toMatch(/igtoken/);
  });

  it("clasifica lo transitorio y los fallos de red sin filtrar la URL", async () => {
    expect(await client(() => json({}, 503)).c.assignedAccounts("t").catch((e) => e.info)).toMatchObject({ transient: true });
    expect(await client(() => json({ error: { code: 4 } }, 400)).c.assignedAccounts("t").catch((e) => e.info)).toMatchObject({ transient: true });
    expect(await client(() => json({ error: { code: 190 } }, 401)).c.assignedAccounts("t").catch((e) => e.info)).toMatchObject({ transient: false, authProblem: true });
    const { c } = client(() => {
      throw new Error("ECONNRESET https://graph.facebook.com/x?code=codigo-secreto&client_secret=secreto-de-la-app");
    });
    const err = await c.exchangeCode("codigo-secreto", "y").catch((e) => e);
    expect(err.info).toMatchObject({ httpStatus: 0, transient: true });
    expect(err.message).not.toMatch(/codigo-secreto|secreto-de-la-app/);
  });

  it("una redirección no se sigue (la petición lleva el token)", async () => {
    const { c, calls } = client(() => json({}));
    await c.subscribe("1", "t");
    expect(calls[0].init.redirect).toBe("error");
  });

  it("las bases de prueba se respetan (y se les quita la barra final)", async () => {
    const { c, calls } = client(() => json({ access_token: "t" }), { apiBase: "http://127.0.0.1:4322/", oauthBase: "http://127.0.0.1:4323/" });
    await c.exchangeCode("a", "b");
    expect(calls[0].url.origin).toBe("http://127.0.0.1:4322");
    expect(new URL(c.authorizeUrl({ redirectUri: "r", state: "s" })).origin).toBe("http://127.0.0.1:4323");
  });
});
