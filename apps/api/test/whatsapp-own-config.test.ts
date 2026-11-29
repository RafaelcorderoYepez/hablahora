import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** WhatsApp por sitio: existe con INTEGRATIONS_KEY; su base de la Graph API solo se cambia fuera de lo desplegado. */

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

const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe("WhatsApp por sitio: configuración", () => {
  it("sin INTEGRATIONS_KEY no existe (y el camino global WA_* no cambia)", () => {
    expect(loadConfig(BASE).whatsappOwn).toBeNull();
    const wa = loadConfig({ ...BASE, WA_APP_SECRET: "s", WA_VERIFY_TOKEN: "v", WA_ACCESS_TOKEN: "t" });
    expect(wa.whatsappOwn).toBeNull();
    expect(wa.whatsapp).toMatchObject({ appSecret: "s", verifyToken: "v", accessToken: "t" });
  });

  it("con INTEGRATIONS_KEY existe, con la versión de META_GRAPH_VERSION y la base oficial por defecto", () => {
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY }).whatsappOwn).toEqual({ key: KEY, graphVersion: "v23.0", graphBase: "https://graph.facebook.com" });
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY, META_GRAPH_VERSION: "v24.1" }).whatsappOwn?.graphVersion).toBe("v24.1");
  });

  it("la clave sola es una configuración válida (no es un Google a medias); con Google a medias sí hay problema", () => {
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY })).toEqual([]);
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY }).google).toEqual({ enabled: false });
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY, GOOGLE_CLIENT_ID: "x" })).toEqual([expect.stringContaining("falta GOOGLE_CLIENT_SECRET")]);
  });

  it("una clave mal formada no la activa (el problema ya lo reporta INTEGRATIONS_KEY)", () => {
    expect(problems({ ...BASE, INTEGRATIONS_KEY: "corta" })).toEqual([expect.stringContaining("INTEGRATIONS_KEY")]);
  });

  it("META_WA_API_BASE fuera de lo desplegado vale una base de prueba (sin barra final) y debe ser una URL", () => {
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY, META_WA_API_BASE: "http://127.0.0.1:4322/" }).whatsappOwn?.graphBase).toBe("http://127.0.0.1:4322");
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY, META_WA_API_BASE: "no-es-url" })).toEqual([expect.stringContaining("META_WA_API_BASE")]);
  });

  it("en un entorno desplegado solo vale la base oficial, por cualquier señal de despliegue", () => {
    for (const bad of ["https://meta.falso.test", "http://127.0.0.1:9999", "https://graph.instagram.com", "https://www.facebook.com"]) {
      expect(problems({ ...PROD, INTEGRATIONS_KEY: KEY, META_WA_API_BASE: bad }), bad).toEqual([
        expect.stringMatching(/META_WA_API_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/),
      ]);
    }
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY, CONSOLE_URL: "https://app.hablahora.test", META_WA_API_BASE: "http://127.0.0.1:9999" })).toEqual([
      expect.stringContaining("CONSOLE_URL no apunta a localhost"),
    ]);
    expect(problems({ ...BASE, INTEGRATIONS_KEY: KEY, SENTRY_ENVIRONMENT: "staging", META_WA_API_BASE: "http://127.0.0.1:9999" })).toEqual([
      expect.stringContaining("SENTRY_ENVIRONMENT=staging"),
    ]);
    expect(loadConfig({ ...PROD, INTEGRATIONS_KEY: KEY, META_WA_API_BASE: "https://graph.facebook.com/" }).whatsappOwn?.graphBase).toBe("https://graph.facebook.com");
    expect(loadConfig({ ...PROD, INTEGRATIONS_KEY: KEY }).whatsappOwn?.graphBase).toBe("https://graph.facebook.com");
  });

  it("WHATSAPP_TICK_MS: entre 500 y 600000 y solo fuera de un entorno desplegado", () => {
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY, WHATSAPP_TICK_MS: "2000" }).whatsappOwn?.tickMs).toBe(2000);
    expect(loadConfig({ ...BASE, INTEGRATIONS_KEY: KEY }).whatsappOwn?.tickMs).toBeUndefined();
    expect(problems({ ...BASE, WHATSAPP_TICK_MS: "100" }).length).toBeGreaterThan(0);
    expect(problems({ ...BASE, WHATSAPP_TICK_MS: "700000" }).length).toBeGreaterThan(0);
    expect(problems({ ...PROD, INTEGRATIONS_KEY: KEY, WHATSAPP_TICK_MS: "2000" })).toEqual([expect.stringContaining("WHATSAPP_TICK_MS no se permite")]);
    expect(problems({ ...PROD, INTEGRATIONS_KEY: KEY })).toEqual([]);
  });
});
