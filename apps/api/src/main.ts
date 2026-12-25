import Anthropic from "@anthropic-ai/sdk";
import { geminiLlm } from "./llm/gemini.js";
import { routeLlm } from "./llm/router.js";
import pg from "pg";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentRunner,
  BookingService,
  ChannelConnectionService,
  ChannelDelivery,
  EmailCodeService,
  EmailReminderService,
  GraphWhatsAppSender,
  InboundProcessor,
  KnowledgeService,
  LogEmailSender,
  OrderService,
  VehicleService,
  organizationLocale,
  PostmarkEmailSender,
  whatsappAccessToken,
  WebChatProcessor,
  type EmailSender,
  type LlmClient,
} from "@hablahora/core";
import { createAuth } from "./auth.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { bookingNotifier } from "./booking-notify.js";
import { dbCalendarDue, startCalendarJob } from "./calendar-jobs.js";
import { createGoogle } from "./google-setup.js";
import { handoffNotifier } from "./handoff-notify.js";
import { startKnowledgeJob } from "./knowledge-jobs.js";
import { createInstagram, createInstagramConnect } from "./instagram-setup.js";
import { createMessenger, createMessengerConnect } from "./messenger-setup.js";
import { createWhatsAppOwn } from "./whatsapp-setup.js";
import { dbWhatsAppDue, startWhatsAppJob } from "./whatsapp-jobs.js";
import { dbEmailReminderDue, startEmailReminderJob } from "./email-reminder-jobs.js";
import { PendingSelections } from "./messenger-selection.js";
import { dbChannelDue, startChannelJob } from "./channel-jobs.js";
import { initMonitoring } from "./monitoring.js";
import { orderNotifier } from "./order-notify.js";
import { startOrderExpiryJob } from "./order-jobs.js";
import { usageNotifier } from "./usage-notify.js";
import { buildServer } from "./server.js";
import { requestSerializer } from "./log-serializers.js";

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const monitoring = initMonitoring(config.sentry ? { ...config.sentry, release: process.env.RENDER_GIT_COMMIT } : null);
// para el núcleo (chat, agente): lo que se registra como error también se reporta
const log = {
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: (...args: unknown[]) => {
    console.error(...args);
    monitoring.report(args.find((a) => a instanceof Error) ?? new Error(args.map(String).join(" ")));
  },
};

const db = new pg.Pool({ connectionString: config.databaseUrl }); // rol app_user, sin BYPASSRLS
// si la base se reinicia, el pool avisa con un error en una conexión libre: sin este
// manejador Node cerraría la API entera; el pool vuelve a conectar solo
db.on("error", (err) => console.error("[db] conexión perdida:", err.message));
// en desarrollo los correos (códigos, invitaciones) van al log; en producción, Postmark
const email: EmailSender =
  config.email.provider === "postmark" ? new PostmarkEmailSender({ token: config.email.token, from: config.email.from }) : new LogEmailSender();
const { consoleURL, chatPublicURL, brand } = config;

const { auth, pool: authDb } = createAuth({
  databaseUrl: config.authDatabaseUrl, // rol auth_user: solo el esquema auth
  baseURL: config.auth.baseURL,
  secret: config.auth.secret,
  trustedOrigins: config.auth.trustedOrigins,
  consoleURL,
  brandName: brand.name,
  email,
  organizationLocale: (orgId) => organizationLocale(db, orgId),
});
const serverModel = config.anthropic.model;
// una sola base de conocimiento para las rutas, el agente y el trabajo periódico; config.ts ya impidió
// KNOWLEDGE_ALLOW_PRIVATE_URLS en producción
const knowledge = new KnowledgeService({
  db,
  allowPrivateUrls: config.knowledge.allowPrivateUrls,
  logger: { error: (message, detail) => log.error(message, detail) },
});
const notifyHandoff = handoffNotifier({ db, authDb, email, consoleURL, log });
const emailReminders = new EmailReminderService({ db, email, log });
const bookings = new BookingService(db, undefined, bookingNotifier({ db, authDb, email, consoleURL, log }));
// pedidos: aviso por correo a los administradores (pedido nuevo) y al cliente (listo o cancelado)
const orders = new OrderService({ db, onChange: orderNotifier({ db, authDb, email, consoleURL, log }) });
// inventario de vehículos (automotora): lo consulta el agente
const vehicles = new VehicleService({ db });
// Google Calendar: solo existe con las tres variables (config.ts); el secreto y la clave nunca van al log
const google = config.google.enabled
  ? createGoogle({
      db,
      config: config.google,
      consoleURL,
      brandName: brand.name,
      logger: { warn: (obj, msg) => console.warn(msg, obj), error: (obj, msg) => log.error(msg, JSON.stringify(obj)) },
    })
  : null;
for (const warning of config.warnings) console.warn(`[config] ${warning}`);

/** El modelo vía la API de Anthropic con ANTHROPIC_API_KEY (producción, staging y desarrollo por defecto). */
function apiKeyLlm(): LlmClient {
  const anthropic = new Anthropic({ apiKey: config.anthropic.apiKey });
  // en streaming: el chat web muestra el texto a medida que llega
  return async (params, opts) => {
    const stream = anthropic.beta.messages.stream({
      ...(params as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming),
      // Red de seguridad: si algo antes de un bloque de pensamiento cambió (la API lo liga a
      // todo lo anterior), la API lo descarta en lugar de rechazar la llamada con un 400.
      thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
      betas: ["thinking-binding-controls-2026-08-01"],
    });
    if (opts?.onText) stream.on("text", opts.onText);
    const message = await stream.finalMessage();
    // descartes por historial modificado (cambiar de modelo también descarta, y eso es normal)
    const dropped = (message.input_transformations ?? []).filter(
      (t) => t.type === "thinking_dropped" && (t as { reason?: string }).reason === "prefix_binding_mismatch",
    );
    if (dropped.length) {
      // no debería pasar (el historial solo crece): si pasa, es un error nuestro que conviene ver
      log.error(new Error(`La API descartó ${dropped.length} bloque(s) de pensamiento: ${JSON.stringify(dropped)}`));
    }
    return message as unknown as Anthropic.Message;
  };
}

/**
 * SOLO DESARROLLO LOCAL: el modelo vía la suscripción de Claude del desarrollador (su sesión de
 * Claude Code) con el Agent SDK. config.ts lo impide en producción y fuera de localhost; el SDK
 * se carga solo aquí (devDependency, import() dinámico).
 */
async function subscriptionLlm(): Promise<LlmClient> {
  const { assertClaudeLogin, ClaudeLoginError } = await import("./llm/claude-login.js");
  try {
    await assertClaudeLogin();
  } catch (err) {
    if (err instanceof ClaudeLoginError) {
      console.error(`[config] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const { loadAgentSdk, subscriptionLlm: create, AgentSdkMissingError } = await import("./llm/subscription.js");
  let sdk;
  try {
    sdk = await loadAgentSdk();
  } catch (err) {
    if (err instanceof AgentSdkMissingError) {
      console.error(`[config] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  console.info("[llm] Agente con tu suscripción de Claude (solo desarrollo): las llamadas no se facturan ni suman costo");
  return create({ sdk, log });
}

// El modelo lo elige el negocio, y el país manda: un negocio de un país sin Claude usa Gemini (resolveAgentModel) y el
// enrutador rechaza cualquier llamada a Claude desde ahí. Con LLM_PROVEEDOR=suscripcion (solo desarrollo) todo va por esa sesión.
const gemini = config.gemini ? geminiLlm({ apiKey: config.gemini.apiKey, apiBase: config.gemini.apiBase }) : undefined;
const llm = routeLlm({ anthropic: config.anthropic.provider === "suscripcion" ? await subscriptionLlm() : apiKeyLlm(), gemini });
if (!gemini) console.info("[llm] Sin GEMINI_API_KEY: los negocios de países donde Claude no está disponible no tendrán agente");

const runner = new AgentRunner({
  db,
  bookings,
  emailCodes: new EmailCodeService({ db, email }),
  llm,
  knowledge,
  orders,
  vehicles,
  chatPublicURL,
  // el de la plataforma o el del negocio, si los fijaron desde la consola del owner, tienen prioridad
  model: serverModel,
  restrictedModel: config.gemini?.model,
  effort: config.anthropic.effort,
  log,
  // aviso por correo a los administradores del negocio (el staff ve el contador de la consola)
  onHandoff: (conv, reason) => {
    console.info(`[handoff] conversación ${conv.id} (${conv.channel}): ${reason}`);
    return notifyHandoff(conv, reason);
  },
});

// Credenciales por sitio de los canales: solo con INTEGRATIONS_KEY (sin ella, WhatsApp usa el token global).
const connections = new ChannelConnectionService(db, config.integrationsKey);

// WhatsApp queda apagado en la v1: solo se activa si están sus tres variables.
function whatsapp() {
  const wa = config.whatsapp;
  if (!wa) return undefined;
  // El token del sitio (cifrado, con INTEGRATIONS_KEY) si la cuenta tiene conexión; si no, el global de siempre.
  const sender = new GraphWhatsAppSender({ graphVersion: wa.graphVersion, accessToken: whatsappAccessToken(connections, wa.accessToken) });
  const processor = new InboundProcessor({
    db,
    runner,
    sender,
    log,
    connections,
    onUsageWarning: usageNotifier({ db, authDb, email, consoleURL, log }),
  });
  return { processor, appSecret: wa.appSecret, verifyToken: wa.verifyToken };
}

// la consola y el chat compilados (npm run build), servidos por la API en su dominio
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const sites = config.serveStatic
  ? [
      { host: new URL(consoleURL).host, root: resolve(repo, "apps/console/dist"), frameable: false },
      { host: new URL(chatPublicURL).host, root: resolve(repo, "apps/chat/dist"), frameable: true },
    ]
  : [];
const browserSentry = config.sentry ? new URL(config.sentry.dsn) : null;

const wa = whatsapp();

// WhatsApp por sitio (cuenta propia de cada negocio, webhook por conexión): solo con INTEGRATIONS_KEY. Convive con el canal
// global de arriba (WA_*): una conexión propia solo recibe por su propio webhook.
const whatsappOwn = config.whatsappOwn
  ? createWhatsAppOwn({ db, runner, connections, config: config.whatsappOwn, log, onUsageWarning: usageNotifier({ db, authDb, email, consoleURL, log }) })
  : undefined;

// Instagram (mensajes directos): solo con META_APP_SECRET, META_VERIFY_TOKEN e INTEGRATIONS_KEY. Las conexiones por sitio
// (cuenta y token) aún no tienen pantalla (M3): se crean con ChannelConnectionService.upsert (ver el README).
const instagram = config.instagram
  ? createInstagram({
      db,
      runner,
      connections,
      config: config.instagram,
      log,
      onUsageWarning: usageNotifier({ db, authDb, email, consoleURL, log }),
    })
  : undefined;

// Instagram y Messenger comparten el almacén de selecciones pendientes (mismos topes; cada uno ve solo las suyas).
const pendingSelections = config.instagram ? new PendingSelections(config.instagram.key) : undefined;

// Conectar Instagram desde la consola (Unified Login): además necesita META_APP_ID y META_IG_CONFIG_ID. Sin ellos, el webhook y
// las conexiones hechas a mano siguen funcionando, pero la consola ve "no configurada".
const instagramConnect =
  config.instagram?.connectEnabled && config.instagram.appId && config.instagram.configId
    ? createInstagramConnect({
        db,
        connections,
        config: { ...config.instagram, appId: config.instagram.appId, configId: config.instagram.configId },
        selections: pendingSelections,
      })
    : undefined;

// Messenger: con el mismo juego de variables de Meta que Instagram (secreto, token de verificación e INTEGRATIONS_KEY).
// Las páginas se conectan desde la consola con Facebook Login (messengerConnect, más abajo) o con ChannelConnectionService.upsert.
const messenger = config.messenger
  ? createMessenger({
      db,
      runner,
      connections,
      config: config.messenger,
      log,
      onUsageWarning: usageNotifier({ db, authDb, email, consoleURL, log }),
    })
  : undefined;

// Conectar Messenger desde la consola (Facebook Login): además necesita META_APP_ID. Sin él, el webhook y las conexiones
// hechas a mano siguen funcionando, pero la consola ve "no configurada".
const messengerConnect =
  config.messenger?.connectEnabled && config.messenger.appId
    ? createMessengerConnect({ db, connections, config: { ...config.messenger, appId: config.messenger.appId }, selections: pendingSelections })
    : undefined;

// respuestas del equipo desde la consola por los canales activos (WhatsApp, Instagram y Messenger)
const activeAdapters = [...(wa ? [wa.processor.adapter] : whatsappOwn ? [whatsappOwn.adapter] : []), ...(instagram ? [instagram.adapter] : []), ...(messenger ? [messenger.adapter] : [])];
const channels = activeAdapters.length ? new ChannelDelivery(activeAdapters, config.integrationsKey) : undefined;
const { app, background } = buildServer({
  whatsapp: wa ? { processor: wa.processor, appSecret: wa.appSecret, verifyToken: wa.verifyToken, reminders: whatsappOwn?.reminders } : undefined,
  whatsappOwn: whatsappOwn ? { connections: whatsappOwn.service, pipeline: whatsappOwn.pipeline, sender: whatsappOwn.sender, reminders: whatsappOwn.reminders } : undefined,
  instagram,
  messenger,
  webChat: new WebChatProcessor({
    db,
    runner,
    log,
    maxMessagesPerSession: config.chat.maxMessagesPerSession,
    onUsageWarning: usageNotifier({ db, authDb, email, consoleURL, log }),
  }),
  chatSessionsPerIpPerHour: config.chat.sessionsPerIpPerHour,
  auth: {
    auth,
    authDb,
    db,
    trustedOrigins: config.auth.trustedOrigins,
    // base del chat público para enlaces y código para incrustar
    chatPublicURL,
    bookings,
    email,
    consoleURL,
    serverModel,
    knowledge,
    orders,
    vehicles,
    emailReminders,
    google: google?.routes,
    instagramConnect: instagramConnect?.routes,
    messengerConnect: messengerConnect?.routes,
    whatsappConnect: whatsappOwn ? { connections: whatsappOwn.service, reminders: whatsappOwn.reminders } : undefined,
    channels,
  },
  logger: { level: "info", hooks: monitoring.loggerHooks, serializers: { req: requestSerializer } },
  trustProxy: config.trustProxy,
  brand,
  web: {
    sites,
    hsts: config.production,
    // el navegador manda los errores de las apps a Sentry
    connectSrc: browserSentry ? [browserSentry.origin.replace(/^https:\/\/[^.]+\./, "https://*.")] : [],
  },
  publicConfig: { sentryDsn: config.sentry?.dsn ?? null, environment: config.sentry?.environment ?? config.env },
});

// Liberar holds vencidos cada minuto. Con una sola instancia alcanza; con varias, pasar a pg-boss.
const expiry = setInterval(() => {
  db.query("SELECT expire_stale_holds()").catch((err) => app.log.error({ err }, "expire_stale_holds falló"));
}, 60_000);

// Pedidos: los borradores sin confirmar vencen (cada minuto, como los apartados).
const orderJob = startOrderExpiryJob({ orders, log: { error: (err, message) => app.log.error({ err }, message) }, background });

// Base de conocimiento: al arrancar, lo atascado en "processing"; cada hora, también los enlaces que ya tocan.
const knowledgeJob = startKnowledgeJob({ knowledge, log: { error: (err, message) => app.log.error({ err }, message) }, background });

// Google Calendar: cada minuto importa lo que toca y reconcilia el espejo (solo si está configurado).
const calendarJob = google
  ? startCalendarJob({ intervalMs: config.google.enabled ? config.google.tickMs : undefined, sync: google.sync, ...dbCalendarDue(db), log: { error: (err, message) => app.log.error({ err }, message) }, background })
  : null;

// WhatsApp por sitio: cada minuto reconcilia los recordatorios y avisos por plantilla (solo si el WhatsApp propio está habilitado).
const whatsappJob = whatsappOwn
  ? startWhatsAppJob({ intervalMs: config.whatsappOwn?.tickMs, reminders: whatsappOwn.reminders, ...dbWhatsAppDue(db), log: { error: (errorName, message) => app.log.error({ err: errorName }, message) }, background })
  : null;

// Recordatorios de citas por correo: cada minuto reconcilia los sitios que los tienen encendidos (apagado por defecto en cada sitio).
const emailReminderJob = startEmailReminderJob({ reminders: emailReminders, ...dbEmailReminderDue(db), log: { error: (errorName, message) => app.log.error({ err: errorName }, message) }, background });

// Canales de mensajería (Instagram y Messenger): cada pocas horas limpia los eventos de deduplicación viejos. Los tokens de
// Instagram con Unified Login no se renuevan.
const channelJob = instagram || messenger || whatsappOwn
  ? startChannelJob({ ...dbChannelDue(db), log: { error: (err, message) => app.log.error({ err }, message) }, background })
  : null;

const shutdown = async () => {
  channelJob?.stop();
  whatsappJob?.stop();
  emailReminderJob.stop();
  clearInterval(expiry);
  calendarJob?.stop();
  orderJob.stop();
  knowledgeJob.stop();
  await app.close(); // espera a que terminen las conversaciones en curso
  await db.end();
  await authDb.end();
  await monitoring.flush();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: config.port, host: "0.0.0.0" });
app.log.info(
  `Entorno ${config.env}; correo ${config.email.provider}; monitoreo ${monitoring.enabled ? "activo" : "apagado"}; ` +
    `apps ${sites.length ? sites.map((s) => s.host).join(" y ") : "servidas por Vite (desarrollo)"}; WhatsApp ${wa ? "activo" : "apagado"}${whatsappOwn ? " (y por sitio)" : ""}; Messenger ${messenger ? (messengerConnect ? "activo, con conexión desde la consola" : "activo") : "apagado"}; Instagram ${instagram ? (instagramConnect ? "activo, con conexión desde la consola" : "activo") : "apagado"}; Google Calendar ${google ? "activo" : "apagado"}`,
);
