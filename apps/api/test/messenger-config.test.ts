import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** Messenger comparte el juego todo-o-nada de variables de Meta con Instagram; su base de Graph solo se cambia fuera de lo desplegado. */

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
const META = { META_APP_SECRET: "meta-secreto", META_VERIFY_TOKEN: "verifica-me", INTEGRATIONS_KEY: KEY };

const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe("Messenger: configuración", () => {
  it("sin variables de Meta, apagado", () => {
    expect(loadConfig(BASE).messenger).toBeNull();
    expect(loadConfig({ ...BASE, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", INTEGRATIONS_KEY: KEY }).messenger).toBeNull();
  });

  it("con el juego de Meta queda activo junto con Instagram, con la base y la versión por defecto", () => {
    const cfg = loadConfig({ ...BASE, ...META });
    expect(cfg.messenger).toEqual({
      appSecret: "meta-secreto",
      verifyToken: "verifica-me",
      graphVersion: "v23.0",
      graphBase: "https://graph.facebook.com",
      key: KEY,
      appId: null,
      connectEnabled: false,
      redirectUri: "http://localhost:5174/api/merchant/integrations/messenger/callback",
      oauthBase: undefined,
    });
    expect(cfg.instagram).not.toBeNull();
  });

  it("la versión de Graph es la misma que la de Instagram (META_GRAPH_VERSION) y se valida igual", () => {
    expect(loadConfig({ ...BASE, ...META, META_GRAPH_VERSION: "v24.1" }).messenger?.graphVersion).toBe("v24.1");
    expect(problems({ ...BASE, ...META, META_GRAPH_VERSION: "v23" })).toEqual([expect.stringContaining("META_GRAPH_VERSION")]);
  });

  it("un juego parcial no arranca (el mismo problema que Instagram: no hay un juego aparte)", () => {
    expect(problems({ ...BASE, META_APP_SECRET: "x" })).toEqual([expect.stringMatching(/falta META_VERIFY_TOKEN, INTEGRATIONS_KEY/)]);
    expect(problems({ ...BASE, META_VERIFY_TOKEN: "x", INTEGRATIONS_KEY: KEY })).toEqual([expect.stringMatching(/falta META_APP_SECRET$/)]);
  });

  it("META_FB_API_BASE: fuera de lo desplegado vale una base de prueba (sin barra final)", () => {
    expect(loadConfig({ ...BASE, ...META, META_FB_API_BASE: "http://127.0.0.1:4322/" }).messenger?.graphBase).toBe("http://127.0.0.1:4322");
    // Instagram (Unified Login) usa la misma base de Facebook
    expect(loadConfig({ ...BASE, ...META, META_FB_API_BASE: "http://127.0.0.1:4322" }).instagram?.graphBase).toBe("http://127.0.0.1:4322");
  });

  it("META_FB_API_BASE debe ser una URL", () => {
    expect(problems({ ...BASE, ...META, META_FB_API_BASE: "no-es-url" })).toEqual([expect.stringContaining("META_FB_API_BASE")]);
  });

  describe("en un entorno desplegado", () => {
    it("otra base se rechaza (mandaría el token de la página y los mensajes a otro servidor), por cualquier señal de despliegue", () => {
      expect(problems({ ...PROD, ...META, META_FB_API_BASE: "https://meta.falso.test" })).toEqual([
        expect.stringMatching(/META_FB_API_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/),
      ]);
      expect(problems({ ...PROD, ...META, META_FB_API_BASE: "http://127.0.0.1:9999" })).toEqual([expect.stringMatching(/META_FB_API_BASE no se permite/)]);
      expect(problems({ ...PROD, ...META, META_FB_API_BASE: "https://graph.instagram.com" })).toEqual([expect.stringMatching(/META_FB_API_BASE no se permite/)]);
      expect(problems({ ...PROD, ...META, META_FB_API_BASE: "https://www.facebook.com" })).toEqual([expect.stringMatching(/META_FB_API_BASE no se permite/)]);
      expect(problems({ ...BASE, ...META, CONSOLE_URL: "https://app.hablahora.test", META_FB_API_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringContaining("CONSOLE_URL no apunta a localhost"),
      ]);
      expect(problems({ ...BASE, ...META, SENTRY_ENVIRONMENT: "staging", META_FB_API_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringContaining("SENTRY_ENVIRONMENT=staging"),
      ]);
    });

    it("la base oficial sí vale (con o sin barra final) y es la de por defecto", () => {
      expect(loadConfig({ ...PROD, ...META, META_FB_API_BASE: "https://graph.facebook.com/" }).messenger?.graphBase).toBe("https://graph.facebook.com");
      expect(loadConfig({ ...PROD, ...META }).messenger?.graphBase).toBe("https://graph.facebook.com");
    });
  });

  describe("conectar con Facebook Login", () => {
    it("solo con META_APP_ID: sin él el webhook funciona pero no se puede conectar desde la consola", () => {
      expect(loadConfig({ ...BASE, ...META }).messenger).toMatchObject({ appId: null, connectEnabled: false });
      expect(loadConfig({ ...BASE, ...META, META_APP_ID: "123" }).messenger).toMatchObject({ appId: "123", connectEnabled: true });
      // META_APP_ID solo (sin el resto del juego) sigue siendo un juego parcial
      expect(problems({ ...BASE, META_APP_ID: "123" })).toEqual([expect.stringMatching(/falta META_APP_SECRET, META_VERIFY_TOKEN, INTEGRATIONS_KEY/)]);
    });

    it("la URI de redirección sale del origen de la consola (se registra tal cual en Facebook Login)", () => {
      expect(loadConfig({ ...BASE, ...META, META_APP_ID: "1", CONSOLE_URL: "http://localhost:5174/" }).messenger?.redirectUri).toBe(
        "http://localhost:5174/api/merchant/integrations/messenger/callback",
      );
      expect(loadConfig({ ...PROD, ...META, META_APP_ID: "1" }).messenger?.redirectUri).toBe("https://app.hablahora.test/api/merchant/integrations/messenger/callback");
    });

    it("META_FB_OAUTH_BASE: fuera de lo desplegado vale una base de prueba (sin barra final) y debe ser una URL", () => {
      expect(loadConfig({ ...BASE, ...META, META_FB_OAUTH_BASE: "http://127.0.0.1:4322/" }).messenger?.oauthBase).toBe("http://127.0.0.1:4322");
      expect(problems({ ...BASE, ...META, META_FB_OAUTH_BASE: "no-es-url" })).toEqual([expect.stringContaining("META_FB_OAUTH_BASE")]);
    });

    it("en un entorno desplegado solo vale la base oficial del diálogo", () => {
      for (const bad of ["https://facebook.falso.test", "http://127.0.0.1:9999", "https://graph.facebook.com", "https://www.instagram.com"]) {
        expect(problems({ ...PROD, ...META, META_FB_OAUTH_BASE: bad }), bad).toEqual([expect.stringMatching(/META_FB_OAUTH_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/)]);
      }
      expect(problems({ ...BASE, ...META, SENTRY_ENVIRONMENT: "staging", META_FB_OAUTH_BASE: "http://127.0.0.1:9999" })).toEqual([expect.stringContaining("SENTRY_ENVIRONMENT=staging")]);
      expect(loadConfig({ ...PROD, ...META, META_FB_OAUTH_BASE: "https://www.facebook.com/" }).messenger?.oauthBase).toBe("https://www.facebook.com");
    });
  });
});
