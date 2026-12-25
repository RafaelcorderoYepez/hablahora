import Fastify, { type FastifyInstance, type FastifyLoggerOptions } from "fastify";
import {
  BackgroundTasks,
  type ChannelAdapter,
  type ChannelDelivery,
  type ChannelInbound,
  type BookingService,
  type EmailSender,
  type InboundProcessor,
  type KnowledgeService,
  type OrderService,
  type VehicleService,
  type EmailReminderService,
  type WebChatProcessor,
  type WhatsAppConnectionService,
  type WhatsAppReminderService,
  type WhatsAppSender,
} from "@hablahora/core";
import type pg from "pg";
import type { Auth } from "./auth.js";
import { authRoutes } from "./routes/auth.js";
import type { GoogleRoutesDeps } from "./routes/google.js";
import { instagramRoutes } from "./routes/instagram.js";
import { messengerRoutes } from "./routes/messenger.js";
import type { InstagramConnectDeps } from "./routes/instagram-connect.js";
import type { MessengerConnectDeps } from "./routes/messenger-connect.js";
import type { WhatsAppConnectDeps } from "./routes/whatsapp-connect.js";
import { merchantRoutes } from "./routes/merchant.js";
import { platformRoutes } from "./routes/platform.js";
import { webChatRoutes } from "./routes/web-chat.js";
import { whatsappRoutes } from "./routes/whatsapp.js";
import { whatsappConnectionWebhookRoutes } from "./routes/whatsapp-connection-webhook.js";
import { brandFile, brandPublic, type Brand, DEFAULT_BRAND } from "./brand.js";
import { securityHeaders, staticSites, type SecurityOptions, type StaticSite } from "./static.js";

export interface ServerOptions {
  /** Canal de WhatsApp: si no se indica, las rutas /webhook no existen. */
  whatsapp?: {
    processor: InboundProcessor;
    appSecret: string; // App Secret de la app de Meta (firma de webhooks)
    verifyToken: string; // el que configuras en el panel de Meta al suscribir el webhook
    /** estados de entrega de los avisos por plantilla (solo sitios sin conexión propia); sin él, los estados se ignoran */
    reminders?: Pick<WhatsAppReminderService, "applyStatusesForAccount">;
  };
  /**
   * WhatsApp por sitio (cuenta propia de cada negocio): si no se indica, el webhook /api/webhooks/whatsapp/:clave no existe.
   * Independiente del canal global de arriba: pueden convivir.
   */
  whatsappOwn?: {
    connections: WhatsAppConnectionService;
    pipeline: ChannelInbound;
    sender: WhatsAppSender;
    /** estados de entrega de los avisos por plantilla de esta conexión; sin él, los estados se ignoran */
    reminders?: Pick<WhatsAppReminderService, "applyStatuses">;
  };
  /** Instagram (mensajes directos): si no se indica, el webhook /api/webhooks/instagram no existe. */
  instagram?: {
    adapter: ChannelAdapter;
    pipeline: ChannelInbound;
    verifyToken: string; // el que configuras en el panel de Meta al suscribir el webhook
  };
  /** Messenger (páginas de Facebook): si no se indica, el webhook /api/webhooks/messenger no existe. */
  messenger?: {
    adapter: ChannelAdapter;
    pipeline: ChannelInbound;
    verifyToken: string;
  };
  webChat?: WebChatProcessor;
  /** sesiones nuevas del chat por hora por IP */
  chatSessionsPerIpPerHour?: number;
  /** usuarios de las consolas (Better Auth) y endpoints del merchant */
  auth?: {
    auth: Auth;
    authDb: pg.Pool;
    db: pg.Pool;
    /** orígenes de las consolas (las escrituras del merchant solo se aceptan desde ellos) */
    trustedOrigins: string[];
    chatPublicURL?: string;
    clock?: () => Date;
    /** reservas desde la consola (si no se indica, se crea con db y clock) */
    bookings?: BookingService;
    /** avisos por email al cliente cuando el negocio cambia su reserva */
    email?: EmailSender;
    /** base de conocimiento (si no se indica, se crea con db y clock, sin direcciones privadas) */
    knowledge?: KnowledgeService;
    /** menú y pedidos (si no se indica, se crea con db y clock, sin avisos) */
    orders?: OrderService;
    /** inventario de vehículos (si no se indica, se crea con db y clock) */
    vehicles?: VehicleService;
    /** recordatorios de citas por correo (si no se indica, se crea con db y clock) */
    emailReminders?: EmailReminderService;
    /** consola: enlaces de los correos de alta */
    consoleURL?: string;
    /** Google Calendar (apagado si no se indica: la consola ve "no configurada") */
    google?: GoogleRoutesDeps;
    /** Instagram: conexión por sitio desde la consola (apagado si no se indica) */
    instagramConnect?: InstagramConnectDeps;
    /** Messenger: conexión por sitio desde la consola (apagado si no se indica) */
    messengerConnect?: MessengerConnectDeps;
    /** WhatsApp por sitio: conexión y plantillas desde la consola (apagado si no se indica) */
    whatsappConnect?: WhatsAppConnectDeps;
    /** modelo de CLAUDE_MODEL (lo que usa el agente si la plataforma no fija otro) */
    serverModel?: string;
    /** respuestas del equipo por WhatsApp y otros canales (sin él, la consola solo responde en el chat web) */
    channels?: ChannelDelivery;
  };
  /** opciones de pino; `hooks.logMethod` permite reportar los errores (monitoring.ts) */
  logger?: boolean | (FastifyLoggerOptions & { level?: string; hooks?: { logMethod?: (this: unknown, args: unknown[], method: (...a: unknown[]) => void, level: number) => void } });
  /** saltos de proxy delante de la API (para la IP real del cliente); 0 = ninguno */
  trustProxy?: number;
  /** cabeceras de seguridad; con `sites`, la API sirve además esas apps compiladas */
  web?: SecurityOptions & { sites: StaticSite[] };
  /** marca de la instalación (nombre, colores, logos); sin ella, HablaHora */
  brand?: Brand;
  /** lo que las apps necesitan en el navegador (GET /api/public-config): datos públicos */
  publicConfig?: { sentryDsn: string | null; environment: string };
}

export function buildServer(opts: ServerOptions): { app: FastifyInstance; background: BackgroundTasks } {
  // trustProxy: con N saltos, req.ip es la IP real del cliente detrás del balanceador del hosting
  const hops = opts.trustProxy ?? 0;
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: hops > 0 ? (_addr: string, hop: number) => hop < hops : false });
  const background = new BackgroundTasks();

  app.get("/health", async () => ({ ok: true }));
  if (opts.web) {
    securityHeaders(app, opts.web.sites, opts.web);
    if (opts.web.sites.length) staticSites(app, opts.web.sites, opts.brand);
  }
  const brand = opts.brand ?? DEFAULT_BRAND;
  app.get("/api/brand", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return brandPublic(brand);
  });
  app.get<{ Params: { slot: string } }>("/api/brand/:slot", async (req, reply) => {
    const slot = req.params.slot;
    const file = slot === "logo" || slot === "mark" || slot === "favicon" ? brandFile(brand, slot) : undefined;
    if (!file) return reply.code(404).send({ error: "not_found", message: "No encontrado" });
    // se carga como imagen; aun así, si alguien abre el SVG directo no ejecuta nada
    reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("cache-control", "public, max-age=86400");
    return reply.type(file.type).send(file.bytes);
  });
  const publicConfig = opts.publicConfig ?? { sentryDsn: null, environment: "development" };
  app.get("/api/public-config", async (_req, reply) => {
    // la consola y el chat lo piden al cargar: datos públicos, sin cookies
    reply.header("cache-control", "public, max-age=300");
    return publicConfig;
  });

  // cada canal en su propio contexto: el parser de cuerpo crudo de WhatsApp no afecta al resto
  if (opts.whatsapp) {
    const wa = opts.whatsapp;
    app.register(async (scope) => whatsappRoutes(scope, { ...wa, background }));
  }
  if (opts.whatsappOwn) {
    const own = opts.whatsappOwn;
    app.register(async (scope) => whatsappConnectionWebhookRoutes(scope, { ...own, background, log: { warn: (m) => app.log.warn(m) } }));
  }
  if (opts.instagram) {
    const ig = opts.instagram;
    app.register(async (scope) => instagramRoutes(scope, { ...ig, background }));
  }
  if (opts.messenger) {
    const msgr = opts.messenger;
    app.register(async (scope) => messengerRoutes(scope, { ...msgr, background }));
  }
  if (opts.webChat) {
    const chat = opts.webChat;
    const sessionsPerIpPerHour = opts.chatSessionsPerIpPerHour;
    app.register(async (scope) => webChatRoutes(scope, { chat, background, sessionsPerIpPerHour }));
  }
  if (opts.auth) {
    const auth = opts.auth;
    app.register(async (scope) => authRoutes(scope, auth));
    app.register(async (scope) => merchantRoutes(scope, { ...auth, background }));
    app.register(async (scope) => platformRoutes(scope, auth));
  }

  app.addHook("onClose", async () => {
    await background.idle();
  });

  return { app, background };
}
