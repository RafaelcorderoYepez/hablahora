import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { GOOGLE_SCOPES, parseKey } from "@hablahora/core";

/**
 * `state` del OAuth de Google: token firmado (HMAC-SHA256) que liga el consentimiento al negocio y al usuario que
 * lo inició, con un vencimiento corto y un nonce de un solo uso. Anti-CSRF: el callback solo acepta un `state`
 * que esta misma API firmó para la sesión que vuelve; un código ajeno o un `state` copiado no sirven.
 *
 * La clave de firma se deriva de INTEGRATIONS_KEY con una etiqueta (separación de dominios): la clave cruda solo
 * cifra tokens. Los nonces usados se recuerdan en memoria hasta que vencen (un proceso, como KeyedQueue); aun así
 * Google entrega cada código una sola vez.
 */

export const STATE_TTL_MS = 10 * 60_000;
const LABEL = "hablahora:google-oauth-state:v1";
const DEFAULT_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

export type StateFailure = "invalid_state" | "expired_state";

export class GoogleOAuthState {
  private readonly signKey: Buffer;
  private readonly used = new Map<string, number>();

  constructor(
    integrationsKey: string,
    private readonly clock: () => number = Date.now,
  ) {
    this.signKey = createHmac("sha256", parseKey(integrationsKey)).update(LABEL).digest();
  }

  /** Un `state` nuevo para (negocio, usuario). */
  issue(tenantId: string, userId: string): string {
    const payload = Buffer.from(JSON.stringify({ t: tenantId, u: userId, n: randomBytes(16).toString("base64url"), e: this.clock() + STATE_TTL_MS })).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  /**
   * Verifica firma (en tiempo constante), vencimiento, negocio, usuario y que no se haya usado antes.
   * Consume el nonce solo si todo es válido.
   */
  consume(state: string | undefined, expected: { tenantId: string; userId: string }): { ok: true } | { ok: false; reason: StateFailure } {
    const bad = { ok: false as const, reason: "invalid_state" as const };
    if (!state || state.length > 1024) return bad;
    const [payload, sig, extra] = state.split(".");
    if (!payload || !sig || extra !== undefined) return bad;
    const want = Buffer.from(this.sign(payload));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return bad;
    let data: { t?: unknown; u?: unknown; n?: unknown; e?: unknown };
    try {
      data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return bad;
    }
    if (typeof data.t !== "string" || typeof data.u !== "string" || typeof data.n !== "string" || typeof data.e !== "number") return bad;
    const now = this.clock();
    if (data.e <= now) return { ok: false, reason: "expired_state" };
    if (data.t !== expected.tenantId || data.u !== expected.userId) return bad;
    this.sweep(now);
    if (this.used.has(data.n)) return bad;
    this.used.set(data.n, data.e);
    return { ok: true };
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.signKey).update(payload).digest("base64url");
  }

  private sweep(now: number) {
    for (const [n, exp] of this.used) if (exp <= now) this.used.delete(n);
  }
}

/** La URL de la pantalla de consentimiento de Google. */
export function googleAuthUrl(o: { clientId: string; redirectUri: string; state: string; authUrl?: string }): string {
  const u = new URL(o.authUrl ?? DEFAULT_AUTH_URL);
  u.searchParams.set("client_id", o.clientId);
  u.searchParams.set("redirect_uri", o.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  // refresh token permanente; prompt=consent lo vuelve a entregar al reconectar
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("include_granted_scopes", "false");
  u.searchParams.set("state", o.state);
  return u.toString();
}
