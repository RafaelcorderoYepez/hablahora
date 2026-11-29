import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseKey } from "@hablahora/core";

/**
 * `state` del inicio de sesión de Meta (Instagram y Facebook Login de Messenger, cada uno con su dominio): token firmado (HMAC-SHA256) que liga el consentimiento al negocio,
 * al usuario que lo inició y al SITIO que se está conectando, con un vencimiento corto y un nonce de un solo uso.
 * Misma construcción que el de Google (`google-oauth.ts`), con otra etiqueta de dominio: un `state` de Google no
 * sirve aquí ni al revés. Los nonces usados se recuerdan en memoria hasta que vencen (un proceso, como KeyedQueue).
 */

export const META_STATE_TTL_MS = 10 * 60_000;
/** Una etiqueta de dominio por producto de Meta: un `state` de Instagram no sirve en el callback de Messenger ni al revés. */
const LABELS = {
  instagram: "hablahora:meta-oauth-state:v1",
  messenger: "hablahora:meta-oauth-state:messenger:v1",
} as const;
export type MetaStateDomain = keyof typeof LABELS;

export type MetaStateFailure = "invalid_state" | "expired_state";

export class MetaOAuthState {
  private readonly signKey: Buffer;
  private readonly used = new Map<string, number>();

  constructor(
    integrationsKey: string,
    private readonly clock: () => number = Date.now,
    domain: MetaStateDomain = "instagram",
  ) {
    this.signKey = createHmac("sha256", parseKey(integrationsKey)).update(LABELS[domain]).digest();
  }

  /** Un `state` nuevo para (negocio, usuario, sitio). */
  issue(tenantId: string, userId: string, locationId: string): string {
    const payload = Buffer.from(
      JSON.stringify({ t: tenantId, u: userId, l: locationId, n: randomBytes(16).toString("base64url"), e: this.clock() + META_STATE_TTL_MS }),
    ).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  /**
   * Verifica firma (en tiempo constante), vencimiento, negocio, usuario, sitio (si se indica) y que no se haya usado
   * antes; devuelve el sitio al que se ligó. Consume el nonce solo si todo es válido.
   */
  consume(
    state: string | undefined,
    expected: { tenantId: string; userId: string; locationId?: string },
  ): { ok: true; locationId: string } | { ok: false; reason: MetaStateFailure } {
    const bad = { ok: false as const, reason: "invalid_state" as const };
    if (!state || state.length > 1024) return bad;
    const [payload, sig, extra] = state.split(".");
    if (!payload || !sig || extra !== undefined) return bad;
    const want = Buffer.from(this.sign(payload));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return bad;
    let data: { t?: unknown; u?: unknown; l?: unknown; n?: unknown; e?: unknown };
    try {
      data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return bad;
    }
    if (typeof data.t !== "string" || typeof data.u !== "string" || typeof data.l !== "string" || typeof data.n !== "string" || typeof data.e !== "number") return bad;
    const now = this.clock();
    if (data.e <= now) return { ok: false, reason: "expired_state" };
    if (data.t !== expected.tenantId || data.u !== expected.userId) return bad;
    if (expected.locationId !== undefined && data.l !== expected.locationId) return bad;
    this.sweep(now);
    if (this.used.has(data.n)) return bad;
    this.used.set(data.n, data.e);
    return { ok: true, locationId: data.l };
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.signKey).update(payload).digest("base64url");
  }

  private sweep(now: number) {
    for (const [n, exp] of this.used) if (exp <= now) this.used.delete(n);
  }
}
