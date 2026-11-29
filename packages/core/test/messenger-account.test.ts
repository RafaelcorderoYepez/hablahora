import { describe, expect, it } from "vitest";
import { FACEBOOK_MAX_PAGES, FACEBOOK_SCOPES, FacebookPagesClient, FacebookPagesError } from "../src/channels/messenger-account.js";

/** El cliente de Facebook Login: URLs, canje, páginas con tope, suscripción y errores sin tokens. */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Call = { url: URL; init: RequestInit };

function client(handler: (c: Call) => Response | Promise<Response>, o: Partial<ConstructorParameters<typeof FacebookPagesClient>[0]> = {}) {
  const calls: Call[] = [];
  const c = new FacebookPagesClient({
    appId: "app-1",
    appSecret: "secreto-de-la-app",
    fetchImpl: async (input, init) => {
      const call = { url: new URL(String(input)), init: init ?? {} };
      calls.push(call);
      return handler(call);
    },
    ...o,
  });
  return { c, calls };
}

describe("FacebookPagesClient", () => {
  it("authorizeUrl: diálogo de la versión con client_id, redirect_uri exacta, state y los tres permisos", () => {
    const { c } = client(() => json({}), { graphVersion: "v24.0" });
    const u = new URL(c.authorizeUrl({ redirectUri: "https://app.test/api/merchant/integrations/messenger/callback", state: "est.ado" }));
    expect(u.origin + u.pathname).toBe("https://www.facebook.com/v24.0/dialog/oauth");
    expect(u.searchParams.get("client_id")).toBe("app-1");
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.test/api/merchant/integrations/messenger/callback");
    expect(u.searchParams.get("state")).toBe("est.ado");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe(FACEBOOK_SCOPES.join(","));
    expect(u.toString()).not.toContain("secreto-de-la-app");
  });

  it("exchangeCode y longLivedToken piden lo que dice la documentación y no usan redirecciones", async () => {
    const { c, calls } = client((x) => json({ access_token: x.url.searchParams.has("code") ? "corto" : "largo" }));
    expect(await c.exchangeCode("el-codigo", "https://app.test/cb")).toEqual({ shortToken: "corto" });
    expect(await c.longLivedToken("corto")).toEqual({ userToken: "largo" });
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ client_id: "app-1", client_secret: "secreto-de-la-app", redirect_uri: "https://app.test/cb", code: "el-codigo" });
    expect(calls[0].url.pathname).toBe("/v23.0/oauth/access_token");
    expect(Object.fromEntries(calls[1].url.searchParams)).toEqual({ grant_type: "fb_exchange_token", client_id: "app-1", client_secret: "secreto-de-la-app", fb_exchange_token: "corto" });
    expect(calls.every((x) => x.init.redirect === "error" && x.init.signal)).toBe(true);
  });

  it("una respuesta sin token es un error de autenticación", async () => {
    const { c } = client(() => json({ otra: "cosa" }));
    await expect(c.exchangeCode("x", "y")).rejects.toMatchObject({ name: "FacebookPagesError", info: { authProblem: true } });
  });

  it("listPages: usa el token de usuario por cabecera, descarta entradas rotas y repetidas y recorta nombres", async () => {
    const { c, calls } = client(() =>
      json({
        data: [
          { id: "111", name: "  Uno  ", access_token: "tp1" },
          { id: "111", name: "Repetida", access_token: "tp1b" },
          { id: "222", access_token: "tp2" },
          { id: "333", name: "Sin token" },
          { id: "no-numerico", name: "Raro", access_token: "x" },
          { name: "Sin id", access_token: "x" },
          "basura",
          { id: "444", name: "n".repeat(300), access_token: "tp4" },
        ],
      }),
    );
    const pages = await c.listPages("tok-usuario");
    expect(pages.map((p) => [p.id, p.name.length > 50 ? "largo" : p.name, p.token])).toEqual([
      ["111", "Uno", "tp1"],
      ["222", "222", "tp2"],
      ["444", "largo", "tp4"],
    ]);
    expect(pages[2].name.length).toBe(100);
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer tok-usuario" });
    expect(calls[0].url.searchParams.get("fields")).toBe("id,name,access_token");
    expect(calls[0].url.toString()).not.toContain("tok-usuario");
  });

  it("listPages pagina por cursor (sin seguir URLs de la respuesta) y se detiene en el tope", async () => {
    let n = 0;
    const { c, calls } = client(() => {
      const base = n * 100;
      n++;
      return json({
        data: Array.from({ length: 100 }, (_, i) => ({ id: String(base + i + 1), name: `P${base + i}`, access_token: `t${base + i}` })),
        paging: { cursors: { after: `cur-${n}` }, next: "https://evil.example/siguiente" },
      });
    });
    const pages = await c.listPages("u");
    expect(pages).toHaveLength(FACEBOOK_MAX_PAGES);
    expect(calls).toHaveLength(2);
    expect(calls[1].url.searchParams.get("after")).toBe("cur-1");
    expect(calls.every((x) => x.url.host === "graph.facebook.com")).toBe(true);
  });

  it("listPages: un cursor que no avanza no hace un bucle", async () => {
    const { c, calls } = client(() => json({ data: [{ id: "1", name: "A", access_token: "t" }], paging: { cursors: { after: "igual" }, next: "x" } }));
    expect(await c.listPages("u")).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  it("subscribePage y unsubscribePage usan el token de la página y el campo messages", async () => {
    const { c, calls } = client(() => json({ success: true }));
    await c.subscribePage("111", "tp1");
    await c.unsubscribePage("111", "tp1");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url.pathname).toBe("/v23.0/111/subscribed_apps");
    expect(Object.fromEntries(calls[0].init.body as URLSearchParams)).toEqual({ subscribed_fields: "messages" });
    expect(calls[1].init.method).toBe("DELETE");
    expect(calls.every((x) => (x.init.headers as Record<string, string>).Authorization === "Bearer tp1")).toBe(true);
  });

  it("los errores traen estado y código de Meta, nunca tokens, secretos ni el texto de Meta", async () => {
    const { c } = client(() => json({ error: { message: "token fbtoken-secreto inválido", code: 190 } }, 400));
    const err = await c.exchangeCode("codigo-secreto", "y").catch((e) => e);
    expect(err).toBeInstanceOf(FacebookPagesError);
    expect(err.message).toBe("Facebook 400 (190)");
    expect(err.info).toMatchObject({ httpStatus: 400, code: 190, authProblem: true, transient: false });
    expect(JSON.stringify(err.info) + err.message).not.toMatch(/secreto|fbtoken/);
  });

  it("clasifica lo transitorio y los fallos de red sin filtrar la URL", async () => {
    expect(await client(() => json({}, 503)).c.listPages("t").catch((e) => e.info)).toMatchObject({ transient: true });
    expect(await client(() => json({ error: { code: 4 } }, 400)).c.listPages("t").catch((e) => e.info)).toMatchObject({ transient: true });
    const { c } = client(() => {
      throw new Error("ECONNRESET https://graph.facebook.com/x?code=codigo-secreto");
    });
    const err = await c.exchangeCode("codigo-secreto", "y").catch((e) => e);
    expect(err.info).toMatchObject({ httpStatus: 0, transient: true });
    expect(err.message).not.toContain("codigo-secreto");
  });

  it("las bases de prueba se respetan (y se les quita la barra final)", async () => {
    const { c, calls } = client(() => json({ access_token: "t" }), { apiBase: "http://127.0.0.1:4322/", oauthBase: "http://127.0.0.1:4323/" });
    await c.exchangeCode("a", "b");
    expect(calls[0].url.origin).toBe("http://127.0.0.1:4322");
    expect(new URL(c.authorizeUrl({ redirectUri: "r", state: "s" })).origin).toBe("http://127.0.0.1:4323");
  });
});
