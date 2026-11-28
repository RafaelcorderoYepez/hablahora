/**
 * Instagram falso en memoria para los tests del inicio de sesión de Instagram: implementa, por `fetch`, el canje del código,
 * el token de larga duración, la renovación, /me y la suscripción de webhooks. Registra las llamadas (sin tokens en claro
 * fuera de los propios tokens de prueba) y permite fallar un paso a la vez.
 */

export interface FakeIgAccount {
  userId: string;
  username: string;
  accountType: string;
}

export type FakeMetaStep = "code" | "long" | "refresh" | "me" | "subscribe" | "unsubscribe";

export class FakeMeta {
  /** código de autorización → cuenta */
  readonly codes = new Map<string, FakeIgAccount>();
  readonly calls: { step: FakeMetaStep; method: string; path: string; form?: Record<string, string>; auth?: string | null; query?: Record<string, string> }[] = [];
  /** pasos que fallan: step → [HTTP, cuerpo] */
  readonly failures = new Map<FakeMetaStep, [number, unknown]>();
  /** token vigente → cuenta */
  readonly tokens = new Map<string, FakeIgAccount>();
  readonly subscribed = new Set<string>();
  private n = 0;

  account(code: string, a: Partial<FakeIgAccount> = {}): FakeIgAccount {
    const acc = { userId: "17841400000000001", username: "salon.aurora", accountType: "BUSINESS", ...a };
    this.codes.set(code, acc);
    return acc;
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
    const query = Object.fromEntries(url.searchParams);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    const path = url.pathname;
    const record = (step: FakeMetaStep) => {
      this.calls.push({ step, method, path, form, auth, query });
      const f = this.failures.get(step);
      return f ? this.json(f[1], f[0]) : null;
    };

    if (method === "POST" && path === "/oauth/access_token") {
      const failed = record("code");
      if (failed) return failed;
      const acc = this.codes.get(form?.code ?? "");
      if (!acc) return this.json({ error_type: "OAuthException", code: 400, error_message: "Invalid authorization code" }, 400);
      const token = `short-${++this.n}`;
      this.tokens.set(token, acc);
      return this.json({ access_token: token, user_id: Number(acc.userId), permissions: "instagram_business_basic,instagram_business_manage_messages" });
    }
    if (method === "GET" && path === "/access_token") {
      const failed = record("long");
      if (failed) return failed;
      const acc = this.tokens.get(query.access_token);
      if (!acc || query.grant_type !== "ig_exchange_token" || !query.client_secret) return this.json({ error: { message: "bad", code: 190 } }, 400);
      const token = `long-${++this.n}`;
      this.tokens.set(token, acc);
      return this.json({ access_token: token, token_type: "bearer", expires_in: 5_184_000 });
    }
    if (method === "GET" && path === "/refresh_access_token") {
      const failed = record("refresh");
      if (failed) return failed;
      const acc = this.tokens.get(query.access_token);
      if (!acc || query.grant_type !== "ig_refresh_token") return this.json({ error: { message: "bad", code: 190 } }, 400);
      const token = `long-${++this.n}`;
      this.tokens.set(token, acc);
      return this.json({ access_token: token, token_type: "bearer", expires_in: 5_184_000 });
    }
    if (method === "GET" && /\/me$/.test(path)) {
      const failed = record("me");
      if (failed) return failed;
      const acc = auth ? this.tokens.get(auth) : undefined;
      if (!acc) return this.json({ error: { message: "bad", code: 190 } }, 401);
      return this.json({ user_id: acc.userId, username: acc.username, account_type: acc.accountType });
    }
    const sub = /\/([^/]+)\/subscribed_apps$/.exec(path);
    if (sub && (method === "POST" || method === "DELETE")) {
      const step = method === "POST" ? "subscribe" : "unsubscribe";
      const failed = record(step);
      if (failed) return failed;
      if (!auth || !this.tokens.has(auth)) return this.json({ error: { message: "bad", code: 190 } }, 401);
      if (method === "POST") this.subscribed.add(sub[1]);
      else this.subscribed.delete(sub[1]);
      return this.json({ success: true });
    }
    return this.json({ error: { message: "ruta desconocida" } }, 404);
  };
}
