import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** Instagram: secreto, token de verificación e INTEGRATIONS_KEY juntos o ninguno; la base de la Graph API solo se cambia fuera de lo desplegado. */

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

describe("Instagram: configuración", () => {
  it("sin variables de Meta, apagado; con las de Google y su clave, también", () => {
    expect(loadConfig(BASE).instagram).toBeNull();
    const google = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csecret", INTEGRATIONS_KEY: KEY };
    expect(loadConfig({ ...BASE, ...google }).instagram).toBeNull();
    // y la clave compartida sirve a las dos funciones
    const both = loadConfig({ ...BASE, ...google, ...META });
    expect(both.instagram?.key).toBe(KEY);
    expect(both.google.enabled).toBe(true);
  });

  it("con secreto, token de verificación y clave, queda activo con la versión y la base por defecto", () => {
    expect(loadConfig({ ...BASE, ...META }).instagram).toEqual({
      appId: null,
      appSecret: "meta-secreto",
      verifyToken: "verifica-me",
      graphVersion: "v23.0",
      graphBase: "https://graph.instagram.com",
      key: KEY,
      connectEnabled: false,
      redirectUri: "http://localhost:5174/api/merchant/integrations/instagram/callback",
      oauthBase: undefined,
      apiBase: undefined,
    });
  });

  it("META_APP_ID es opcional para el webhook, pero sin él no se puede conectar desde la consola", () => {
    expect(loadConfig({ ...BASE, ...META }).instagram?.connectEnabled).toBe(false);
    const ig = loadConfig({ ...BASE, ...META, META_APP_ID: "12345" }).instagram;
    expect(ig?.connectEnabled).toBe(true);
    // la dirección a registrar en Meta pasa por el origen de la consola
    expect(ig?.redirectUri).toBe("http://localhost:5174/api/merchant/integrations/instagram/callback");
    expect(loadConfig({ ...PROD, ...META, META_APP_ID: "12345" }).instagram?.redirectUri).toBe(
      "https://app.hablahora.test/api/merchant/integrations/instagram/callback",
    );
  });

  it("META_APP_ID es opcional; versión y base se pueden fijar", () => {
    const ig = loadConfig({ ...BASE, ...META, META_APP_ID: "12345", META_GRAPH_VERSION: "v24.0", META_GRAPH_BASE: "https://graph.facebook.com/" }).instagram;
    expect(ig).toMatchObject({ appId: "12345", graphVersion: "v24.0", graphBase: "https://graph.facebook.com" });
  });

  it("un juego parcial no arranca y dice qué falta", () => {
    expect(problems({ ...BASE, META_APP_SECRET: "x" })).toEqual([expect.stringMatching(/Instagram.*falta META_VERIFY_TOKEN, INTEGRATIONS_KEY/)]);
    expect(problems({ ...BASE, META_VERIFY_TOKEN: "x", INTEGRATIONS_KEY: KEY })).toEqual([expect.stringMatching(/falta META_APP_SECRET$/)]);
    expect(problems({ ...BASE, META_APP_SECRET: "x", META_VERIFY_TOKEN: "y" })).toEqual([expect.stringMatching(/falta INTEGRATIONS_KEY$/)]);
    expect(problems({ ...BASE, META_APP_ID: "12345" })).toEqual([expect.stringMatching(/falta META_APP_SECRET, META_VERIFY_TOKEN, INTEGRATIONS_KEY/)]);
  });

  it("una INTEGRATIONS_KEY que no es de 32 bytes no vale", () => {
    expect(problems({ ...BASE, ...META, INTEGRATIONS_KEY: "corta" })).toEqual([expect.stringContaining("32 bytes")]);
  });

  it("META_GRAPH_VERSION debe verse como v23.0 (va dentro de la URL de la Graph API)", () => {
    for (const bad of ["23.0", "v23", "v23.0/../x", "v23.0?x=1", "latest"]) {
      expect(problems({ ...BASE, ...META, META_GRAPH_VERSION: bad }), bad).toEqual([expect.stringContaining("META_GRAPH_VERSION")]);
    }
    expect(loadConfig({ ...BASE, ...META, META_GRAPH_VERSION: "v24.1" }).instagram?.graphVersion).toBe("v24.1");
  });

  it("META_GRAPH_BASE debe ser una URL", () => {
    expect(problems({ ...BASE, ...META, META_GRAPH_BASE: "no-es-url" })).toEqual([expect.stringContaining("META_GRAPH_BASE")]);
  });

  describe("la base de la Graph API en un entorno desplegado", () => {
    it("otra base (un servidor falso, uno propio) se rechaza: mandaría los tokens a otro lado", () => {
      const p = problems({ ...PROD, ...META, META_GRAPH_BASE: "https://meta.falso.test" });
      expect(p).toEqual([expect.stringMatching(/META_GRAPH_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/)]);
      // también por las otras señales de despliegue
      expect(problems({ ...BASE, ...META, CONSOLE_URL: "https://app.hablahora.test", META_GRAPH_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringContaining("CONSOLE_URL no apunta a localhost"),
      ]);
      expect(problems({ ...BASE, ...META, SENTRY_ENVIRONMENT: "staging", META_GRAPH_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringContaining("SENTRY_ENVIRONMENT=staging"),
      ]);
    });

    it("las dos bases oficiales de Meta sí valen (Instagram con inicio de sesión de Instagram o de Facebook)", () => {
      expect(loadConfig({ ...PROD, ...META, META_GRAPH_BASE: "https://graph.facebook.com" }).instagram?.graphBase).toBe("https://graph.facebook.com");
      expect(loadConfig({ ...PROD, ...META }).instagram?.graphBase).toBe("https://graph.instagram.com");
    });

    it("fuera de lo desplegado, una base de prueba (Instagram falso) vale", () => {
      expect(loadConfig({ ...BASE, ...META, META_GRAPH_BASE: "http://127.0.0.1:4322" }).instagram?.graphBase).toBe("http://127.0.0.1:4322");
    });
  });

  describe("las bases del inicio de sesión de Instagram", () => {
    const FAKE = { META_OAUTH_BASE: "http://127.0.0.1:4323/", META_API_BASE: "http://127.0.0.1:4322" };

    it("fuera de lo desplegado se pueden apuntar a un Instagram falso", () => {
      const ig = loadConfig({ ...BASE, ...META, META_APP_ID: "1", ...FAKE }).instagram;
      expect(ig).toMatchObject({ oauthBase: "http://127.0.0.1:4323", apiBase: "http://127.0.0.1:4322" });
    });

    it("en un entorno desplegado se rechazan (mandarían el secreto, el código y los tokens a otro servidor)", () => {
      expect(problems({ ...PROD, ...META, META_APP_ID: "1", ...FAKE })).toEqual([
        expect.stringMatching(/META_OAUTH_BASE, META_API_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/),
      ]);
      expect(problems({ ...PROD, ...META, META_APP_ID: "1", META_API_BASE: "https://graph.instagram.com" })).toEqual([
        expect.stringMatching(/META_API_BASE no se permite/),
      ]);
      expect(problems({ ...BASE, ...META, SENTRY_ENVIRONMENT: "staging", META_OAUTH_BASE: "http://127.0.0.1:1" })).toEqual([
        expect.stringContaining("SENTRY_ENVIRONMENT=staging"),
      ]);
      expect(problems({ ...BASE, ...META, CONSOLE_URL: "https://app.hablahora.test", META_API_BASE: "http://127.0.0.1:1" })).toEqual([
        expect.stringContaining("CONSOLE_URL no apunta a localhost"),
      ]);
    });

    it("deben ser URL", () => {
      expect(problems({ ...BASE, ...META, META_OAUTH_BASE: "nada" })).toEqual([expect.stringContaining("META_OAUTH_BASE")]);
    });
  });
});
