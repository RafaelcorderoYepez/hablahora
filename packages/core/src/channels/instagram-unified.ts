import { META_FACEBOOK_WWW_BASE, META_GRAPH_FACEBOOK_BASE } from "./meta-bases.js";

/**
 * Cliente de Instagram con "inicio de sesión unificado" (Unified Login; las apps nuevas de Meta ya no ofrecen el
 * flujo antiguo de instagram.com). Hechos de la documentación de Meta (VERIFICAR CONTRA LA DOCUMENTACIÓN VIGENTE
 * antes de pedir la revisión de la app; lo que sigue sin comprobar con Meta real está marcado "SIN VERIFICAR"):
 *
 * - Diálogo: `https://www.facebook.com/{version}/dialog/oauth?client_id&config_id&redirect_uri&response_type=code&state`.
 *   SIN `scope`: los permisos (`instagram_basic`, `instagram_manage_messages`) salen de la configuración (`config_id`,
 *   no es secreto) creada en el panel de la app. La `redirect_uri` debe ser una de las registradas.
 * - Canje: `GET https://graph.facebook.com/{version}/oauth/access_token?client_id&client_secret&redirect_uri&code` con el
 *   id y el secreto de LA APP DE META. Devuelve un token de usuario del sistema que vence según la configuración (por
 *   defecto no vence). SIN VERIFICAR: el cuerpo exacto de la respuesta y si pide `redirect_uri` (se envía, como en
 *   Facebook Login); el análisis es tolerante: solo `access_token` es obligatorio y `expires_in` es opcional.
 * - Cuentas: `GET .../me/assigned_instagram_accounts?fields=id,username` con el token; un token cubre todas las cuentas.
 * - Suscripción por cuenta: `POST .../{ig-id}/subscribed_apps` con `subscribed_fields=messages`; la baja es `DELETE`.
 *
 * El token nunca sale de aquí hacia una respuesta. Los errores solo traen el estado HTTP y el código de Meta, nunca su
 * texto. Nada se escribe en logs.
 */

/** Tope de cuentas que se leen de una persona (en bloques de 100). */
export const INSTAGRAM_MAX_ACCOUNTS = 200;
const PAGE_SIZE = 100;

export class InstagramUnifiedError extends Error {
  constructor(
    message: string,
    readonly info: { httpStatus: number; code?: number; transient: boolean; authProblem: boolean },
  ) {
    super(message);
    this.name = "InstagramUnifiedError";
  }
}

export interface InstagramUnifiedClientOptions {
  /** id de la app de Meta (META_APP_ID) */
  appId: string;
  appSecret: string;
  /** id de la configuración de Unified Login (META_IG_CONFIG_ID, solo dígitos) */
  configId: string;
  graphVersion?: string;
  /** diálogo de Facebook (por defecto www.facebook.com); solo tests */
  oauthBase?: string;
  /** Graph de Facebook (por defecto graph.facebook.com); solo tests */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  clock?: () => Date;
}

/** Una cuenta de Instagram compartida por la persona; todas comparten el mismo token. */
export interface InstagramAssignedAccount {
  /** id de la cuenta profesional (el de `entry.id` en los webhooks) */
  id: string;
  username: string;
  token: string;
  /** vencimiento real del token si Meta lo informó; null = sin vencimiento conocido */
  tokenExpiresAt: Date | null;
}

const rec = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);

export class InstagramUnifiedClient {
  private readonly version: string;
  private readonly oauthBase: string;
  private readonly apiBase: string;
  private readonly timeoutMs: number;
  private readonly clock: () => Date;

  constructor(private o: InstagramUnifiedClientOptions) {
    this.version = o.graphVersion ?? "v23.0";
    this.oauthBase = (o.oauthBase ?? META_FACEBOOK_WWW_BASE).replace(/\/+$/, "");
    this.apiBase = (o.apiBase ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.clock = o.clock ?? (() => new Date());
  }

  /** El diálogo de Unified Login: con `config_id` y sin `scope`. */
  authorizeUrl(a: { redirectUri: string; state: string }): string {
    const u = new URL(`${this.oauthBase}/${this.version}/dialog/oauth`);
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("config_id", this.o.configId);
    u.searchParams.set("redirect_uri", a.redirectUri);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("state", a.state);
    return u.toString();
  }

  /** Código → token de usuario del sistema. `expires_in` ausente o 0 = sin vencimiento conocido (null). */
  async exchangeCode(code: string, redirectUri: string): Promise<{ token: string; expiresAt: Date | null }> {
    const u = new URL(`${this.apiBase}/${this.version}/oauth/access_token`);
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("client_secret", this.o.appSecret);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("code", code);
    const r = rec(await this.call(u.toString()));
    const token = typeof r?.access_token === "string" && r.access_token ? r.access_token : null;
    if (!token) throw new InstagramUnifiedError("Instagram: respuesta sin token", { httpStatus: 200, transient: false, authProblem: true });
    const ttl = typeof r?.expires_in === "number" ? r.expires_in : typeof r?.expires_in === "string" ? Number(r.expires_in) : 0;
    const expiresAt = Number.isFinite(ttl) && ttl > 0 ? new Date(this.clock().getTime() + ttl * 1000) : null;
    return { token, expiresAt };
  }

  /**
   * Las cuentas de Instagram que la persona compartió, con el token compartido. Pagina por cursor (nunca se sigue una URL
   * que venga en la respuesta) y se detiene en `INSTAGRAM_MAX_ACCOUNTS` cuentas o 5 peticiones. Descarta entradas sin id.
   */
  async assignedAccounts(token: string, expiresAt: Date | null = null): Promise<InstagramAssignedAccount[]> {
    const accounts = new Map<string, InstagramAssignedAccount>();
    let after: string | null = null;
    for (let request = 0; request < 5 && accounts.size < INSTAGRAM_MAX_ACCOUNTS; request++) {
      const u = new URL(`${this.apiBase}/${this.version}/me/assigned_instagram_accounts`);
      u.searchParams.set("fields", "id,username");
      u.searchParams.set("limit", String(PAGE_SIZE));
      if (after) u.searchParams.set("after", after);
      const json = rec(await this.call(u.toString(), { headers: { Authorization: `Bearer ${token}` } }));
      const data = Array.isArray(json?.data) ? json!.data : [];
      for (const raw of data) {
        const a = rec(raw);
        const id = typeof a?.id === "string" && /^\d{1,32}$/.test(a.id) ? a.id : null;
        if (!id || accounts.has(id) || accounts.size >= INSTAGRAM_MAX_ACCOUNTS) continue;
        const username = typeof a?.username === "string" && a.username.trim() ? a.username.trim().slice(0, 100) : id;
        accounts.set(id, { id, username, token, tokenExpiresAt: expiresAt });
      }
      const next = rec(json?.paging)?.next;
      const cursor = rec(rec(json?.paging)?.cursors)?.after;
      if (!next || typeof cursor !== "string" || !cursor || cursor === after || data.length === 0) break;
      after = cursor;
    }
    return [...accounts.values()];
  }

  /** Suscribe los webhooks de mensajes de la cuenta. SIN VERIFICAR contra Meta real (ruta, método y campos). */
  async subscribe(igId: string, token: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(igId)}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: new URLSearchParams({ subscribed_fields: "messages" }),
    });
  }

  /** Quita la suscripción (al desconectar o cambiar de cuenta). SIN VERIFICAR contra Meta real. */
  async unsubscribe(igId: string, token: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(igId)}/subscribed_apps`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  private async call(url: string, init: { method?: string; headers?: Record<string, string>; body?: URLSearchParams } = {}): Promise<any> {
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs), redirect: "error" });
    } catch (err) {
      // la URL puede llevar el código o el secreto: el mensaje solo trae el tipo de error
      throw new InstagramUnifiedError(`Instagram: sin respuesta (${err instanceof Error ? err.name : "error"})`, { httpStatus: 0, transient: true, authProblem: false });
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
    const code = typeof e?.code === "number" ? e.code : undefined;
    const transient = res.status === 429 || res.status >= 500 || (code !== undefined && [1, 2, 4, 17, 32, 613].includes(code));
    const authProblem = !transient && (res.status === 400 || res.status === 401 || res.status === 403 || code === 190 || code === 102);
    throw new InstagramUnifiedError(`Instagram ${res.status}${code !== undefined ? ` (${code})` : ""}`, { httpStatus: res.status, code, transient, authProblem });
  }
}
