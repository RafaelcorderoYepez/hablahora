import { createHmac, randomBytes } from "node:crypto";
import { GOOGLE_SCOPES } from "@hablahora/core";
import { describe, expect, it } from "vitest";
import { googleAuthUrl, GoogleOAuthState, STATE_TTL_MS } from "../src/google-oauth.js";

/** El `state` firmado del OAuth de Google y la URL del consentimiento. */

const KEY = randomBytes(32).toString("base64");
const T = "a0000000-0000-4000-8000-000000000001";
const U = "user-1";

describe("GoogleOAuthState", () => {
  it("un state emitido se verifica una vez para el mismo negocio y usuario", () => {
    const s = new GoogleOAuthState(KEY);
    const st = s.issue(T, U);
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: true });
    // repetirlo no sirve
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "invalid_state" });
  });

  it("no sirve para otro negocio ni otro usuario, y un intento fallido no lo consume", () => {
    const s = new GoogleOAuthState(KEY);
    const st = s.issue(T, U);
    expect(s.consume(st, { tenantId: "otro", userId: U })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: "otro" })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: true });
  });

  it("vence a los 10 minutos", () => {
    let now = 1_000_000;
    const s = new GoogleOAuthState(KEY, () => now);
    const st = s.issue(T, U);
    now += STATE_TTL_MS - 1;
    expect(new GoogleOAuthState(KEY, () => now).consume(st, { tenantId: T, userId: U })).toEqual({ ok: true });
    const st2 = s.issue(T, U);
    now += STATE_TTL_MS + 1;
    expect(s.consume(st2, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "expired_state" });
  });

  it("rechaza lo alterado, lo mal formado y lo firmado con otra clave", () => {
    const s = new GoogleOAuthState(KEY);
    const st = s.issue(T, U);
    const [payload, sig] = st.split(".");
    const flip = (x: string) => x.slice(0, -2) + (x.endsWith("AA") ? "BB" : "AA");
    const forged = Buffer.from(JSON.stringify({ t: T, u: "atacante", n: "n", e: Date.now() + 1e6 })).toString("base64url");
    for (const bad of [
      undefined,
      "",
      "basura",
      "a.b.c",
      `${payload}.`,
      `.${sig}`,
      `${payload}.${flip(sig)}`,
      `${flip(payload)}.${sig}`,
      `${forged}.${sig}`, // firma de otro contenido
      "x".repeat(2000),
      new GoogleOAuthState(randomBytes(32).toString("base64")).issue(T, U),
    ]) {
      expect(s.consume(bad, { tenantId: T, userId: U })).toMatchObject({ ok: false });
    }
    // y el legítimo sigue valiendo: nada de lo anterior lo gastó
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: true });
  });

  it("la clave de firma no es la clave de cifrado cruda", () => {
    const raw = Buffer.from(KEY, "base64");
    const st = new GoogleOAuthState(KEY).issue(T, U);
    const [payload, sig] = st.split(".");
    
    expect(createHmac("sha256", raw).update(payload).digest("base64url")).not.toBe(sig);
  });

  it("no acepta una clave que no sea de 32 bytes", () => {
    expect(() => new GoogleOAuthState("corta")).toThrow();
  });
});

describe("googleAuthUrl", () => {
  it("pide los alcances mínimos, acceso offline y consentimiento", () => {
    const u = new URL(googleAuthUrl({ clientId: "cid", redirectUri: "http://localhost:5174/api/merchant/integrations/google/callback", state: "st" }));
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = u.searchParams;
    expect(p.get("client_id")).toBe("cid");
    expect(p.get("redirect_uri")).toBe("http://localhost:5174/api/merchant/integrations/google/callback");
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")!.split(" ")).toEqual([...GOOGLE_SCOPES]);
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toBe("consent");
    expect(p.get("include_granted_scopes")).toBe("false");
    expect(p.get("state")).toBe("st");
    expect(p.get("client_secret")).toBeNull();
  });
});
