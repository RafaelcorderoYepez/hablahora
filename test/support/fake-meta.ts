/**
 * Meta falso en memoria para los tests de Instagram con Unified Login: implementa, por `fetch`, el canje del código
 * (`GET /oauth/access_token`), `GET /me/assigned_instagram_accounts` (con paginación por cursor), la suscripción de
 * webhooks de una cuenta (`POST`/`DELETE /{id}/subscribed_apps`) y el envío (`POST /{id}/messages`, en el host de Facebook).
 * El diálogo (`/{version}/dialog/oauth`) lo abre el navegador, no `fetch`. Registra las llamadas (con el host) y deja fallar un
 * paso a la vez.
 */

export interface FakeIgAccount {
  id: string;
  username: string;
}

export type FakeMetaStep = "code" | "accounts" | "subscribe" | "unsubscribe" | "messages";

export class FakeMeta {
  /** código de autorización → cuentas que la persona compartió */
  readonly codes = new Map<string, FakeIgAccount[]>();
  readonly calls: { step: FakeMetaStep; method: string; host: string; path: string; form?: Record<string, string>; auth?: string | null; query?: Record<string, string>; json?: unknown }[] = [];
  /** pasos que fallan: step → [HTTP, cuerpo] */
  readonly failures = new Map<FakeMetaStep, [number, unknown]>();
  /** token vigente → cuentas que cubre */
  readonly tokens = new Map<string, FakeIgAccount[]>();
  readonly subscribed = new Set<string>();
  /** `expires_in` que devuelve el canje (undefined = no lo incluye, como un token que no vence) */
  expiresIn: number | undefined = undefined;
  /** tamaño de página de /me/assigned_instagram_accounts (para probar la paginación) */
  pageSize = 100;
  private n = 0;

  /** Registra un código que, al canjearse, comparte estas cuentas. */
  account(code: string, accounts: Partial<FakeIgAccount> | FakeIgAccount[] = {}): FakeIgAccount[] {
    const list = Array.isArray(accounts) ? accounts : [{ id: "17841400000000001", username: "salon.aurora", ...accounts }];
    this.codes.set(code, list);
    return list;
  }

  fail(step: FakeMetaStep, status = 500, body: unknown = { error: { message: "falla de prueba", code: status === 500 ? 2 : 190 } }) {
    this.failures.set(step, [status, body]);
  }

  stepCalls(step: FakeMetaStep) {
    return this.calls.filter((c) => c.step === step);
  }

  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const form = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
    const json = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const query = Object.fromEntries(url.searchParams);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const record = (step: FakeMetaStep) => {
      this.calls.push({ step, method, host: url.host, path, form, auth, query, json });
      const f = this.failures.get(step);
      return f ? this.json(f[1], f[0]) : null;
    };
    const bad = () => this.json({ error: { message: "bad", code: 190 } }, 400);

    if (method === "GET" && path === "/oauth/access_token") {
      const failed = record("code");
      if (failed) return failed;
      const accounts = this.codes.get(query.code ?? "");
      if (!accounts || !query.client_secret || !query.client_id || !query.redirect_uri) return bad();
      const token = `igtoken-${++this.n}`;
      this.tokens.set(token, accounts);
      return this.json({ access_token: token, token_type: "bearer", ...(this.expiresIn !== undefined ? { expires_in: this.expiresIn } : {}) });
    }
    if (method === "GET" && path === "/me/assigned_instagram_accounts") {
      const failed = record("accounts");
      if (failed) return failed;
      const accounts = auth ? this.tokens.get(auth) : undefined;
      if (!accounts) return this.json({ error: { message: "bad", code: 190 } }, 401);
      const start = query.after ? Number(query.after) : 0;
      const slice = accounts.slice(start, start + this.pageSize);
      const end = start + slice.length;
      return this.json({
        data: slice.map((a) => ({ id: a.id, username: a.username })),
        paging: { cursors: { before: String(start), after: String(end) }, ...(end < accounts.length ? { next: `https://graph.facebook.com/v23.0/me/assigned_instagram_accounts?after=${end}` } : {}) },
      });
    }
    const sub = /^\/([^/]+)\/subscribed_apps$/.exec(path);
    if (sub && (method === "POST" || method === "DELETE")) {
      const step = method === "POST" ? "subscribe" : "unsubscribe";
      const failed = record(step);
      if (failed) return failed;
      const covered = auth ? this.tokens.get(auth) : undefined;
      if (!covered || !covered.some((a) => a.id === sub[1])) return this.json({ error: { message: "bad", code: 190 } }, 401);
      if (method === "POST") this.subscribed.add(sub[1]);
      else this.subscribed.delete(sub[1]);
      return this.json({ success: true });
    }
    const msg = /^\/([^/]+)\/messages$/.exec(path);
    if (msg && method === "POST") {
      const failed = record("messages");
      if (failed) return failed;
      const covered = auth ? this.tokens.get(auth) : undefined;
      if (!covered || !covered.some((a) => a.id === msg[1])) return this.json({ error: { message: "bad", code: 190 } }, 401);
      return this.json({ recipient_id: json?.recipient?.id, message_id: `mid.${++this.n}` });
    }
    return this.json({ error: { message: "ruta desconocida" } }, 404);
  };
}

// ---------- Facebook Login (Messenger) ----------

export interface FakeFbPage {
  id: string;
  name: string;
  /** token de la PÁGINA (el que se guarda cifrado) */
  token: string;
}

export type FakeFacebookStep = "code" | "long" | "pages" | "subscribe" | "unsubscribe";

/**
 * Facebook falso en memoria para los tests de Facebook Login (Messenger): el canje del código, el token de usuario de larga
 * duración, `/me/accounts` con las páginas que se configuren (con paginación por cursor) y la suscripción de webhooks de
 * una página. El diálogo (`/{version}/dialog/oauth`) lo abre el navegador, no `fetch`: los tests solo comprueban la URL.
 * Registra las llamadas y deja fallar un paso a la vez.
 */
export class FakeFacebook {
  /** código de autorización → páginas que la persona autorizó */
  readonly codes = new Map<string, FakeFbPage[]>();
  readonly calls: { step: FakeFacebookStep; method: string; path: string; form?: Record<string, string>; auth?: string | null; query?: Record<string, string> }[] = [];
  readonly failures = new Map<FakeFacebookStep, [number, unknown]>();
  /** token de usuario (corto o largo) → páginas */
  readonly userTokens = new Map<string, FakeFbPage[]>();
  /** páginas con la suscripción activa */
  readonly subscribed = new Set<string>();
  /** tamaño de página de /me/accounts (para probar la paginación) */
  pageSize = 100;
  private n = 0;

  authorize(code: string, pages: FakeFbPage[] = [FAKE_PAGE]): FakeFbPage[] {
    this.codes.set(code, pages);
    return pages;
  }

  fail(step: FakeFacebookStep, status = 500, body: unknown = { error: { message: "falla de prueba", code: status === 500 ? 2 : 190 } }) {
    this.failures.set(step, [status, body]);
  }

  stepCalls(step: FakeFacebookStep) {
    return this.calls.filter((c) => c.step === step);
  }

  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const form = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
    const query = Object.fromEntries(url.searchParams);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const record = (step: FakeFacebookStep) => {
      this.calls.push({ step, method, path, form, auth, query });
      const f = this.failures.get(step);
      return f ? this.json(f[1], f[0]) : null;
    };
    const bad = () => this.json({ error: { message: "bad", code: 190 } }, 400);

    if (method === "GET" && path === "/oauth/access_token" && query.code !== undefined) {
      const failed = record("code");
      if (failed) return failed;
      const pages = this.codes.get(query.code);
      if (!pages || !query.client_secret || !query.redirect_uri) return bad();
      const token = `fbshort-${++this.n}`;
      this.userTokens.set(token, pages);
      return this.json({ access_token: token, token_type: "bearer", expires_in: 3600 });
    }
    if (method === "GET" && path === "/oauth/access_token" && query.grant_type === "fb_exchange_token") {
      const failed = record("long");
      if (failed) return failed;
      const pages = this.userTokens.get(query.fb_exchange_token);
      if (!pages || !query.client_secret) return bad();
      const token = `fblong-${++this.n}`;
      this.userTokens.set(token, pages);
      return this.json({ access_token: token, token_type: "bearer", expires_in: 5_184_000 });
    }
    if (method === "GET" && path === "/me/accounts") {
      const failed = record("pages");
      if (failed) return failed;
      const pages = auth ? this.userTokens.get(auth) : undefined;
      if (!pages) return this.json({ error: { message: "bad", code: 190 } }, 401);
      const start = query.after ? Number(query.after) : 0;
      const slice = pages.slice(start, start + this.pageSize);
      const end = start + slice.length;
      const more = end < pages.length;
      return this.json({
        data: slice.map((p) => ({ id: p.id, name: p.name, access_token: p.token })),
        paging: { cursors: { before: String(start), after: String(end) }, ...(more ? { next: `https://graph.facebook.com/v23.0/me/accounts?after=${end}` } : {}) },
      });
    }
    const sub = /^\/([^/]+)\/subscribed_apps$/.exec(path);
    if (sub && (method === "POST" || method === "DELETE")) {
      const step = method === "POST" ? "subscribe" : "unsubscribe";
      const failed = record(step);
      if (failed) return failed;
      const known = [...this.codes.values()].flat().some((p) => p.id === sub[1] && p.token === auth) || this.extraPageTokens.get(sub[1]) === auth;
      if (!auth || !known) return this.json({ error: { message: "bad", code: 190 } }, 401);
      if (method === "POST") this.subscribed.add(sub[1]);
      else this.subscribed.delete(sub[1]);
      return this.json({ success: true });
    }
    return this.json({ error: { message: "ruta desconocida" } }, 404);
  };

  /** páginas fuera de `codes` (p. ej. una conexión creada a mano) cuyo token también vale para suscribir */
  readonly extraPageTokens = new Map<string, string>();
}

export const FAKE_PAGE: FakeFbPage = { id: "100000000000001", name: "Salón Aurora (página)", token: "pagetoken-aurora-1" };
export const FAKE_PAGE_2: FakeFbPage = { id: "100000000000002", name: "Aurora Norte (página)", token: "pagetoken-aurora-2" };
export const FAKE_PAGE_3: FakeFbPage = { id: "100000000000003", name: "Otra página", token: "pagetoken-otra-3" };
