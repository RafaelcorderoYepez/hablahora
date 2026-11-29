import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** Configuración de Google Calendar: las tres variables juntas o ninguna, clave de 32 bytes y URL de prueba solo fuera de lo desplegado. */

const BASE = {
  DATABASE_URL: "postgres://app@db/hablahora",
  AUTH_DATABASE_URL: "postgres://auth@db/hablahora",
  BETTER_AUTH_SECRET: "s".repeat(32),
  ANTHROPIC_API_KEY: "sk-ant-prueba",
};
const PROD = {
  ...BASE,
  NODE_ENV: "production",
  CONSOLE_URL: "https://app.hablahora.test",
  CHAT_PUBLIC_URL: "https://chat.hablahora.test",
  EMAIL_PROVIDER: "postmark",
  POSTMARK_SERVER_TOKEN: "pm-token",
  EMAIL_FROM: "HablaHora <no-reply@hablahora.test>",
};
const KEY = randomBytes(32).toString("base64");
const GOOGLE = { GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "GOCSPX-secreto", INTEGRATIONS_KEY: KEY };

const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe("Google Calendar: configuración", () => {
  it("sin ninguna variable, la función está apagada", () => {
    expect(loadConfig(BASE).google).toEqual({ enabled: false });
  });

  it("con las tres, queda activa y el redirect_uri sale del origen de la consola", () => {
    const g = loadConfig({ ...BASE, ...GOOGLE }).google;
    expect(g).toMatchObject({
      enabled: true,
      clientId: GOOGLE.GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE.GOOGLE_CLIENT_SECRET,
      key: KEY,
      redirectUri: "http://localhost:5174/api/merchant/integrations/google/callback",
    });
    const prod = loadConfig({ ...PROD, ...GOOGLE, CONSOLE_URL: "https://app.hablahora.test/consola/" }).google;
    expect(prod).toMatchObject({ enabled: true, redirectUri: "https://app.hablahora.test/api/merchant/integrations/google/callback" });
  });

  it("todo o nada: un juego parcial es un error que nombra lo que falta", () => {
    expect(problems({ ...BASE, GOOGLE_CLIENT_ID: "x" })).toEqual(["Google Calendar necesita las tres variables juntas: falta GOOGLE_CLIENT_SECRET, INTEGRATIONS_KEY"]);
    expect(problems({ ...BASE, ...GOOGLE, GOOGLE_CLIENT_SECRET: "" })).toEqual(["Google Calendar necesita las tres variables juntas: falta GOOGLE_CLIENT_SECRET"]);
    expect(problems({ ...BASE, GOOGLE_CLIENT_SECRET: "x", INTEGRATIONS_KEY: KEY })).toEqual(["Google Calendar necesita las tres variables juntas: falta GOOGLE_CLIENT_ID"]);
    // la clave sola ya no es un Google a medias: activa WhatsApp por sitio (cifra el token y los secretos de cada conexión)
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY })).toEqual([]);
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY }).google).toEqual({ enabled: false });
  });

  it("la clave debe ser de exactamente 32 bytes en base64", () => {
    for (const bad of [randomBytes(16).toString("base64"), randomBytes(33).toString("base64"), "no es base64 !!", "a".repeat(10)]) {
      expect(problems({ ...BASE, ...GOOGLE, INTEGRATIONS_KEY: bad })).toEqual(["INTEGRATIONS_KEY debe ser 32 bytes en base64 (openssl rand -base64 32)"]);
    }
  });

  it("los mensajes de error nunca repiten el secreto ni la clave", () => {
    const text = JSON.stringify(problems({ ...BASE, ...GOOGLE, INTEGRATIONS_KEY: "corta", GOOGLE_API_BASE: "https://x.test" }));
    const prodText = JSON.stringify(problems({ ...PROD, ...GOOGLE, GOOGLE_TOKEN_URL: "https://otro.test/token" }));
    for (const t of [text, prodText]) {
      expect(t).not.toContain(GOOGLE.GOOGLE_CLIENT_SECRET);
      expect(t).not.toContain(KEY);
    }
  });

  it("las URL de Google se sobrescriben en desarrollo y llegan a la configuración", () => {
    const g = loadConfig({
      ...BASE,
      ...GOOGLE,
      GOOGLE_API_BASE: "http://localhost:9999/calendar/v3",
      GOOGLE_TOKEN_URL: "http://localhost:9999/token",
      GOOGLE_AUTH_URL: "http://localhost:9999/auth",
      GOOGLE_REVOKE_URL: "http://localhost:9999/revoke",
    }).google;
    expect(g).toMatchObject({ apiBase: "http://localhost:9999/calendar/v3", tokenUrl: "http://localhost:9999/token", authUrl: "http://localhost:9999/auth", revokeUrl: "http://localhost:9999/revoke" });
  });

  it("las URL de Google no se permiten en un entorno desplegado, sea cual sea la señal", () => {
    for (const name of ["GOOGLE_API_BASE", "GOOGLE_TOKEN_URL", "GOOGLE_AUTH_URL", "GOOGLE_REVOKE_URL"]) {
      const msg = problems({ ...PROD, ...GOOGLE, [name]: "https://otro.test/x" });
      expect(msg).toHaveLength(1);
      expect(msg[0]).toContain(name);
      expect(msg[0]).toContain("NODE_ENV=production");
    }
    // staging con otro NODE_ENV: basta una URL que no es localhost o un SENTRY_ENVIRONMENT desplegado
    expect(problems({ ...BASE, ...GOOGLE, GOOGLE_API_BASE: "https://otro.test/x", CONSOLE_URL: "https://staging.hablahora.test", CHAT_PUBLIC_URL: "http://localhost:5173" })[0]).toContain("CONSOLE_URL no apunta a localhost");
    expect(problems({ ...BASE, ...GOOGLE, GOOGLE_TOKEN_URL: "https://otro.test/x", SENTRY_ENVIRONMENT: "staging" })[0]).toContain("SENTRY_ENVIRONMENT=staging");
  });

  it("CALENDAR_TICK_MS: se valida, llega a la configuración y no se permite en un entorno desplegado", () => {
    expect(loadConfig({ ...BASE, ...GOOGLE, CALENDAR_TICK_MS: "2000" }).google).toMatchObject({ tickMs: 2000 });
    expect(loadConfig({ ...BASE, ...GOOGLE }).google).toMatchObject({ tickMs: undefined });
    expect(problems({ ...BASE, ...GOOGLE, CALENDAR_TICK_MS: "10" })).toHaveLength(1);
    const msg = problems({ ...PROD, ...GOOGLE, CALENDAR_TICK_MS: "2000" });
    expect(msg).toHaveLength(1);
    expect(msg[0]).toContain("CALENDAR_TICK_MS");
    expect(problems({ ...BASE, ...GOOGLE, CALENDAR_TICK_MS: "2000", SENTRY_ENVIRONMENT: "staging" })[0]).toContain("CALENDAR_TICK_MS");
  });

  it("una URL de Google mal formada es un error", () => {
    expect(problems({ ...BASE, ...GOOGLE, GOOGLE_API_BASE: "no-es-url" })[0]).toContain("GOOGLE_API_BASE");
  });

  it("en producción la función completa funciona sin sobrescrituras", () => {
    expect(loadConfig({ ...PROD, ...GOOGLE }).google.enabled).toBe(true);
  });
});
