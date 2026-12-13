// Servidor para las pruebas de punta a punta (Playwright): Postgres embebido aparte,
// Salón Aurora sembrado, LLM simulado por reglas (sin gastar en el modelo) y las apps
// compiladas servidas por la API en app.localhost y chat.localhost, como en producción.
// Usa lo compilado: correr `npm run build` antes.
import EmbeddedPostgres from "embedded-postgres";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { AgentRunner, BookingService, ChannelConnectionService, ChannelDelivery, KnowledgeService, MemoryEmailSender, OrderService, VehicleService, WebChatProcessor, WhatsAppGraphClient, WhatsAppReminderService } from "@hablahora/core";
import { migrate, seedAuroraNorte, seedSalonAurora, AURORA } from "@hablahora/db";
import { createAuth } from "../apps/api/dist/auth.js";
import { createBusiness } from "../apps/api/dist/business-create.js";
import { DEV_PASSWORD, seedAuroraUsers } from "../apps/api/dist/seed-users.js";
import { dbCalendarDue, startCalendarJob } from "../apps/api/dist/calendar-jobs.js";
import { createGoogle } from "../apps/api/dist/google-setup.js";
import { createInstagram, createInstagramConnect } from "../apps/api/dist/instagram-setup.js";
import { createMessenger, createMessengerConnect } from "../apps/api/dist/messenger-setup.js";
import { buildServer } from "../apps/api/dist/server.js";
import { dbWhatsAppDue, startWhatsAppJob } from "../apps/api/dist/whatsapp-jobs.js";
import { createWhatsAppOwn } from "../apps/api/dist/whatsapp-setup.js";
import { startFakeGoogle } from "./fake-google.mjs";
import { startFakeMeta } from "./fake-meta.mjs";
import { fichaRule } from "./ficha-rule.mjs";
import { knowledgeRule } from "./knowledge-rule.mjs";
import { orderRule } from "./order-rule.mjs";
import { siteRule } from "./site-rule.mjs";
import { vehicleRule } from "./vehicle-rule.mjs";

export const E2E_PORT = Number(process.env.E2E_PORT ?? 4319);
export const E2E_FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT ?? 4320); // página local que lee el e2e de la base de conocimiento
export const E2E_GOOGLE_PORT = Number(process.env.E2E_GOOGLE_PORT ?? 4321); // Google Calendar falso (e2e/fake-google.mjs)
export const E2E_META_PORT = Number(process.env.E2E_META_PORT ?? 4322); // Meta / Instagram falso (e2e/fake-meta.mjs)
const META_APP_SECRET = "e2e-meta-app-secret"; // el que firma los webhooks que entrega el Meta falso
const WHATSAPP_TICK_MS = Number(process.env.E2E_WHATSAPP_TICK_MS ?? 2000); // el trabajo de recordatorios de WhatsApp corre seguido en el e2e (en producción, WHATSAPP_TICK_MS solo fuera de un entorno desplegado)
const CALENDAR_TICK_MS = Number(process.env.E2E_CALENDAR_TICK_MS ?? 2000); // el trabajo de calendario corre seguido en el e2e
const PG_PORT = Number(process.env.E2E_PG_PORT ?? 54339); // distinto del de Vitest (54329); configurable para correr dos ramas a la vez
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const parent = mkdtempSync(join(tmpdir(), "hablahora-e2e-pg-"));
chmodSync(parent, 0o1777);
const postgres = new EmbeddedPostgres({
  databaseDir: join(parent, "data"),
  user: "postgres",
  password: "postgres",
  port: PG_PORT,
  persistent: false,
  onLog: () => {},
});
await postgres.initialise();
await postgres.start();
await postgres.createDatabase("hablahora_e2e");
const setup = postgres.getPgClient("hablahora_e2e");
await setup.connect();
await setup.query(`CREATE ROLE app_user LOGIN PASSWORD 'app_pw'`);
await setup.query(`CREATE ROLE auth_user LOGIN PASSWORD 'auth_pw'`);
await setup.end();
const url = (user, pw) => `postgres://${user}:${pw}@localhost:${PG_PORT}/hablahora_e2e`;
await migrate(url("postgres", "postgres"));

const admin = new pg.Pool({ connectionString: url("postgres", "postgres") });
const db = new pg.Pool({ connectionString: url("app_user", "app_pw") });
const consoleHost = `app.localhost:${E2E_PORT}`;
const chatHost = `chat.localhost:${E2E_PORT}`;
const consoleURL = `http://${consoleHost}`;
const { auth, pool: authDb } = createAuth({
  databaseUrl: url("auth_user", "auth_pw"),
  baseURL: consoleURL,
  secret: "secreto-de-e2e-0123456789-0123456789",
  trustedOrigins: [consoleURL],
  consoleURL,
  email: new MemoryEmailSender(),
});
await seedSalonAurora(admin);
await seedAuroraNorte(admin);
// Inventario de vehículos: el módulo se enciende en el Salón Aurora (tiene al equipo, camila, y a la dueña, valeria); los demás
// negocios del e2e no lo tienen (el restaurante prueba que sin módulo no hay menú). Los ajustes y las unidades los hace el test.
await admin.query(`UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1`, [AURORA.tenant]);
await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });

// Restaurante: se da de alta como en producción (createBusiness con el rubro "restaurante": mesas,
// servicios, horario y políticas del rubro). La cuenta del dueño se crea antes, con contraseña: así
// createBusiness la reconoce como existente y no le manda el correo para crear una.
const TRATTORIA = { name: "Trattoria E2E", slug: "trattoria-e2e", owner: { email: "marco@trattoria-e2e.test", name: "Marco" } };
await auth.api.createUser({ body: { ...TRATTORIA.owner, password: DEV_PASSWORD } });
const restaurantType = await admin.query(`SELECT id FROM business_types WHERE key = 'restaurante'`);
const trattoria = await createBusiness(
  { auth, authDb, db, consoleURL },
  { name: TRATTORIA.name, slug: TRATTORIA.slug, owner: TRATTORIA.owner, businessTypeId: restaurantType.rows[0].id },
);
// el chat arranca apagado: el rubro ya dejó listo lo obligatorio (servicios con mesas, horario y enlace)
await admin.query(`UPDATE locations SET chat_enabled = true WHERE tenant_id = $1`, [trattoria.tenantId]);

// Carta de ejemplo del restaurante para los e2e de pedidos: una pizza con un grupo de opciones obligatorio
// ("Tamaño", elige 1). La categoría va antes (por nombre) que la "Postres E2E" que arma el test de la consola,
// así el LLM simulado (que pide el primer producto de la carta) siempre pide la pizza. Los ajustes de pedidos
// (activar, tipos, envío) los hace el test desde la consola.
{
  const loc = (await admin.query(`SELECT id FROM locations WHERE tenant_id = $1 LIMIT 1`, [trattoria.tenantId])).rows[0].id;
  const t = trattoria.tenantId;
  const cat = (await admin.query(`INSERT INTO menu_categories (tenant_id, location_id, name) VALUES ($1, $2, 'Pizzas E2E') RETURNING id`, [t, loc])).rows[0].id;
  const item = (await admin.query(`INSERT INTO menu_items (tenant_id, location_id, category_id, name, price) VALUES ($1, $2, $3, 'Margarita E2E', 9000) RETURNING id`, [t, loc, cat])).rows[0].id;
  const group = (
    await admin.query(`INSERT INTO menu_option_groups (tenant_id, location_id, item_id, name, min_select, max_select) VALUES ($1, $2, $3, 'Tamaño', 1, 1) RETURNING id`, [t, loc, item])
  ).rows[0].id;
  await admin.query(
    `INSERT INTO menu_options (tenant_id, location_id, group_id, name, price_delta, sort_order) VALUES ($1, $2, $3, 'Mediana', 0, 0), ($1, $2, $3, 'Grande', 1500, 1)`,
    [t, loc, group],
  );
}

// Hotel: igual, con el rubro "hotel" (alojamiento: 8 habitaciones en 3 tipos, entrada 15:00, salida 11:00).
// País US: los precios van en dólares.
const HOTEL = { name: "Hotel E2E", slug: "hotel-e2e", owner: { email: "elena@hotel-e2e.test", name: "Elena" } };
await auth.api.createUser({ body: { ...HOTEL.owner, password: DEV_PASSWORD } });
const hotelType = await admin.query(`SELECT id FROM business_types WHERE key = 'hotel'`);
const hotel = await createBusiness(
  { auth, authDb, db, consoleURL },
  { name: HOTEL.name, slug: HOTEL.slug, owner: HOTEL.owner, businessTypeId: hotelType.rows[0].id, country: "US" },
);
await admin.query(`UPDATE locations SET chat_enabled = true WHERE tenant_id = $1`, [hotel.tenantId]);

/**
 * LLM simulado por reglas: si el cliente pide una persona, pasa al equipo;
 * si no, saluda. Entrega el texto en dos partes, como el streaming real.
 */
let seq = 0;
const reply = (content, stop) => ({
  id: `msg_e2e_${++seq}`,
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});
const llm = async (params, opts) => {
  // el último mensaje del cliente o de las herramientas (después puede venir el contexto, role "system")
  const last = params.messages.findLast((m) => m.role !== "system");
  const blocks = Array.isArray(last.content) ? last.content : [{ type: "text", text: String(last.content) }];
  const text = (t) => {
    opts?.onText?.(t.slice(0, Math.ceil(t.length / 2)));
    opts?.onText?.(t.slice(Math.ceil(t.length / 2)));
    return reply([{ type: "text", text: t }], "end_turn");
  };
  // reserva de mesa: un recorrido fijo de herramientas (contacto, servicios, disponibilidad, apartar, confirmar)
  const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : String(m.content));
  const asked = params.messages.findLast((m) => m.role === "user" && textOf(m).trim() !== "");
  const askedText = asked ? textOf(asked).toLowerCase() : "";
  // base de conocimiento: si la herramienta está disponible y el cliente usa la frase marcada, busca y cita la fuente
  const knowledgeStep = knowledgeRule(params, askedText, blocks);
  if (knowledgeStep) {
    if ("text" in knowledgeStep) return text(knowledgeStep.text);
    return reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name: knowledgeStep.tool.name, input: knowledgeStep.tool.input }], "tool_use");
  }
  // pedidos: si la herramienta está disponible y el cliente usa la marca, arma el pedido de retiro y lo confirma tras el "sí"
  const orderStep = orderRule(params, askedText);
  if (orderStep) {
    if ("text" in orderStep) return text(orderStep.text);
    return reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name: orderStep.tool.name, input: orderStep.tool.input }], "tool_use");
  }
  // inventario de vehículos: si la herramienta está disponible y el cliente usa la marca, busca y repite lo que devolvió
  const vehicleStep = vehicleRule(params, askedText);
  if (vehicleStep) {
    if ("text" in vehicleStep) return text(vehicleStep.text);
    return reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name: vehicleStep.tool.name, input: vehicleStep.tool.input }], "tool_use");
  }
  // reservar en otro sitio de la empresa (Aurora Norte) desde el chat de Providencia, con el parámetro `site`
  const siteStep = siteRule(params, askedText);
  if (siteStep) {
    if ("text" in siteStep) return text(siteStep.text);
    return reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name: siteStep.tool.name, input: siteStep.tool.input }], "tool_use");
  }
  // ficha del sitio y notas de la empresa: repite lo que recibió en el prompt de sistema
  const fichaStep = fichaRule(params, askedText);
  if (fichaStep) return text(fichaStep.text);
  if (askedText.includes("mesa para 4")) {
    const uses = new Map();
    for (const m of params.messages) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") uses.set(b.id, b);
    const call = (name, input) => reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name, input }], "tool_use");
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (!result) return call("save_customer_contact", { name: "Cliente Mesa", phone: "+56 9 5555 0144", email: "mesa@cliente.test" });
    const use = uses.get(result.tool_use_id);
    const data = JSON.parse(typeof result.content === "string" ? result.content : result.content[0].text);
    const date = askedText.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (use.name === "save_customer_contact") return call("list_services", {});
    if (use.name === "list_services") {
      const cena = data.services.find((s) => s.name === "Mesa cena");
      return call("check_availability", { service_id: cena.service_id, date, party_size: 4, preferred_time: "19:00" });
    }
    if (use.name === "check_availability" && data.options.length) {
      return call("hold_slot", { service_id: use.input.service_id, date, time: data.options[0].time, party_size: 4 });
    }
    // por WhatsApp no hay save_customer_contact: el motor pide el nombre y va en el apartado
    if (use.name === "hold_slot" && data.reason === "customer_contact_required" && data.missing?.join() === "name") {
      return call("hold_slot", { ...use.input, customer_name: "Rosa Pérez" });
    }
    if (use.name === "hold_slot" && data.held) return call("confirm_booking", { booking_id: data.booking_id });
    if (use.name === "confirm_booking" && data.confirmed) return text("Listo, tu mesa para 4 quedó confirmada.");
    return text("No pude reservar la mesa.");
  }
  // estadía: contacto, tipos de habitación, disponibilidad, apartar y confirmar (fechas YYYY-MM-DD: entrada y salida)
  if (askedText.includes("habitación para 2")) {
    const uses = new Map();
    for (const m of params.messages) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") uses.set(b.id, b);
    const call = (name, input) => reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name, input }], "tool_use");
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (!result) return call("save_customer_contact", { name: "Cliente Hotel", phone: "+1 555 555 0101", email: "hotel@cliente.test" });
    const use = uses.get(result.tool_use_id);
    const data = JSON.parse(typeof result.content === "string" ? result.content : result.content[0].text);
    const [checkIn, checkOut] = askedText.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
    if (use.name === "save_customer_contact") return call("list_services", {});
    if (use.name === "list_services") {
      const doble = data.services.find((s) => /doble/i.test(s.name));
      return call("check_stay_availability", { service_id: doble.service_id, check_in: checkIn, check_out: checkOut, guests: 2 });
    }
    if (use.name === "check_stay_availability" && data.available) {
      return call("hold_stay", { service_id: use.input.service_id, check_in: checkIn, check_out: checkOut, guests: 2 });
    }
    if (use.name === "hold_stay" && data.held) return call("confirm_booking", { booking_id: data.booking_id });
    if (use.name === "confirm_booking" && data.confirmed) return text("Listo, tu habitación doble quedó confirmada.");
    return text("No pude reservar la habitación.");
  }
  if (blocks.some((b) => b.type === "tool_result")) return text("Te comunico con una persona del equipo.");
  const said = blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ").toLowerCase();
  if (said.includes("persona")) {
    return reply([{ type: "tool_use", id: `toolu_e2e_${++seq}`, name: "request_human", input: { reason: "El cliente pide hablar con una persona" } }], "tool_use");
  }
  return text("¡Hola! Soy el asistente del Salón Aurora. ¿Qué servicio te interesa?");
};

// enlaces contra servidores locales (solo en las pruebas): el e2e de la base de conocimiento lee uno
const fixture = createServer((req, res) => {
  if (req.url !== "/politica") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(
    `<!doctype html><html lang="es"><head><title>Política de cancelación</title></head><body><main><h1>Política de cancelación</h1>` +
      `<p>Las cancelaciones con menos de veinticuatro horas tienen un recargo del treinta por ciento.</p></main></body></html>`,
  );
});
await new Promise((ok) => fixture.listen(E2E_FIXTURE_PORT, "127.0.0.1", ok));
const knowledge = new KnowledgeService({ db, allowPrivateUrls: true });
// Google Calendar: siempre configurado en el e2e, contra un Google falso local (la página "no configurada" se prueba
// en la consola con tests de componentes). El e2e no pasa por loadConfig: arma la integración directamente.
const fakeGoogle = await startFakeGoogle(E2E_GOOGLE_PORT);
const googleBase = `http://127.0.0.1:${E2E_GOOGLE_PORT}`;
const google = createGoogle({
  db,
  consoleURL,
  config: {
    enabled: true,
    clientId: "e2e-client-id",
    clientSecret: "e2e-client-secret",
    key: Buffer.alloc(32, 7).toString("base64"),
    redirectUri: `${consoleURL}/api/merchant/integrations/google/callback`,
    apiBase: `${googleBase}/calendar/v3`,
    tokenUrl: `${googleBase}/token`,
    authUrl: `${googleBase}/auth`,
    revokeUrl: `${googleBase}/revoke`,
  },
});
// pedidos: sin avisos por correo en los e2e (los de la consola de reservas tampoco los usan)
const orders = new OrderService({ db });
const runner = new AgentRunner({ db, bookings: new BookingService(db), knowledge, orders, vehicles: new VehicleService({ db }), chatPublicURL: `http://${chatHost}`, model: "claude-sonnet-5-5", llm });
// Instagram: siempre activo en el e2e, contra un Meta falso local (e2e/fake-meta.mjs) que además entrega webhooks firmados
// a la API. Como con Google, el e2e arma las piezas directamente (no pasa por loadConfig): las URL del falso solo existen
// aquí, nunca en un entorno desplegado. Con Unified Login los tokens de Instagram no se renuevan.
const metaBase = `http://127.0.0.1:${E2E_META_PORT}`;
const fakeMeta = await startFakeMeta({ port: E2E_META_PORT, appSecret: META_APP_SECRET, webhookUrl: `http://127.0.0.1:${E2E_PORT}/api/webhooks/instagram`, messengerWebhookUrl: `http://127.0.0.1:${E2E_PORT}/api/webhooks/messenger`, apiBase: `http://127.0.0.1:${E2E_PORT}` });
const integrationsKey = Buffer.alloc(32, 7).toString("base64");
const channelConnections = new ChannelConnectionService(db, integrationsKey);
const instagram = createInstagram({
  db,
  runner,
  connections: channelConnections,
  config: { appSecret: META_APP_SECRET, verifyToken: "e2e-verify-token", graphBase: metaBase },
  log: { info() {}, warn() {}, error: console.error },
});
// Messenger: el webhook, el adaptador y Facebook Login (con dos páginas) contra el mismo Meta falso
const messenger = createMessenger({
  db,
  runner,
  connections: channelConnections,
  config: { appSecret: META_APP_SECRET, verifyToken: "e2e-verify-token", graphBase: metaBase },
  log: { info() {}, warn() {}, error: console.error },
});
// WhatsApp por sitio (cuenta propia del negocio): el mismo Meta falso hace de WhatsApp Cloud API y entrega webhooks firmados
// con el App Secret de la conexión. Los recordatorios usan el reloj del Meta falso (/__test/clock): así el test fija "ahora"
// cerca de la hora de la reserva y el horario de descanso (08:00 a 21:00, hora del sitio) no depende de cuándo corra el e2e.
// El reloj solo lo usan los recordatorios y su trabajo: el resto (conversaciones, consentimiento, ventanas) sigue con el real.
const whatsappOwn = createWhatsAppOwn({
  db,
  runner,
  connections: channelConnections,
  config: { key: integrationsKey, graphVersion: "v23.0", graphBase: metaBase },
  log: { info() {}, warn() {}, error: console.error },
});
const waReminders = new WhatsAppReminderService({
  db,
  key: integrationsKey,
  sender: whatsappOwn.sender,
  graph: new WhatsAppGraphClient({ graphVersion: "v23.0", graphBase: metaBase }),
  clock: fakeMeta.now,
  log: { info() {}, warn() {}, error: console.error },
});
const instagramConnect = createInstagramConnect({
  db,
  connections: channelConnections,
  config: {
    appId: "e2e-meta-app-id",
    appSecret: META_APP_SECRET,
    configId: "1234567890",
    key: integrationsKey,
    redirectUri: `${consoleURL}/api/merchant/integrations/instagram/callback`,
    oauthBase: metaBase,
    graphBase: metaBase,
  },
});
const messengerConnect = createMessengerConnect({
  db,
  connections: channelConnections,
  config: {
    appId: "e2e-meta-app-id",
    appSecret: META_APP_SECRET,
    key: integrationsKey,
    redirectUri: `${consoleURL}/api/merchant/integrations/messenger/callback`,
    oauthBase: metaBase,
    graphBase: metaBase,
  },
});
const { app, background } = buildServer({
  whatsappOwn: { connections: whatsappOwn.service, pipeline: whatsappOwn.pipeline, sender: whatsappOwn.sender, reminders: waReminders },
  instagram,
  messenger,
  webChat: new WebChatProcessor({ db, runner, log: { info() {}, warn() {}, error: console.error } }),
  auth: { auth, authDb, db, trustedOrigins: [consoleURL], chatPublicURL: `http://${chatHost}`, consoleURL, knowledge, google: google.routes, instagramConnect: instagramConnect.routes, messengerConnect: messengerConnect.routes, whatsappConnect: { connections: whatsappOwn.service, reminders: waReminders }, channels: new ChannelDelivery([whatsappOwn.adapter, instagram.adapter, messenger.adapter], integrationsKey) },
  web: {
    hsts: false,
    connectSrc: [],
    sites: [
      { host: consoleHost, root: join(repo, "apps/console/dist"), frameable: false },
      { host: chatHost, root: join(repo, "apps/chat/dist"), frameable: true },
    ],
  },
});
const calendarJob = startCalendarJob({
  sync: google.sync,
  ...dbCalendarDue(db),
  log: { error: (err, message) => console.error(message, err) },
  background,
  intervalMs: CALENDAR_TICK_MS,
});
const whatsappJob = startWhatsAppJob({
  reminders: waReminders,
  ...dbWhatsAppDue(db),
  clock: fakeMeta.now,
  log: { error: (err, message) => console.error(message, err) },
  background,
  intervalMs: WHATSAPP_TICK_MS,
});
await app.listen({ port: E2E_PORT, host: "127.0.0.1" });
console.info(`E2E listo: consola ${consoleURL} · chat http://${chatHost}`);

const stop = async () => {
  calendarJob.stop();
  whatsappJob.stop();
  await fakeGoogle.close();
  await fakeMeta.close();
  await app.close();
  fixture.close();
  await Promise.all([db.end(), authDb.end(), admin.end()]);
  await postgres.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
