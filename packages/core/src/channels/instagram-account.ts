/**
 * Cliente de la cuenta de Instagram (API de Instagram con inicio de sesión de Instagram, "Business Login").
 * Hechos verificados en la documentación de Meta (revisarlos antes de pedir la revisión de la app):
 *
 * - Autorizar: `https://www.instagram.com/oauth/authorize?client_id&redirect_uri&response_type=code&scope&state`,
 *   con los permisos `instagram_business_basic` e `instagram_business_manage_messages`. La `redirect_uri` debe ser
 *   EXACTAMENTE una de las registradas en el panel de la app.
 * - Código a token de corta duración (1 h): `POST https://api.instagram.com/oauth/access_token` (formulario con
 *   client_id, client_secret, grant_type=authorization_code, redirect_uri, code) → `{ access_token, user_id }`
 *   (o `{ data: [{ access_token, user_id }] }`).
 * - Corta a larga duración (60 días): `GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token&
 *   client_secret&access_token` (solo desde el servidor: lleva el secreto de la app).
 * - Renovar: `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token`. Solo si
 *   el token tiene 24 h o más y no ha vencido; el renovado vale 60 días más. Un token que no se renueva en 60 días muere.
 * - Datos de la cuenta: `GET https://graph.instagram.com/{version}/me?fields=user_id,username,account_type` (solo
 *   cuentas profesionales). `user_id` es el id que llega en `entry.id` de los webhooks.
 * - Suscribir los webhooks de la cuenta: `POST https://graph.instagram.com/{version}/{ig-user-id}/subscribed_apps` con
 *   `subscribed_fields=messages`. VERIFICAR CONTRA LA DOCUMENTACIÓN VIGENTE DE META (ruta, método y campos).
 *   La URL de devolución y los campos del webhook a nivel de app se configuran a mano en el panel de Meta.
 *
 * Nada de lo que sale de aquí lleva tokens ni secretos: los errores solo traen el estado HTTP y el código de Meta.
 */

export const INSTAGRAM_AUTHORIZE_BASE = "https://www.instagram.com";
export const INSTAGRAM_TOKEN_BASE = "https://api.instagram.com";
export const INSTAGRAM_API_BASE = "https://graph.instagram.com";
export const INSTAGRAM_SCOPES = ["instagram_business_basic", "instagram_business_manage_messages"] as const;
/** Los tokens de larga duración valen 60 días (si Meta no dice otra cosa). */
export const INSTAGRAM_TOKEN_DEFAULT_TTL_S = 60 * 24 * 3600;

export class InstagramAccountError extends Error {
  constructor(
    message: string,
    readonly info: { httpStatus: number; code?: number; transient: boolean; authProblem: boolean },
  ) {
    super(message);
    this.name = "InstagramAccountError";
  }
}

export interface InstagramAccountClientOptions {
  appId: string;
  appSecret: string;
  graphVersion?: string;
  /** autorización y canje del código (por defecto instagram.com y api.instagram.com); solo tests */
  oauthBase?: string;
  /** Graph de Instagram (por defecto graph.instagram.com); solo tests */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  clock?: () => Date;
}

export interface IssuedToken {
  token: string;
  /** vencimiento calculado con el reloj y `expires_in` */
  expiresAt: Date;
}

export interface InstagramProfile {
  /** id de la cuenta profesional (el de `entry.id` en los webhooks) */
  userId: string;
  username: string | null;
  accountType: string | null;
}

const rec = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
const idOf = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

export class InstagramAccountClient {
  private readonly version: string;
  private readonly oauthBase: string | null;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly clock: () => Date;

  constructor(private o: InstagramAccountClientOptions) {
    this.version = o.graphVersion ?? "v23.0";
    this.oauthBase = o.oauthBase ? o.oauthBase.replace(/\/+$/, "") : null;
    this.apiBase = (o.apiBase ?? INSTAGRAM_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.clock = o.clock ?? (() => new Date());
  }

  /** La pantalla de consentimiento de Instagram. */
  authorizeUrl(a: { redirectUri: string; state: string }): string {
    const u = new URL(`${this.oauthBase ?? INSTAGRAM_AUTHORIZE_BASE}/oauth/authorize`);
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("redirect_uri", a.redirectUri);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", INSTAGRAM_SCOPES.join(","));
    u.searchParams.set("state", a.state);
    return u.toString();
  }

  /** Código → token de corta duración (1 h) y el id de usuario que Meta devuelve con él. */
  async exchangeCode(code: string, redirectUri: string): Promise<{ shortToken: string; userId: string | null }> {
    const body = new URLSearchParams({
      client_id: this.o.appId,
      client_secret: this.o.appSecret,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code,
    });
    const json = await this.call(`${this.oauthBase ?? INSTAGRAM_TOKEN_BASE}/oauth/access_token`, { method: "POST", body });
    const r = rec(Array.isArray(json?.data) ? json.data[0] : json);
    const token = typeof r?.access_token === "string" ? r.access_token : null;
    if (!token) throw new InstagramAccountError("Instagram: respuesta sin token", { httpStatus: 200, transient: false, authProblem: true });
    return { shortToken: token, userId: idOf(r?.user_id) };
  }

  /** Corta → larga duración (60 días). Solo servidor: lleva el secreto de la app. */
  async longLived(shortToken: string): Promise<IssuedToken> {
    const u = new URL(`${this.apiBase}/access_token`);
    u.searchParams.set("grant_type", "ig_exchange_token");
    u.searchParams.set("client_secret", this.o.appSecret);
    u.searchParams.set("access_token", shortToken);
    return this.issued(await this.call(u.toString()));
  }

  /** Renueva un token de larga duración (24 h o más de antigüedad y sin vencer): 60 días más. */
  async refresh(token: string): Promise<IssuedToken> {
    const u = new URL(`${this.apiBase}/refresh_access_token`);
    u.searchParams.set("grant_type", "ig_refresh_token");
    u.searchParams.set("access_token", token);
    return this.issued(await this.call(u.toString()));
  }

  async me(token: string): Promise<InstagramProfile> {
    const u = new URL(`${this.apiBase}/${this.version}/me`);
    u.searchParams.set("fields", "user_id,username,account_type");
    const json = rec(await this.call(u.toString(), { headers: { Authorization: `Bearer ${token}` } }));
    const r = rec(Array.isArray(json?.data) ? json!.data[0] : json);
    const userId = idOf(r?.user_id) ?? idOf(r?.id);
    if (!userId) throw new InstagramAccountError("Instagram: la cuenta no devolvió su id", { httpStatus: 200, transient: false, authProblem: false });
    return {
      userId,
      username: typeof r?.username === "string" ? r.username.slice(0, 100) : null,
      accountType: typeof r?.account_type === "string" ? r.account_type : null,
    };
  }

  /** Suscribe los webhooks de mensajes de la cuenta. Verificar contra la documentación vigente de Meta. */
  async subscribe(igUserId: string, token: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(igUserId)}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: new URLSearchParams({ subscribed_fields: "messages" }),
    });
  }

  /** Quita la suscripción (al desconectar). Verificar contra la documentación vigente de Meta. */
  async unsubscribe(igUserId: string, token: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(igUserId)}/subscribed_apps`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  private issued(json: unknown): IssuedToken {
    const r = rec(json);
    const token = typeof r?.access_token === "string" ? r.access_token : null;
    if (!token) throw new InstagramAccountError("Instagram: respuesta sin token", { httpStatus: 200, transient: false, authProblem: true });
    const ttl = typeof r?.expires_in === "number" && r.expires_in > 0 ? r.expires_in : INSTAGRAM_TOKEN_DEFAULT_TTL_S;
    return { token, expiresAt: new Date(this.clock().getTime() + ttl * 1000) };
  }

  private async call(url: string, init: { method?: string; headers?: Record<string, string>; body?: URLSearchParams } = {}): Promise<any> {
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      // la URL puede llevar tokens: el mensaje solo trae el tipo de error
      throw new InstagramAccountError(`Instagram: sin respuesta (${err instanceof Error ? err.name : "error"})`, { httpStatus: 0, transient: true, authProblem: false });
    }
    const text = await res.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok) return parsed;
    const e = rec(rec(parsed)?.error);
    const code = typeof e?.code === "number" ? e.code : typeof rec(parsed)?.code === "number" ? rec(parsed)!.code : undefined;
    const msg = typeof e?.message === "string" ? e.message : typeof rec(parsed)?.error_message === "string" ? rec(parsed)!.error_message : "";
    const transient = res.status === 429 || res.status >= 500 || (code !== undefined && [1, 2, 4, 17, 32, 613].includes(code));
    const authProblem = !transient && (res.status === 400 || res.status === 401 || res.status === 403 || code === 190 || code === 102);
    throw new InstagramAccountError(`Instagram ${res.status}${code !== undefined ? ` (${code})` : ""}: ${msg.slice(0, 200)}`, {
      httpStatus: res.status,
      code,
      transient,
      authProblem,
    });
  }
}
