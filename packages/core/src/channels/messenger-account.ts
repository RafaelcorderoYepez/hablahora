import { META_FACEBOOK_WWW_BASE, META_GRAPH_FACEBOOK_BASE } from "./meta-bases.js";

/**
 * Cliente de Facebook Login para conectar páginas a Messenger. Hechos de la documentación de Meta (VERIFICAR CONTRA LA
 * DOCUMENTACIÓN VIGENTE DE META antes de pedir la revisión de la app):
 *
 * - Diálogo: `https://www.facebook.com/{version}/dialog/oauth?client_id&redirect_uri&state&response_type=code&scope=
 *   pages_show_list,pages_messaging,pages_manage_metadata,business_management`. La `redirect_uri` debe ser EXACTAMENTE una de las "URI de
 *   redireccionamiento de OAuth válidos" del producto Inicio de sesión con Facebook.
 * - Código a token de usuario: `GET https://graph.facebook.com/{version}/oauth/access_token?client_id&client_secret&
 *   redirect_uri&code` (solo servidor: lleva el secreto de la app).
 * - Token de usuario de larga duración: `GET .../oauth/access_token?grant_type=fb_exchange_token&client_id&client_secret&
 *   fb_exchange_token=<corto>`.
 * - Páginas de la persona: `GET .../me/accounts?fields=id,name,access_token&limit=100` con el token de usuario; cada una trae
 *   el token DE LA PÁGINA. Un token de página sacado de un token de usuario de larga duración no tiene vencimiento
 *   conocido (verificar): la conexión guarda `token_expires_at` NULL y no se renueva.
 * - Suscribir los webhooks de la página: `POST .../{page-id}/subscribed_apps` con `subscribed_fields=messages` y el token
 *   de la PÁGINA; darla de baja es `DELETE` a la misma ruta.
 *
 * El token de USUARIO nunca se guarda ni sale de aquí hacia una respuesta: solo se usa para listar las páginas. Nada de lo
 * que sale de este archivo lleva tokens o secretos: los errores solo traen el estado HTTP y el código de Meta. Nada se
 * escribe en logs.
 */

/**
 * `business_management` es necesario para que `me/accounts` incluya las páginas que pertenecen a un portafolio comercial
 * (verificado con Meta real en dic. 2026: sin él la lista llega vacía y la conexión vuelve con `no_pages`, aunque la persona
 * haya autorizado la página).
 */
export const FACEBOOK_SCOPES = ["pages_show_list", "pages_messaging", "pages_manage_metadata", "business_management"] as const;
/** Tope de páginas que se leen de una persona (en bloques de 100). */
export const FACEBOOK_MAX_PAGES = 200;
const PAGE_SIZE = 100;

export class FacebookPagesError extends Error {
  constructor(
    message: string,
    readonly info: { httpStatus: number; code?: number; transient: boolean; authProblem: boolean },
  ) {
    super(message);
    this.name = "FacebookPagesError";
  }
}

export interface FacebookPagesClientOptions {
  appId: string;
  appSecret: string;
  graphVersion?: string;
  /** diálogo de Facebook Login (por defecto www.facebook.com); solo tests */
  oauthBase?: string;
  /** Graph de Facebook (por defecto graph.facebook.com); solo tests */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Una página que la persona autorizó, con el token de ESA página. */
export interface FacebookPage {
  id: string;
  name: string;
  token: string;
}

const rec = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);

export class FacebookPagesClient {
  private readonly version: string;
  private readonly oauthBase: string;
  private readonly apiBase: string;
  private readonly timeoutMs: number;

  constructor(private o: FacebookPagesClientOptions) {
    this.version = o.graphVersion ?? "v23.0";
    this.oauthBase = (o.oauthBase ?? META_FACEBOOK_WWW_BASE).replace(/\/+$/, "");
    this.apiBase = (o.apiBase ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  /** El diálogo de Facebook Login. */
  authorizeUrl(a: { redirectUri: string; state: string }): string {
    const u = new URL(`${this.oauthBase}/${this.version}/dialog/oauth`);
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("redirect_uri", a.redirectUri);
    u.searchParams.set("state", a.state);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", FACEBOOK_SCOPES.join(","));
    return u.toString();
  }

  /** Código → token de usuario de corta duración. */
  async exchangeCode(code: string, redirectUri: string): Promise<{ shortToken: string }> {
    const u = new URL(`${this.apiBase}/${this.version}/oauth/access_token`);
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("client_secret", this.o.appSecret);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("code", code);
    return { shortToken: this.accessToken(await this.call(u.toString())) };
  }

  /** Token de usuario de corta → larga duración (así los tokens de página derivados no vencen, según Meta). */
  async longLivedToken(shortToken: string): Promise<{ userToken: string }> {
    const u = new URL(`${this.apiBase}/${this.version}/oauth/access_token`);
    u.searchParams.set("grant_type", "fb_exchange_token");
    u.searchParams.set("client_id", this.o.appId);
    u.searchParams.set("client_secret", this.o.appSecret);
    u.searchParams.set("fb_exchange_token", shortToken);
    return { userToken: this.accessToken(await this.call(u.toString())) };
  }

  /**
   * Las páginas que la persona autorizó, con el token de cada una. Pagina por cursor (nunca se sigue una URL que venga en
   * la respuesta) y se detiene en `FACEBOOK_MAX_PAGES` páginas o 5 peticiones. Descarta entradas sin id, nombre o token.
   */
  async listPages(userToken: string): Promise<FacebookPage[]> {
    const pages = new Map<string, FacebookPage>();
    let after: string | null = null;
    for (let request = 0; request < 5 && pages.size < FACEBOOK_MAX_PAGES; request++) {
      const u = new URL(`${this.apiBase}/${this.version}/me/accounts`);
      u.searchParams.set("fields", "id,name,access_token");
      u.searchParams.set("limit", String(PAGE_SIZE));
      if (after) u.searchParams.set("after", after);
      const json = rec(await this.call(u.toString(), { headers: { Authorization: `Bearer ${userToken}` } }));
      const data = Array.isArray(json?.data) ? json!.data : [];
      for (const raw of data) {
        const p = rec(raw);
        const id = typeof p?.id === "string" && /^\d{1,32}$/.test(p.id) ? p.id : null;
        const token = typeof p?.access_token === "string" && p.access_token ? p.access_token : null;
        if (!id || !token || pages.has(id) || pages.size >= FACEBOOK_MAX_PAGES) continue;
        pages.set(id, { id, name: typeof p?.name === "string" && p.name.trim() ? p.name.trim().slice(0, 100) : id, token });
      }
      const next = rec(json?.paging)?.next;
      const cursor = rec(rec(json?.paging)?.cursors)?.after;
      if (!next || typeof cursor !== "string" || !cursor || cursor === after || data.length === 0) break;
      after = cursor;
    }
    return [...pages.values()];
  }

  /** Suscribe los webhooks de mensajes de la página. Verificar contra la documentación vigente de Meta. */
  async subscribePage(pageId: string, pageToken: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(pageId)}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pageToken}` },
      body: new URLSearchParams({ subscribed_fields: "messages" }),
    });
  }

  /** Quita la suscripción (al desconectar o cambiar de página). Verificar contra la documentación vigente de Meta. */
  async unsubscribePage(pageId: string, pageToken: string): Promise<void> {
    await this.call(`${this.apiBase}/${this.version}/${encodeURIComponent(pageId)}/subscribed_apps`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${pageToken}` },
    });
  }

  private accessToken(json: unknown): string {
    const token = rec(json)?.access_token;
    if (typeof token !== "string" || !token) throw new FacebookPagesError("Facebook: respuesta sin token", { httpStatus: 200, transient: false, authProblem: true });
    return token;
  }

  private async call(url: string, init: { method?: string; headers?: Record<string, string>; body?: URLSearchParams } = {}): Promise<any> {
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs), redirect: "error" });
    } catch (err) {
      // la URL puede llevar el código o tokens: el mensaje solo trae el tipo de error
      throw new FacebookPagesError(`Facebook: sin respuesta (${err instanceof Error ? err.name : "error"})`, { httpStatus: 0, transient: true, authProblem: false });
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
    throw new FacebookPagesError(`Facebook ${res.status}${code !== undefined ? ` (${code})` : ""}`, { httpStatus: res.status, code, transient, authProblem });
  }
}
