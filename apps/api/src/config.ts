import { META_FACEBOOK_WWW_BASE, META_GRAPH_FACEBOOK_BASE, META_OFFICIAL_WHATSAPP_BASES } from "@hablahora/core";
import { z } from "zod";
import { type Brand, loadBrand } from "./brand.js";

// Configuración de la API desde variables de entorno. Se valida todo al arrancar y,
// si algo falta o no sirve, la API no arranca y dice qué corregir (todo junto).

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const LLM_PROVIDERS = ["api_key", "suscripcion"] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1")
  .optional();

/** Obligatoria: el mismo mensaje si falta o si viene vacía. */
const required = (message: string) => z.string({ error: message }).min(1, message);

const url = (name: string) => z.string().url(`${name} debe ser una URL completa (p. ej. https://app.ejemplo.com)`);

const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  DATABASE_URL: required("Falta DATABASE_URL (rol app_user)"),
  AUTH_DATABASE_URL: required("Falta AUTH_DATABASE_URL (rol auth_user)"),

  BETTER_AUTH_SECRET: z
    .string({ error: "Falta BETTER_AUTH_SECRET (openssl rand -base64 32)" })
    .min(32, "BETTER_AUTH_SECRET debe tener al menos 32 caracteres (openssl rand -base64 32)"),
  BETTER_AUTH_URL: url("BETTER_AUTH_URL").optional(),
  CONSOLE_URL: url("CONSOLE_URL").default("http://localhost:5174"),
  CHAT_PUBLIC_URL: url("CHAT_PUBLIC_URL").default("http://localhost:5173"),
  TRUSTED_ORIGINS: z.string().optional(),

  // quién responde como agente: la API de Anthropic con clave (siempre en producción) o, solo
  // en desarrollo local, la suscripción de Claude del desarrollador (su sesión de Claude Code)
  LLM_PROVEEDOR: z.enum(LLM_PROVIDERS, { message: `LLM_PROVEEDOR debe ser ${LLM_PROVIDERS.join(" o ")}` }).default("api_key"),
  // obligatoria con LLM_PROVEEDOR=api_key (se valida en loadConfig, junto con lo demás)
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().min(1).default("claude-sonnet-5-5"),
  // otro proveedor para los negocios de países donde Claude no está disponible (CLAUDE_UNSUPPORTED_COUNTRIES): sin
  // clave, esos negocios no tienen agente (nunca se usa Claude como respaldo)
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).regex(/^gemini-/, "GEMINI_MODEL debe empezar con gemini-").default("gemini-3.5-flash"),
  GEMINI_API_BASE: url("GEMINI_API_BASE").optional(),
  // marca de la instalación (ver brand.ts); sin ninguna queda la de HablaHora
  BRAND_NAME: z.string().optional(),
  BRAND_COLOR: z.string().optional(),
  BRAND_HIGHLIGHT: z.string().optional(),
  BRAND_DIR: z.string().optional(),
  CLAUDE_EFFORT: z
    .string()
    .optional()
    .transform((v) => v?.trim() || undefined)
    .pipe(z.enum(EFFORTS, { message: `CLAUDE_EFFORT debe ser ${EFFORTS.join(", ")}` }).optional()),

  CHAT_MAX_MESSAGES_PER_SESSION: z.coerce.number().int().min(1).default(60),
  CHAT_SESSIONS_PER_IP_PER_HOUR: z.coerce.number().int().min(1).default(20),

  // correo: "log" escribe los correos en el log (desarrollo); en producción, Postmark
  EMAIL_PROVIDER: z.enum(["log", "postmark"]).default("log"),
  POSTMARK_SERVER_TOKEN: z.string().optional(),
  EMAIL_FROM: z.string().optional(),

  // monitoreo de errores (Sentry); sin DSN, apagado
  SENTRY_DSN: z.string().url("SENTRY_DSN debe ser la URL que da Sentry").optional().or(z.literal("").transform(() => undefined)),
  SENTRY_ENVIRONMENT: z.string().optional(),

  // la API sirve también la consola y el chat (compilados), según el dominio de cada uno
  SERVE_STATIC: bool,
  // saltos de proxy delante de la API (el balanceador del hosting): para la IP real del cliente
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).optional(),

  // base de conocimiento: permite que los enlaces apunten a localhost, redes privadas y cualquier puerto
  // (SOLO desarrollo y tests; la API no arranca con ella en producción: es la defensa contra SSRF)
  KNOWLEDGE_ALLOW_PRIVATE_URLS: bool,

  // Google Calendar (espejo de reservas y bloqueos). Las tres juntas o ninguna; sin ellas la función no existe.
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // 32 bytes en base64 (openssl rand -base64 32): cifra los tokens de Google en reposo
  INTEGRATIONS_KEY: z.string().optional(),
  // URLs de Google sobrescribibles SOLO fuera de un entorno desplegado (tests y e2e con un Google falso)
  GOOGLE_API_BASE: url("GOOGLE_API_BASE").optional(),
  GOOGLE_TOKEN_URL: url("GOOGLE_TOKEN_URL").optional(),
  GOOGLE_AUTH_URL: url("GOOGLE_AUTH_URL").optional(),
  GOOGLE_REVOKE_URL: url("GOOGLE_REVOKE_URL").optional(),
  // cada cuántos ms corre el trabajo de Google Calendar (por defecto 60000); cambiarlo solo fuera de un entorno desplegado (e2e)
  CALENDAR_TICK_MS: z.coerce.number().int().min(500).max(600_000).optional(),
  // cada cuántos ms corre el trabajo de recordatorios de WhatsApp (por defecto 60000); cambiarlo solo fuera de un entorno desplegado (e2e)
  WHATSAPP_TICK_MS: z.coerce.number().int().min(500).max(600_000).optional(),

  // Instagram (Unified Login) y Messenger comparten la app de Meta. Secreto y token de verificación del webhook, más
  // INTEGRATIONS_KEY (los tokens por sitio van cifrados): todos o ninguno. META_APP_ID y META_IG_CONFIG_ID (la configuración
  // de Unified Login creada en el panel, solo dígitos, no es secreto) habilitan CONECTAR desde la consola.
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_VERIFY_TOKEN: z.string().optional(),
  META_IG_CONFIG_ID: z.string().regex(/^\d{1,32}$/, "META_IG_CONFIG_ID debe ser solo dígitos").optional(),
  // va dentro de la URL de la Graph API: solo "vNN.N"
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/, "META_GRAPH_VERSION debe verse como v23.0").default("v23.0"),
  // Instagram y Messenger: base de la Graph API de Facebook (por defecto graph.facebook.com). Fuera de un entorno
  // desplegado se puede apuntar a un Meta falso; desplegado solo vale la base oficial
  META_FB_API_BASE: url("META_FB_API_BASE").optional(),
  // Instagram y Messenger: base del diálogo de Facebook (por defecto www.facebook.com). Mismas reglas: solo la oficial desplegado
  META_FB_OAUTH_BASE: url("META_FB_OAUTH_BASE").optional(),

  // WhatsApp por sitio (cuenta propia de cada negocio): base de la Graph API de Facebook para validar el número y enviar
  // (por defecto graph.facebook.com). Fuera de un entorno desplegado se puede apuntar a un Meta falso; desplegado solo vale la oficial
  META_WA_API_BASE: url("META_WA_API_BASE").optional(),

  WA_APP_SECRET: z.string().optional(),
  WA_VERIFY_TOKEN: z.string().optional(),
  WA_ACCESS_TOKEN: z.string().optional(),
  WA_GRAPH_VERSION: z.string().default("v23.0"),
});

export interface Config {
  env: "development" | "production" | "test";
  production: boolean;
  port: number;
  databaseUrl: string;
  authDatabaseUrl: string;
  auth: { secret: string; baseURL: string; trustedOrigins: string[] };
  consoleURL: string;
  chatPublicURL: string;
  /** `suscripcion`: solo en desarrollo local, sin clave (el agente usa la sesión de Claude Code) */
  anthropic: { provider: LlmProvider; apiKey?: string; model: string; effort?: (typeof EFFORTS)[number] };
  /** marca de esta instalación (nombre, colores, logos) */
  brand: Brand;
  /** Gemini para los países sin Claude; `null` sin clave */
  gemini: { apiKey: string; model: string; apiBase?: string } | null;
  /** avisos para mostrar al arrancar (no impiden arrancar) */
  warnings: string[];
  chat: { maxMessagesPerSession: number; sessionsPerIpPerHour: number };
  email: { provider: "log" } | { provider: "postmark"; token: string; from: string };
  sentry: { dsn: string; environment: string } | null;
  serveStatic: boolean;
  trustProxy: number;
  /** base de conocimiento: `allowPrivateUrls` solo en desarrollo y tests (nunca en producción) */
  knowledge: { allowPrivateUrls: boolean };
  /** INTEGRATIONS_KEY validada, o null: sin ella no hay tokens por sitio en los canales de mensajería (WhatsApp usa el token global) */
  integrationsKey: string | null;
  whatsapp: { appSecret: string; verifyToken: string; accessToken: string; graphVersion: string } | null;
  /**
   * WhatsApp por sitio con la cuenta propia de cada negocio (webhook por conexión): existe si hay INTEGRATIONS_KEY (cifra el token,
   * el App Secret y el token de verificación de cada conexión); sin ella la función no existe y WhatsApp sigue con las variables WA_*.
   * La versión de la Graph API es META_GRAPH_VERSION.
   */
  whatsappOwn: { key: string; graphVersion: string; graphBase: string; tickMs?: number } | null;
  /** Messenger: se enciende junto con Instagram (mismo juego todo-o-nada de variables de Meta); null si no hay variables.
   *  Sus bases (graphBase, oauthBase) también las usa Instagram. */
  messenger: {
    appSecret: string;
    verifyToken: string;
    graphVersion: string;
    graphBase: string;
    key: string;
    /** Facebook Login (conectar páginas desde la consola) solo existe con META_APP_ID */
    appId: string | null;
    connectEnabled: boolean;
    /** la que hay que registrar en Facebook Login (URI de redireccionamiento de OAuth válidos): pasa por el origen de la consola */
    redirectUri: string;
    /** diálogo de Facebook Login; solo fuera de entornos desplegados */
    oauthBase?: string;
  } | null;
  /** Instagram: apagado (null) si no hay variables de Meta; la clave es INTEGRATIONS_KEY ya validada */
  instagram: {
    appId: string | null;
    appSecret: string;
    verifyToken: string;
    graphVersion: string;
    graphBase: string;
    key: string;
    /** Unified Login (conectar desde la consola) solo existe con META_APP_ID y META_IG_CONFIG_ID */
    connectEnabled: boolean;
    /** id de la configuración de Unified Login (config_id del diálogo) */
    configId: string | null;
    /** la que hay que registrar en el panel de Meta: pasa por el origen de la consola (y su proxy /api) */
    redirectUri: string;
    /** diálogo de Facebook; solo fuera de entornos desplegados */
    oauthBase?: string;
  } | null;
  /** Google Calendar: apagado si falta alguna de las tres variables (y entonces no hay nada más) */
  google: GoogleConfig;
}

export type GoogleConfig =
  | { enabled: false }
  | {
      enabled: true;
      clientId: string;
      clientSecret: string;
      /** INTEGRATIONS_KEY ya validada (base64 de 32 bytes) */
      key: string;
      /** la que hay que registrar en Google Cloud: pasa por el origen de la consola (y su proxy /api) */
      redirectUri: string;
      /** solo fuera de entornos desplegados */
      apiBase?: string;
      tokenUrl?: string;
      authUrl?: string;
      revokeUrl?: string;
      /** intervalo del trabajo de calendario; solo fuera de un entorno desplegado */
      tickMs?: number;
    };

export const GOOGLE_CALLBACK_PATH = "/api/merchant/integrations/google/callback";
export const INSTAGRAM_CALLBACK_PATH = "/api/merchant/integrations/instagram/callback";
export const MESSENGER_CALLBACK_PATH = "/api/merchant/integrations/messenger/callback";

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(`Configuración inválida:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** base64 estándar que decodifica a exactamente 32 bytes */
function isValidIntegrationsKey(v: string): boolean {
  const t = v.trim();
  return /^[A-Za-z0-9+/]+={0,2}$/.test(t) && Buffer.from(t, "base64").length === 32;
}

/** Las bases oficiales de la Graph API de Meta (las únicas que valen en un entorno desplegado): la lista del adaptador. */

const originOf = (u: string) => new URL(u).origin;
/** localhost, 127.0.0.1 o ::1 (cualquier puerto) */
const isLocalUrl = (u: string) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(u).hostname);
const hostOf = (u: string) => new URL(u).host;

/**
 * ¿Parece un entorno desplegado (staging o producción) y no la máquina del desarrollador? Los candados de
 * las opciones solo para desarrollo no dependen de NODE_ENV (un staging puede arrancar con otro valor):
 * basta una señal. Devuelve el motivo o null.
 */
function deployedReason(e: { NODE_ENV: string; CONSOLE_URL: string; CHAT_PUBLIC_URL: string; SENTRY_ENVIRONMENT?: string }): string | null {
  if (e.NODE_ENV === "production") return "NODE_ENV=production";
  if (!isLocalUrl(e.CONSOLE_URL)) return "CONSOLE_URL no apunta a localhost";
  if (!isLocalUrl(e.CHAT_PUBLIC_URL)) return "CHAT_PUBLIC_URL no apunta a localhost";
  const env = e.SENTRY_ENVIRONMENT?.trim().toLowerCase();
  if (env && !["development", "dev", "local", "test"].includes(env)) return `SENTRY_ENVIRONMENT=${e.SENTRY_ENVIRONMENT}`;
  return null;
}

/** Lee y valida la configuración; lanza ConfigError con todos los problemas juntos. */
export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  // las variables vacías cuentan como no definidas (así un .env con `CLAVE=` no rompe los valores por defecto)
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = Env.safeParse(cleaned);
  // la clave solo hace falta con la API (el valor por defecto): se avisa junto con lo demás
  const missingKey = cleaned.LLM_PROVEEDOR !== "suscripcion" && !cleaned.ANTHROPIC_API_KEY ? ["Falta ANTHROPIC_API_KEY"] : [];
  if (!parsed.success) throw new ConfigError([...parsed.error.issues.map((i) => i.message), ...missingKey]);
  const e = parsed.data;
  const production = e.NODE_ENV === "production";
  const problems: string[] = [...missingKey];
  const warnings: string[] = [];

  if (e.LLM_PROVEEDOR === "suscripcion") {
    // Regla de Anthropic: el login de claude.ai no se puede ofrecer en productos para terceros.
    // La suscripción del desarrollador es solo para sus pruebas locales.
    if (production) {
      problems.push(
        "LLM_PROVEEDOR=suscripcion no se permite en producción: Anthropic no permite usar el login de claude.ai en productos para terceros. Usa LLM_PROVEEDOR=api_key con ANTHROPIC_API_KEY",
      );
    }
    for (const [name, value] of [
      ["CONSOLE_URL", e.CONSOLE_URL],
      ["CHAT_PUBLIC_URL", e.CHAT_PUBLIC_URL],
    ] as const) {
      if (!isLocalUrl(value)) problems.push(`LLM_PROVEEDOR=suscripcion es solo para desarrollo local: ${name} debe apuntar a localhost`);
    }
    const sentryEnv = deployedReason({ ...e, NODE_ENV: "development", CONSOLE_URL: "http://localhost", CHAT_PUBLIC_URL: "http://localhost" });
    if (sentryEnv) problems.push(`LLM_PROVEEDOR=suscripcion es solo para desarrollo local: ${sentryEnv}`);
    if (e.ANTHROPIC_API_KEY) {
      warnings.push("ANTHROPIC_API_KEY está definida pero no se usa: el agente usa tu sesión de Claude Code (LLM_PROVEEDOR=suscripcion)");
    }
  }

  const allowPrivateUrls = e.KNOWLEDGE_ALLOW_PRIVATE_URLS ?? false;
  const deployed = deployedReason(e);
  if (allowPrivateUrls && deployed) {
    // abriría la red interna del servidor (metadatos del hosting, base de datos) a quien cargue un enlace
    problems.push(
      `KNOWLEDGE_ALLOW_PRIVATE_URLS=true no se permite en un entorno desplegado (${deployed}): dejaría que un enlace de la base de conocimiento lea la red interna del servidor. Quítala o ponla en false`,
    );
  }
  if (allowPrivateUrls && !deployed) {
    warnings.push("KNOWLEDGE_ALLOW_PRIVATE_URLS está activa: los enlaces de la base de conocimiento pueden apuntar a localhost y redes privadas (solo desarrollo)");
  }

  // Google Calendar: todo o nada
  const googleVars = [
    ["GOOGLE_CLIENT_ID", e.GOOGLE_CLIENT_ID],
    ["GOOGLE_CLIENT_SECRET", e.GOOGLE_CLIENT_SECRET],
    ["INTEGRATIONS_KEY", e.INTEGRATIONS_KEY],
  ] as const;
  const googleMissing = googleVars.filter(([, v]) => !v).map(([n]) => n);
  const googleEnabled = googleMissing.length === 0;
  // INTEGRATIONS_KEY también cifra los tokens de Instagram, Messenger y WhatsApp por sitio: sola ya no es un Google a medias
  // (activa WhatsApp por sitio). Solo es un problema si Google está a medias: una de sus dos variables sin las demás.
  if (!googleEnabled && (e.GOOGLE_CLIENT_ID || e.GOOGLE_CLIENT_SECRET)) {
    problems.push(`Google Calendar necesita las tres variables juntas: falta ${googleMissing.join(", ")}`);
  }
  if (e.INTEGRATIONS_KEY && !isValidIntegrationsKey(e.INTEGRATIONS_KEY)) {
    problems.push("INTEGRATIONS_KEY debe ser 32 bytes en base64 (openssl rand -base64 32)");
  }
  const googleOverrides = (
    [
      ["GOOGLE_API_BASE", e.GOOGLE_API_BASE],
      ["GOOGLE_TOKEN_URL", e.GOOGLE_TOKEN_URL],
      ["GOOGLE_AUTH_URL", e.GOOGLE_AUTH_URL],
      ["GOOGLE_REVOKE_URL", e.GOOGLE_REVOKE_URL],
    ] as const
  ).filter(([, v]) => v);
  if (googleOverrides.length && deployed) {
    // permitiría mandar los tokens y el secreto de Google a otro servidor
    problems.push(
      `${googleOverrides.map(([n]) => n).join(", ")} no se permite en un entorno desplegado (${deployed}): solo sirve para tests con un Google falso. Quítala`,
    );
  }

  if (e.GEMINI_API_BASE && deployed) {
    // mandaría la clave de Gemini y las conversaciones a otro servidor
    problems.push(`GEMINI_API_BASE no se permite en un entorno desplegado (${deployed}): solo sirve para tests con un Gemini falso. Quítala`);
  }
  if (e.LLM_PROVEEDOR === "suscripcion" && e.GEMINI_API_KEY) {
    warnings.push("GEMINI_API_KEY está definida: los negocios de países sin Claude (p. ej. Venezuela) responderán con Gemini");
  }

  if (e.WHATSAPP_TICK_MS !== undefined && deployed) {
    problems.push(`WHATSAPP_TICK_MS no se permite en un entorno desplegado (${deployed}): es solo para pruebas. Quítala`);
  }

  if (e.CALENDAR_TICK_MS !== undefined && deployed) {
    problems.push(`CALENDAR_TICK_MS no se permite en un entorno desplegado (${deployed}): es solo para pruebas. Quítala`);
  }

  // Instagram y Messenger: todo o nada (el secreto y el token del webhook, y la clave que cifra los tokens por sitio)
  const metaIntent = [e.META_APP_ID, e.META_APP_SECRET, e.META_VERIFY_TOKEN, e.META_IG_CONFIG_ID].some(Boolean);
  const metaMissing = (
    [
      ["META_APP_SECRET", e.META_APP_SECRET],
      ["META_VERIFY_TOKEN", e.META_VERIFY_TOKEN],
      ["INTEGRATIONS_KEY", e.INTEGRATIONS_KEY],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([n]) => n);
  if (metaIntent && metaMissing.length) {
    problems.push(`Instagram necesita META_APP_SECRET, META_VERIFY_TOKEN e INTEGRATIONS_KEY juntas: falta ${metaMissing.join(", ")}`);
  }
  if (metaIntent && e.META_IG_CONFIG_ID && !e.META_APP_ID) {
    problems.push("Conectar Instagram necesita META_APP_ID junto con META_IG_CONFIG_ID");
  }
  const fbBase = (e.META_FB_API_BASE ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
  if (e.META_FB_API_BASE && deployed && fbBase !== META_GRAPH_FACEBOOK_BASE) {
    // mandaría el token de la página y los mensajes de los clientes a otro servidor
    problems.push(
      `META_FB_API_BASE no se permite en un entorno desplegado (${deployed}) salvo ${META_GRAPH_FACEBOOK_BASE}: solo sirve para tests con un Meta falso. Quítala`,
    );
  }

  const waBase = (e.META_WA_API_BASE ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
  if (e.META_WA_API_BASE && deployed && !(META_OFFICIAL_WHATSAPP_BASES as readonly string[]).includes(waBase)) {
    // mandaría el token del número y los mensajes de los clientes a otro servidor
    problems.push(
      `META_WA_API_BASE no se permite en un entorno desplegado (${deployed}) salvo ${META_OFFICIAL_WHATSAPP_BASES.join(" o ")}: solo sirve para tests con un Meta falso. Quítala`,
    );
  }

  const fbOauthBase = e.META_FB_OAUTH_BASE?.replace(/\/+$/, "");
  if (fbOauthBase && deployed && fbOauthBase !== META_FACEBOOK_WWW_BASE) {
    // mandaría el código de autorización de Facebook y a la persona a otro servidor
    problems.push(
      `META_FB_OAUTH_BASE no se permite en un entorno desplegado (${deployed}) salvo ${META_FACEBOOK_WWW_BASE}: solo sirve para tests con un Facebook falso. Quítala`,
    );
  }

  const serveStatic = e.SERVE_STATIC ?? production;
  // en producción la API vive en el mismo dominio que la consola (cookies del mismo origen)
  const baseURL = e.BETTER_AUTH_URL ?? (production ? originOf(e.CONSOLE_URL) : `http://localhost:${e.PORT}`);

  if (production) {
    for (const [name, value] of [
      ["BETTER_AUTH_URL", baseURL],
      ["CONSOLE_URL", e.CONSOLE_URL],
      ["CHAT_PUBLIC_URL", e.CHAT_PUBLIC_URL],
    ] as const) {
      if (!value.startsWith("https://")) problems.push(`${name} debe usar https en producción`);
    }
    if (e.EMAIL_PROVIDER !== "postmark") problems.push("En producción EMAIL_PROVIDER debe ser postmark (los correos no pueden ir al log)");
    if (e.BETTER_AUTH_SECRET.startsWith("cambia-esto")) problems.push("BETTER_AUTH_SECRET sigue siendo el de ejemplo: genera uno con openssl rand -base64 32");
  }
  if (e.EMAIL_PROVIDER === "postmark") {
    if (!e.POSTMARK_SERVER_TOKEN) problems.push("Falta POSTMARK_SERVER_TOKEN (Server API token de Postmark)");
    if (!e.EMAIL_FROM) problems.push('Falta EMAIL_FROM (p. ej. "HablaHora <no-reply@ejemplo.com>")');
  }
  if (serveStatic && hostOf(e.CONSOLE_URL) === hostOf(e.CHAT_PUBLIC_URL)) {
    problems.push("CONSOLE_URL y CHAT_PUBLIC_URL deben tener dominios distintos (la API sirve una app en cada uno)");
  }
  const { brand, problems: brandProblems } = loadBrand(cleaned);
  problems.push(...brandProblems);
  if (problems.length) throw new ConfigError(problems);

  const trustedOrigins = [
    ...new Set([
      ...(e.TRUSTED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
      originOf(e.CONSOLE_URL),
      ...(production ? [] : [`http://localhost:${e.PORT}`]),
    ]),
  ];

  return {
    env: e.NODE_ENV,
    production,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    authDatabaseUrl: e.AUTH_DATABASE_URL,
    auth: { secret: e.BETTER_AUTH_SECRET, baseURL, trustedOrigins },
    consoleURL: e.CONSOLE_URL.replace(/\/+$/, ""),
    chatPublicURL: e.CHAT_PUBLIC_URL.replace(/\/+$/, ""),
    anthropic: {
      provider: e.LLM_PROVEEDOR,
      // con la suscripción la clave no viaja a ninguna parte
      apiKey: e.LLM_PROVEEDOR === "api_key" ? e.ANTHROPIC_API_KEY : undefined,
      model: e.CLAUDE_MODEL,
      effort: e.CLAUDE_EFFORT,
    },
    brand,
    gemini: e.GEMINI_API_KEY ? { apiKey: e.GEMINI_API_KEY, model: e.GEMINI_MODEL, apiBase: e.GEMINI_API_BASE?.replace(/\/+$/, "") } : null,
    warnings,
    chat: { maxMessagesPerSession: e.CHAT_MAX_MESSAGES_PER_SESSION, sessionsPerIpPerHour: e.CHAT_SESSIONS_PER_IP_PER_HOUR },
    email:
      e.EMAIL_PROVIDER === "postmark" ? { provider: "postmark", token: e.POSTMARK_SERVER_TOKEN!, from: e.EMAIL_FROM! } : { provider: "log" },
    sentry: e.SENTRY_DSN ? { dsn: e.SENTRY_DSN, environment: e.SENTRY_ENVIRONMENT ?? e.NODE_ENV } : null,
    serveStatic,
    // en producción hay un balanceador delante (un salto); en desarrollo, ninguno
    trustProxy: e.TRUST_PROXY ?? (production ? 1 : 0),
    knowledge: { allowPrivateUrls },
    google: googleEnabled
      ? {
          enabled: true,
          clientId: e.GOOGLE_CLIENT_ID!,
          clientSecret: e.GOOGLE_CLIENT_SECRET!,
          key: e.INTEGRATIONS_KEY!.trim(),
          redirectUri: `${originOf(e.CONSOLE_URL)}${GOOGLE_CALLBACK_PATH}`,
          apiBase: e.GOOGLE_API_BASE,
          tokenUrl: e.GOOGLE_TOKEN_URL,
          authUrl: e.GOOGLE_AUTH_URL,
          revokeUrl: e.GOOGLE_REVOKE_URL,
          tickMs: e.CALENDAR_TICK_MS,
        }
      : { enabled: false },
    integrationsKey: e.INTEGRATIONS_KEY && isValidIntegrationsKey(e.INTEGRATIONS_KEY) ? e.INTEGRATIONS_KEY.trim() : null,
    whatsappOwn:
      e.INTEGRATIONS_KEY && isValidIntegrationsKey(e.INTEGRATIONS_KEY)
        ? { key: e.INTEGRATIONS_KEY.trim(), graphVersion: e.META_GRAPH_VERSION, graphBase: waBase, ...(e.WHATSAPP_TICK_MS !== undefined ? { tickMs: e.WHATSAPP_TICK_MS } : {}) }
        : null,
    messenger:
      metaIntent && metaMissing.length === 0
        ? {
            appSecret: e.META_APP_SECRET!,
            verifyToken: e.META_VERIFY_TOKEN!,
            graphVersion: e.META_GRAPH_VERSION,
            graphBase: fbBase,
            key: e.INTEGRATIONS_KEY!.trim(),
            appId: e.META_APP_ID ?? null,
            connectEnabled: !!e.META_APP_ID,
            redirectUri: `${originOf(e.CONSOLE_URL)}${MESSENGER_CALLBACK_PATH}`,
            oauthBase: fbOauthBase,
          }
        : null,
    instagram:
      metaIntent && metaMissing.length === 0
        ? {
            appId: e.META_APP_ID ?? null,
            appSecret: e.META_APP_SECRET!,
            verifyToken: e.META_VERIFY_TOKEN!,
            graphVersion: e.META_GRAPH_VERSION,
            graphBase: fbBase,
            key: e.INTEGRATIONS_KEY!.trim(),
            connectEnabled: !!e.META_APP_ID && !!e.META_IG_CONFIG_ID,
            configId: e.META_IG_CONFIG_ID ?? null,
            redirectUri: `${originOf(e.CONSOLE_URL)}${INSTAGRAM_CALLBACK_PATH}`,
            oauthBase: fbOauthBase,
          }
        : null,
    whatsapp:
      e.WA_APP_SECRET && e.WA_VERIFY_TOKEN && e.WA_ACCESS_TOKEN
        ? { appSecret: e.WA_APP_SECRET, verifyToken: e.WA_VERIFY_TOKEN, accessToken: e.WA_ACCESS_TOKEN, graphVersion: e.WA_GRAPH_VERSION }
        : null,
  };
}
