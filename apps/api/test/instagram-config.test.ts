import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** Instagram (Unified Login): secreto, token de verificación e INTEGRATIONS_KEY juntos o ninguno; META_IG_CONFIG_ID habilita conectar; las bases de Facebook solo se cambian fuera de lo desplegado. */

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

  it("con secreto, token de verificación y clave, queda activo con la versión y la base de Facebook por defecto", () => {
    expect(loadConfig({ ...BASE, ...META }).instagram).toEqual({
      appId: null,
      appSecret: "meta-secreto",
      verifyToken: "verifica-me",
      graphVersion: "v23.0",
      graphBase: "https://graph.facebook.com",
      key: KEY,
      connectEnabled: false,
      configId: null,
      redirectUri: "http://localhost:5174/api/merchant/integrations/instagram/callback",
      oauthBase: undefined,
    });
  });

  it("conectar desde la consola exige META_APP_ID y META_IG_CONFIG_ID", () => {
    expect(loadConfig({ ...BASE, ...META }).instagram?.connectEnabled).toBe(false);
    expect(loadConfig({ ...BASE, ...META, META_APP_ID: "12345" }).instagram?.connectEnabled).toBe(false);
    const ig = loadConfig({ ...BASE, ...META, META_APP_ID: "12345", META_IG_CONFIG_ID: "987654321" }).instagram;
    expect(ig).toMatchObject({ connectEnabled: true, configId: "987654321", appId: "12345" });
    // la dirección a registrar en Meta pasa por el origen de la consola
    expect(ig?.redirectUri).toBe("http://localhost:5174/api/merchant/integrations/instagram/callback");
    expect(loadConfig({ ...PROD, ...META, META_APP_ID: "12345", META_IG_CONFIG_ID: "1" }).instagram?.redirectUri).toBe(
      "https://app.hablahora.test/api/merchant/integrations/instagram/callback",
    );
  });

  it("META_IG_CONFIG_ID son solo dígitos, va con el resto de META_* (todo o nada) y exige META_APP_ID", () => {
    for (const bad of ["abc", "12 34", "1234?x=1", "-1", "1".repeat(40)]) {
      expect(problems({ ...BASE, ...META, META_APP_ID: "1", META_IG_CONFIG_ID: bad }), bad).toEqual([expect.stringContaining("META_IG_CONFIG_ID")]);
    }
    expect(problems({ ...BASE, META_IG_CONFIG_ID: "123" })).toEqual([expect.stringMatching(/falta META_APP_SECRET, META_VERIFY_TOKEN, INTEGRATIONS_KEY/), expect.stringMatching(/META_APP_ID junto con META_IG_CONFIG_ID/)]);
    expect(problems({ ...BASE, ...META, META_IG_CONFIG_ID: "123" })).toEqual([expect.stringMatching(/META_APP_ID junto con META_IG_CONFIG_ID/)]);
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

  it("las variables propias del flujo antiguo de Instagram ya no existen (se ignoran, no cambian la base)", () => {
    const ig = loadConfig({ ...PROD, ...META, META_GRAPH_BASE: "https://meta.falso.test", META_OAUTH_BASE: "https://meta.falso.test", META_API_BASE: "https://meta.falso.test" }).instagram;
    expect(ig).toMatchObject({ graphBase: "https://graph.facebook.com" });
    expect(ig?.oauthBase).toBeUndefined();
  });

  describe("las bases de Facebook (las mismas de Messenger) en un entorno desplegado", () => {
    it("otra base se rechaza: mandaría el código, el secreto y los tokens a otro lado", () => {
      expect(problems({ ...PROD, ...META, META_FB_API_BASE: "https://meta.falso.test" })).toEqual([
        expect.stringMatching(/META_FB_API_BASE no se permite en un entorno desplegado \(NODE_ENV=production\)/),
      ]);
      expect(problems({ ...PROD, ...META, META_FB_OAUTH_BASE: "https://meta.falso.test" })).toEqual([
        expect.stringMatching(/META_FB_OAUTH_BASE no se permite en un entorno desplegado/),
      ]);
      expect(problems({ ...BASE, ...META, CONSOLE_URL: "https://app.hablahora.test", META_FB_API_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringMatching(/META_FB_API_BASE no se permite en un entorno desplegado \(CONSOLE_URL/),
      ]);
      expect(problems({ ...BASE, ...META, SENTRY_ENVIRONMENT: "staging", META_FB_OAUTH_BASE: "http://127.0.0.1:9999" })).toEqual([
        expect.stringMatching(/META_FB_OAUTH_BASE no se permite en un entorno desplegado \(SENTRY_ENVIRONMENT/),
      ]);
    });

    it("la base oficial sí vale, y en desarrollo también una falsa (la usan Instagram y Messenger)", () => {
      const prod = loadConfig({ ...PROD, ...META, META_FB_API_BASE: "https://graph.facebook.com", META_FB_OAUTH_BASE: "https://www.facebook.com/" });
      expect(prod.instagram).toMatchObject({ graphBase: "https://graph.facebook.com", oauthBase: "https://www.facebook.com" });
      const dev = loadConfig({ ...BASE, ...META, META_FB_API_BASE: "http://127.0.0.1:4322", META_FB_OAUTH_BASE: "http://127.0.0.1:4322/" });
      expect(dev.instagram).toMatchObject({ graphBase: "http://127.0.0.1:4322", oauthBase: "http://127.0.0.1:4322" });
      expect(dev.messenger).toMatchObject({ graphBase: "http://127.0.0.1:4322", oauthBase: "http://127.0.0.1:4322" });
    });

    it("deben ser URL", () => {
      expect(problems({ ...BASE, ...META, META_FB_API_BASE: "no-es-url" })).toEqual([expect.stringContaining("META_FB_API_BASE")]);
      expect(problems({ ...BASE, ...META, META_FB_OAUTH_BASE: "nada" })).toEqual([expect.stringContaining("META_FB_OAUTH_BASE")]);
    });
  });
});
