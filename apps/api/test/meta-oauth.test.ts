import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { META_STATE_TTL_MS, MetaOAuthState } from "../src/meta-oauth.js";
import { GoogleOAuthState } from "../src/google-oauth.js";

/** El `state` firmado del inicio de sesión de Instagram: ligado a negocio, usuario y sitio; de un solo uso; 10 minutos. */

const KEY = randomBytes(32).toString("base64");
const T = "a0000000-0000-4000-8000-000000000001";
const U = "user-1";
const L = "b0000000-0000-4000-8000-000000000001";

describe("MetaOAuthState", () => {
  it("se verifica una vez para el mismo negocio y usuario y devuelve el sitio ligado", () => {
    const s = new MetaOAuthState(KEY);
    const st = s.issue(T, U, L);
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: true, locationId: L });
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "invalid_state" });
  });

  it("no sirve para otro negocio, otro usuario ni otro sitio, y un intento fallido no lo consume", () => {
    const s = new MetaOAuthState(KEY);
    const st = s.issue(T, U, L);
    expect(s.consume(st, { tenantId: "otro", userId: U })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: "otro" })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: U, locationId: "otro-sitio" })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: U, locationId: L })).toEqual({ ok: true, locationId: L });
  });

  it("vence a los 10 minutos", () => {
    let now = 1_000_000;
    const s = new MetaOAuthState(KEY, () => now);
    const st = s.issue(T, U, L);
    now += META_STATE_TTL_MS - 1;
    expect(new MetaOAuthState(KEY, () => now).consume(st, { tenantId: T, userId: U })).toMatchObject({ ok: true });
    const st2 = s.issue(T, U, L);
    now += META_STATE_TTL_MS + 1;
    expect(s.consume(st2, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "expired_state" });
  });

  it("rechaza lo alterado (incluido el sitio dentro del payload), lo mal formado y lo firmado con otra clave", () => {
    const s = new MetaOAuthState(KEY);
    const st = s.issue(T, U, L);
    const [payload, sig] = st.split(".");
    const flip = (x: string) => x.slice(0, -2) + (x.endsWith("AA") ? "BB" : "AA");
    const swapped = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), l: "sitio-ajeno" })).toString("base64url");
    const forged = Buffer.from(JSON.stringify({ t: T, u: "atacante", l: L, n: "n", e: Date.now() + 1e6 })).toString("base64url");
    for (const bad of [
      undefined,
      "",
      "basura",
      "a.b.c",
      `${payload}.`,
      `${flip(payload)}.${sig}`,
      `${payload}.${flip(sig)}`,
      `${swapped}.${sig}`, // el sitio cambiado con la firma original
      `${forged}.${createHmac("sha256", "x").update(forged).digest("base64url")}`,
      `${payload}.${sig}.extra`,
      "x".repeat(2000),
      new MetaOAuthState(randomBytes(32).toString("base64")).issue(T, U, L),
    ]) {
      expect(s.consume(bad, { tenantId: T, userId: U }), String(bad).slice(0, 30)).toEqual({ ok: false, reason: "invalid_state" });
    }
  });

  it("un state sin sitio (el de Google) no sirve aquí ni al revés: otra etiqueta de dominio", () => {
    const g = new GoogleOAuthState(KEY);
    const m = new MetaOAuthState(KEY);
    expect(m.consume(g.issue(T, U), { tenantId: T, userId: U })).toMatchObject({ ok: false });
    expect(g.consume(m.issue(T, U, L), { tenantId: T, userId: U })).toMatchObject({ ok: false });
  });

  it("cada state lleva un nonce distinto", () => {
    const s = new MetaOAuthState(KEY);
    expect(s.issue(T, U, L)).not.toBe(s.issue(T, U, L));
  });

  it("el state de Instagram no sirve en Messenger ni al revés (cada producto firma con su dominio), aunque sea el mismo negocio, usuario y sitio", () => {
    const ig = new MetaOAuthState(KEY);
    const msgr = new MetaOAuthState(KEY, undefined, "messenger");
    expect(msgr.consume(ig.issue(T, U, L), { tenantId: T, userId: U })).toEqual({ ok: false, reason: "invalid_state" });
    expect(ig.consume(msgr.issue(T, U, L), { tenantId: T, userId: U })).toEqual({ ok: false, reason: "invalid_state" });
    // y cada uno sí acepta el suyo, una sola vez
    const own = msgr.issue(T, U, L);
    expect(msgr.consume(own, { tenantId: T, userId: U })).toEqual({ ok: true, locationId: L });
    expect(msgr.consume(own, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "invalid_state" });
  });

  it("el state de Messenger se comporta igual: alterado, de otro usuario, otro negocio, otro sitio y vencido", () => {
    let now = 5_000_000;
    const s = new MetaOAuthState(KEY, () => now, "messenger");
    const st = s.issue(T, U, L);
    expect(s.consume(st, { tenantId: T, userId: "otro" })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: "otro", userId: U })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st, { tenantId: T, userId: U, locationId: "otro-sitio" })).toMatchObject({ ok: false, reason: "invalid_state" });
    expect(s.consume(st.slice(0, -3) + "AAA", { tenantId: T, userId: U })).toMatchObject({ ok: false, reason: "invalid_state" });
    now += META_STATE_TTL_MS + 1;
    expect(s.consume(st, { tenantId: T, userId: U })).toEqual({ ok: false, reason: "expired_state" });
  });
});
