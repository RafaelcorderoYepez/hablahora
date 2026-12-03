import type Anthropic from "@anthropic-ai/sdk";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConversationDetail } from "@hablahora/contracts";
import {
  AgentRunner,
  BookingService,
  ChannelConnectionService,
  ChannelDelivery,
  EmailCodeService,
  MemoryEmailSender,
  merchantInbox,
  merchantRead,
  OrderService,
  withTenant,
} from "@hablahora/core";
import { createInstagram } from "../../src/instagram-setup.js";
import { buildServer } from "../../src/server.js";
import { call, FAKE_MODEL, FakeLlm, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { findInHistory } from "../../../../test/support/fake-llm.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { igPayload, igPayloadChanges, igSign, type IgEvent } from "../../../../test/support/instagram-payload.js";
import { enableOrders, type TestMenu } from "../../../../test/support/orders.js";

/**
 * Instagram de punta a punta (M2): el webhook firmado → pipeline común → agente con herramientas reales → envío por
 * una Graph API falsa (fetch inyectado). Reservas y pedidos con contacto sin verificar, paso a persona con ventana de
 * 24 h, errores de token, compuertas y aislamiento entre negocios.
 */

const SECRET = "meta-app-secret";
const VERIFY = "verifica-me";
const KEY = randomBytes(32).toString("base64");
const PATH = "/api/webhooks/instagram";
const GRAPH = "https://graph.facebook.com/v23.0";
const TUE = "2026-10-13";
const HOUR = 3_600_000;

let admin: pg.Pool;
let app: pg.Pool;
let now = new Date("2026-10-12T16:00:00Z");
let M: TestMenu;
let originalPlan: string;
const llm = new FakeLlm();
const silent = { info() {}, warn() {}, error() {} };
const servers: ReturnType<typeof buildServer>[] = [];

/** La Graph API falsa: anota cada envío y responde lo que diga `graphReply`. */
let graph: { url: string; auth: string; body: any }[];
let graphReply: () => Response;
/** mientras esté pendiente, los envíos a Meta esperan (para comprobar que el webhook no espera al agente) */
let graphGate: Promise<void> = Promise.resolve();
const ok = () => new Response(JSON.stringify({ recipient_id: "x", message_id: "m" }), { status: 200 });
const metaError = (status: number, error: object) => () => new Response(JSON.stringify({ error }), { status });
const fetchImpl = (async (url: string, init: RequestInit) => {
  await graphGate;
  graph.push({ url, auth: (init.headers as Record<string, string>).Authorization, body: JSON.parse(init.body as string) });
  return graphReply();
}) as unknown as typeof fetch;
const sentTexts = () => graph.map((g) => g.body.message.text as string);

let runner: AgentRunner;
let orders: OrderService;
const connections = () => new ChannelConnectionService(app, KEY);

function make(o: { rateLimit?: { max: number; windowMs: number }; usage?: unknown[] } = {}) {
  const ig = createInstagram({
    db: app,
    runner,
    connections: connections(),
    config: { appSecret: SECRET, verifyToken: VERIFY },
    clock: () => now,
    log: silent,
    rateLimit: o.rateLimit,
    onUsageWarning: o.usage ? (u) => void o.usage!.push(u) : undefined,
    fetchImpl,
  });
  const server = buildServer({ instagram: ig });
  servers.push(server);
  return { ig, server, delivery: new ChannelDelivery([ig.adapter], KEY) };
}
let main: ReturnType<typeof make>;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
  originalPlan = (await admin.query("SELECT plan_id FROM tenants WHERE id = $1", [IDS.tenantA])).rows[0].plan_id;
  const clock = () => now;
  orders = new OrderService({ db: app, clock });
  M = await enableOrders(admin, orders, { tenantId: IDS.tenantA, locationId: IDS.locA }, { scale: 0.1, types: ["pickup", "dine_in"], tables: ["Mesa 1"] });
  runner = new AgentRunner({
    db: app,
    bookings: new BookingService(app, clock),
    orders,
    emailCodes: new EmailCodeService({ db: app, email: new MemoryEmailSender() }),
    clock,
    model: FAKE_MODEL,
    llm: llm.client,
  });
  main = make();
});

afterAll(async () => {
  for (const s of servers) await s.app.close();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE channel_connections CASCADE");
  await admin.query("UPDATE tenants SET status = 'active', plan_id = $2 WHERE id = $1", [IDS.tenantA, originalPlan]);
  const svc = connections();
  await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "tok-1" });
  await svc.upsert(IDS.tenantB, { locationId: IDS.locB, provider: "instagram", accountId: "ig-2", token: "tok-2" });
  now = new Date("2026-10-12T16:00:00Z"); // 12:00 en Nueva York
  llm.reset();
  llm.thinking = false;
  graph = [];
  graphReply = ok;
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

// ---------- utilidades ----------

const post = (server: ReturnType<typeof buildServer>, raw: string, signature: string | null = igSign(raw, SECRET)) =>
  server.app.inject({
    method: "POST",
    url: PATH,
    payload: raw,
    headers: { "content-type": "application/json", ...(signature ? { "x-hub-signature-256": signature } : {}) },
  });

let mseq = 0;
/** Un mensaje del cliente al webhook (firmado) y espera a que termine el proceso en segundo plano. */
async function dm(text: string, steps: Step[] = [], o: IgEvent & { account?: string; server?: ReturnType<typeof buildServer> } = {}) {
  llm.script = steps;
  const first = llm.calls.length;
  const server = o.server ?? main.server;
  const res = await post(server, JSON.stringify(igPayload({ mid: `mid.t${++mseq}`, text, ...o }, o.account ?? "ig-1")));
  expect(res.statusCode).toBe(200);
  await server.background.idle();
  return llm.calls.slice(first);
}
const names = (p: Anthropic.MessageCreateParamsNonStreaming) => ((p.tools ?? []) as Anthropic.Tool[]).map((t) => t.name);
const convId = async (external = "igsid-1") =>
  (await admin.query("SELECT id FROM conversations WHERE external_id = $1 AND channel = 'instagram'", [external])).rows[0].id as string;

// ---------- webhook ----------

describe("webhook de Instagram", () => {
  it("la verificación de Meta responde el desafío solo con el token correcto", async () => {
    const q = (mode: string, token: string, challenge = "98765") => `${PATH}?hub.mode=${mode}&hub.verify_token=${token}&hub.challenge=${challenge}`;
    const okRes = await main.server.app.inject({ url: q("subscribe", VERIFY) });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toBe("98765");
    expect(okRes.headers["content-type"]).toContain("text/plain");
    for (const url of [q("subscribe", "otro"), q("unsubscribe", VERIFY), `${PATH}?hub.mode=subscribe&hub.challenge=1`, PATH]) {
      expect((await main.server.app.inject({ url })).statusCode).toBe(403);
    }
  });

  it("sin firma, con firma de otro secreto o de otro cuerpo: 401 y nada se procesa", async () => {
    const raw = JSON.stringify(igPayload({ text: "hola" }));
    llm.script = [say("no debería llegar")];
    expect((await post(main.server, raw, null)).statusCode).toBe(401);
    expect((await post(main.server, raw, igSign(raw, "otro-secreto"))).statusCode).toBe(401);
    expect((await post(main.server, raw, igSign(raw + " ", SECRET))).statusCode).toBe(401);
    expect((await post(main.server, raw, "sha256=00")).statusCode).toBe(401);
    await main.server.background.idle();
    expect(llm.calls).toHaveLength(0);
    expect(graph).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
  });

  it("firma válida: responde 200 de inmediato y procesa en segundo plano", async () => {
    let release!: () => void;
    graphGate = new Promise<void>((r) => (release = r));
    try {
      llm.script = [say("listo")];
      const res = await post(main.server, JSON.stringify(igPayload({ mid: "slow", text: "hola" })));
      expect(res.statusCode).toBe(200); // aunque la respuesta aún no salió hacia Meta
      expect(graph).toHaveLength(0);
      release();
      await main.server.background.idle();
      expect(sentTexts()).toEqual(["listo"]);
    } finally {
      release();
      graphGate = Promise.resolve();
    }
  });

  it("cuerpo que no es JSON o de otro objeto, bien firmado: 200 y nada pasa; sin Instagram configurado, la ruta no existe", async () => {
    expect((await post(main.server, "esto no es json")).statusCode).toBe(200);
    expect((await post(main.server, JSON.stringify({ object: "page", entry: [] }))).statusCode).toBe(200);
    expect((await post(main.server, "")).statusCode).toBe(200);
    await main.server.background.idle();
    expect(graph).toHaveLength(0);
    const bare = buildServer({});
    servers.push(bare);
    expect((await bare.app.inject({ url: `${PATH}?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1` })).statusCode).toBe(404);
    expect((await bare.app.inject({ method: "POST", url: PATH, payload: "{}", headers: { "content-type": "application/json" } })).statusCode).toBe(404);
  });

  it("el parser de cuerpo crudo no afecta al resto de la API", async () => {
    const res = await main.server.app.inject({ method: "POST", url: "/api/otra-cosa", payload: { a: 1 } });
    expect(res.statusCode).toBe(404); // sigue siendo una ruta inexistente, no un error de parser
  });
});

// ---------- lo que se ignora o se contesta con texto fijo ----------

describe("mensajes que no son texto de un cliente", () => {
  it("los ecos no crean conversación ni respuesta", async () => {
    await dm("lo escribió el negocio", [], { echo: true });
    expect(llm.calls).toHaveLength(0);
    expect(graph).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
  });

  it("nota de voz y fotos: un aviso fijo por cada una, sin pasar por el modelo", async () => {
    await dm("", [], { text: undefined, attachments: ["audio"] });
    await dm("", [], { text: undefined, attachments: ["image"] });
    expect(llm.calls).toHaveLength(0);
    expect(sentTexts()).toHaveLength(2);
    expect(sentTexts()[0]).toContain("solo puedo leer mensajes de texto");
    expect(graph[0]).toMatchObject({ url: `${GRAPH}/ig-1/messages`, auth: "Bearer tok-1", body: { recipient: { id: "igsid-1" } } });
  });

  it("un evento `template` sin texto que genera Instagram tras el mensaje del cliente se ignora: una sola respuesta, sin aviso ni mensaje extra", async () => {
    llm.script = [say("Anotado, gracias")];
    const t = (body: object) => post(main.server, JSON.stringify(body));
    expect((await t(igPayload({ mid: "mid.c1", text: "Soy Ana, 912345678, ana@example.com" }))).statusCode).toBe(200);
    await main.server.background.idle();
    expect((await t(igPayload({ mid: "mid.c2", attachments: ["template"] }))).statusCode).toBe(200);
    expect((await t(igPayloadChanges({ mid: "mid.c3", attachments: ["template"] }))).statusCode).toBe(200);
    await main.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect(sentTexts()).toEqual(["Anotado, gracias"]);
    expect(sentTexts().join("\n")).not.toContain("solo puedo leer");
    const msgs = (await admin.query("SELECT role, content FROM conversation_messages WHERE conversation_id = $1 AND role = 'user'", [await convId()])).rows;
    expect(msgs).toHaveLength(1);
    expect(JSON.stringify(msgs)).not.toContain("no soportado");
  });

  it("respuesta a una historia: el modelo la recibe con su nota", async () => {
    const [c] = await dm("¿Tienen de esas?", [say("Sí, cuéntame")], { story: true });
    expect(JSON.stringify(c.messages)).toContain("[respuesta a una historia] ¿Tienen de esas?");
  });

  it("Unified Login: el webhook en la forma `changes[]` (firmado) se atiende de punta a punta y se responde al IGSID", async () => {
    llm.script = [say("Hola, te escucho")];
    const res = await post(main.server, JSON.stringify(igPayloadChanges({ mid: "mid.chg1", from: "igsid-chg", text: "Hola" })));
    expect(res.statusCode).toBe(200);
    await main.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect(sentTexts()).toEqual(["Hola, te escucho"]);
    expect(graph[0]).toMatchObject({ url: `${GRAPH}/ig-1/messages`, body: { recipient: { id: "igsid-chg" } } });
    // un reintento con el mismo mid no se procesa otra vez
    await post(main.server, JSON.stringify(igPayloadChanges({ mid: "mid.chg1", from: "igsid-chg", text: "Hola" })));
    await main.server.background.idle();
    expect(llm.calls).toHaveLength(1);
  });

  it("un reintento de Meta con el mismo mid se procesa una vez", async () => {
    llm.script = [say("uno")];
    const raw = JSON.stringify(igPayload({ mid: "mid.dup", text: "hola" }));
    await post(main.server, raw);
    await post(main.server, raw);
    await main.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect(graph).toHaveLength(1);
  });

  it("varios mensajes de un lote se atienden en orden", async () => {
    llm.script = [say("r1"), say("r2")];
    const raw = JSON.stringify(igPayload([{ mid: "b1", text: "uno" }, { mid: "b2", text: "dos" }]));
    expect((await post(main.server, raw)).statusCode).toBe(200);
    await main.server.background.idle();
    expect(sentTexts()).toEqual(["r1", "r2"]);
  });
});

// ---------- reservas ----------

describe("reservar por Instagram", () => {
  const book = (contact: Record<string, unknown>): Step[] => [
    call("check_availability", { service_id: IDS.cena, date: TUE, party_size: 2, preferred_time: "21:00" }),
    (p) => {
      expect(lastToolResult(p).options.map((o: any) => o.time)).toContain("21:00");
      return say("Tengo mesa para 2 mañana a las 9:00 PM. ¿A nombre de quién?")(p);
    },
  ];
  const hold = (contact: Record<string, unknown>, check: (r: any) => void): Step[] => [
    call("save_customer_contact", contact),
    (p) => (check(lastToolResult(p)), call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: contact.name })(p)),
    (p) => (expect(lastToolResult(p)).toMatchObject({ held: true }), say("Resumen: mesa para 2, martes 13 a las 9:00 PM. ¿La confirmo?")(p)),
  ];
  const confirm = (): Step[] => [
    call("confirm_booking", (p) => ({ booking_id: findInHistory(p, "booking_id").booking_id })),
    (p) => (expect(lastToolResult(p)).toMatchObject({ confirmed: true }), say("¡Listo! Te esperamos.")(p)),
  ];

  it("nombre y teléfono: reserva confirmada con source 'instagram' y cliente sin teléfono verificado", async () => {
    const first = await dm("Mesa para 2 mañana a las 9 de la noche", book({}));
    // herramientas: contacto sí; códigos por correo no (aunque el servicio exista); lo de siempre
    expect(names(first[0])).toEqual(expect.arrayContaining(["check_availability", "hold_slot", "confirm_booking", "save_customer_contact", "request_human"]));
    expect(names(first[0])).not.toContain("request_email_code");
    expect(names(first[0])).not.toContain("verify_email_code");
    expect(JSON.stringify(first[0].system)).toContain("Eres el asistente de Instagram");

    await dm("Soy Rafael, mi cel es 305 555 1234", hold({ name: "Rafael", phone: "+13055551234" }, (r) => expect(r).toMatchObject({ saved: true, phone: "+13055551234" })));
    await dm("Sí, confírmala", confirm());

    expect(llm.script).toHaveLength(0);
    expect(sentTexts()).toEqual([
      "Tengo mesa para 2 mañana a las 9:00 PM. ¿A nombre de quién?",
      "Resumen: mesa para 2, martes 13 a las 9:00 PM. ¿La confirmo?",
      "¡Listo! Te esperamos.",
    ]);
    expect(graph.every((g) => g.auth === "Bearer tok-1" && g.body.recipient.id === "igsid-1")).toBe(true);

    const { rows } = await admin.query(
      `SELECT b.status, b.source, c.name, c.phone_e164, c.email, c.verified_via
         FROM bookings b JOIN customers c ON c.id = b.customer_id`,
    );
    expect(rows).toEqual([{ status: "confirmed", source: "instagram", name: "Rafael", phone_e164: "+13055551234", email: null, verified_via: null }]);
    const conv = await admin.query("SELECT channel, external_id, customer_id FROM conversations");
    expect(conv.rows).toMatchObject([{ channel: "instagram", external_id: "igsid-1" }]);
    expect(conv.rows[0].customer_id).toBeTruthy();
    expect((await admin.query("SELECT DISTINCT channel FROM llm_usage")).rows).toEqual([{ channel: "instagram" }]);
  });

  it("solo email (sin teléfono): también reserva", async () => {
    await dm("Mesa para 2 mañana 21:00", book({}));
    await dm("Soy Ana, mi correo es Ana@Example.com", hold({ name: "Ana", email: "Ana@Example.com" }, (r) => expect(r).toMatchObject({ saved: true, phone: null, email: "ana@example.com" })));
    await dm("sí", confirm());
    const { rows } = await admin.query(
      `SELECT b.status, b.source, c.phone_e164, c.email, c.verified_via FROM bookings b JOIN customers c ON c.id = b.customer_id`,
    );
    expect(rows).toEqual([{ status: "confirmed", source: "instagram", phone_e164: null, email: "ana@example.com", verified_via: null }]);
  });

  it("sin contacto no se aparta: hold_slot pide nombre y teléfono o email; con solo el nombre no hay cliente", async () => {
    let r1: any;
    let r2: any;
    await dm("reservar", [
      call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: "Rafa" }),
      (p) => ((r1 = lastToolResult(p)), call("save_customer_contact", { name: "Rafa" })(p)),
      (p) => ((r2 = lastToolResult(p)), say("¿Me das un teléfono o un correo?")(p)),
    ]);
    expect(r1).toMatchObject({ held: false, reason: "customer_contact_required", missing: ["name", "phone", "email"] });
    expect(r2).toMatchObject({ saved: false, reason: "contact_required" });
    expect((await admin.query("SELECT count(*)::int AS n FROM bookings")).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM customers")).rows[0].n).toBe(0);
  });

  it("un teléfono inválido se rechaza con el mensaje de siempre", async () => {
    let r: any;
    await dm("mi cel es 12", [call("save_customer_contact", { name: "Rafa", phone: "12" }), (p) => ((r = lastToolResult(p)), say("Ese teléfono no parece válido")(p))]);
    expect(r).toMatchObject({ saved: false, reason: "invalid_phone" });
  });

  it("cada conversación ve y gestiona solo lo que reservó ella", async () => {
    await dm("Mesa para 2 mañana 21:00", book({}));
    await dm("Soy Rafael +13055551234", hold({ name: "Rafael", phone: "+13055551234" }, () => {}));
    await dm("sí", confirm());
    const bookingId = (await admin.query("SELECT id FROM bookings")).rows[0].id as string;

    let mine: any;
    let cancel: any;
    // otro cliente de Instagram (aunque diga el mismo teléfono): no ve ni cancela la reserva ajena
    await dm(
      "Soy yo, cancela mi reserva",
      [
        call("save_customer_contact", { name: "Impostor", phone: "+13055551234" }),
        call("list_my_bookings", {}),
        (p) => ((mine = lastToolResult(p)), call("cancel_booking", { booking_id: bookingId })(p)),
        (p) => ((cancel = lastToolResult(p)), say("No encuentro esa reserva")(p)),
      ],
      { from: "igsid-2" },
    );
    expect(mine.bookings).toEqual([]);
    expect(cancel).toMatchObject({ cancelled: false });
    expect((await admin.query("SELECT status FROM bookings WHERE id = $1", [bookingId])).rows[0].status).toBe("confirmed");

    // la dueña, desde su conversación, sí la ve
    let own: any;
    await dm("¿Qué tengo reservado?", [call("list_my_bookings", {}), (p) => ((own = lastToolResult(p)), say("Mesa para 2")(p))]);
    expect(own.bookings).toHaveLength(1);
  });

  it("el modelo nunca recibe el id de Instagram, el negocio, el sitio ni la cuenta", async () => {
    await dm("Mesa para 2 mañana 21:00", book({}));
    await dm("Soy Rafael +13055551234", hold({ name: "Rafael", phone: "+13055551234" }, () => {}));
    const wire = JSON.stringify(llm.calls.map((c) => ({ system: c.system, tools: c.tools, messages: c.messages })));
    for (const secret of ["igsid-1", IDS.tenantA, IDS.locA, "ig-1", "tok-1", SECRET]) expect(wire).not.toContain(secret);
    // la herramienta de contacto no acepta nada de eso
    const tool = (llm.calls[0].tools as any[]).find((t) => t.name === "save_customer_contact");
    expect(Object.keys(tool.input_schema.properties).sort()).toEqual(["email", "name", "phone"]);
    expect(tool.input_schema.additionalProperties).toBe(false);
  });
});

// ---------- pedidos ----------

describe("pedir por Instagram", () => {
  const items = () => [{ item_id: M.margarita, quantity: 1, option_ids: [M.grande] }];

  it("sin contacto no se confirma; con nombre y email el pedido queda confirmado sin teléfono", async () => {
    let first: any;
    let second: any;
    let quoted: any;
    await dm("quiero una pizza para retirar", [
      call("get_menu", {}),
      call("quote_order", { type: "pickup", contact_name: "Sam", items: items() }),
      (p) => ((first = lastToolResult(p)), call("confirm_order", () => ({ order_id: first.order_id }))(p)),
      (p) => ((second = lastToolResult(p)), say("Necesito un teléfono o un correo")(p)),
    ]);
    expect(first).toMatchObject({ quoted: true, missing_contact: ["phone"] });
    expect(second).toMatchObject({ confirmed: false, reason: "contact_required" });

    await dm("mi correo es sam@example.com", [
      call("save_customer_contact", { name: "Sam", email: "sam@example.com" }),
      call("quote_order", { type: "pickup", contact_name: "Sam", items: items() }),
      (p) => ((quoted = lastToolResult(p)), say("Total listo. ¿Confirmo?")(p)),
    ]);
    expect(quoted).toMatchObject({ quoted: true, missing_contact: [] });
    await dm("sí", [
      call("confirm_order", () => ({ order_id: quoted.order_id })),
      (p) => say(`Pedido #${lastToolResult(p).order_number} confirmado.`)(p),
    ]);
    expect(sentTexts().at(-1)).toBe("Pedido #1 confirmado.");
    const [o] = (await admin.query("SELECT status, number, contact_name, contact_phone, contact_email, total, conversation_id FROM orders")).rows;
    expect(o).toMatchObject({ status: "new", number: 1, contact_name: "Sam", contact_phone: null, contact_email: "sam@example.com", total: 1200 });
    expect(o.conversation_id).toBe(await convId());
  });

  it("con nombre y teléfono también, y la conversación solo ve sus pedidos", async () => {
    let q: any;
    await dm("pizza para retirar", [
      call("save_customer_contact", { name: "Sam", phone: "+13055550001" }),
      call("quote_order", { type: "pickup", contact_name: "Sam", items: items() }),
      (p) => ((q = lastToolResult(p)), call("confirm_order", () => ({ order_id: q.order_id }))(p)),
      (p) => say(`Pedido #${lastToolResult(p).order_number} listo.`)(p),
    ]);
    expect((await admin.query("SELECT contact_phone, contact_email FROM orders")).rows).toEqual([{ contact_phone: "+13055550001", contact_email: null }]);
    let status: any;
    await dm("¿cómo va mi pedido?", [call("get_order_status", {}), (p) => ((status = lastToolResult(p)), say("En preparación")(p))], { from: "igsid-2" });
    expect(JSON.stringify(status)).not.toContain("Sam");
    expect(status.orders ?? []).toEqual([]);
  });
});

// ---------- paso a persona ----------

describe("paso a una persona y respuesta del equipo", () => {
  async function toHandoff() {
    await dm("quiero hablar con alguien", [call("request_human", { reason: "Pide una persona" }), say("Te comunico con el equipo.")]);
    return convId();
  }
  const reply = (id: string, at: Date, text = "Hola, te escribe Camila del equipo") =>
    merchantInbox.staffReply(app, IDS.tenantA, { conversationId: id, userId: "u-1", text, now: at }, main.delivery);
  const stored = async (id: string) => (await admin.query("SELECT content FROM conversation_messages WHERE conversation_id = $1 AND author = 'staff'", [id])).rows;

  it("el agente calla; el equipo responde dentro de 24 h por la Graph API con el token del sitio", async () => {
    const id = await toHandoff();
    await dm("¿hola? ¿alguien?");
    expect(llm.calls).toHaveLength(2); // el agente no se volvió a llamar
    graph = [];
    await reply(id, new Date(now.getTime() + 23 * HOUR));
    expect(graph).toEqual([
      { url: `${GRAPH}/ig-1/messages`, auth: "Bearer tok-1", body: { recipient: { id: "igsid-1" }, message: { text: "Hola, te escribe Camila del equipo" } } },
    ]);
    expect(await stored(id)).toHaveLength(1);
  });

  it("pasadas las 24 h no se envía ni se guarda; si el cliente vuelve a escribir, la ventana se reabre", async () => {
    const id = await toHandoff();
    graph = [];
    await expect(reply(id, new Date(now.getTime() + 25 * HOUR))).rejects.toMatchObject({ code: "conflict", reason: "reply_window_expired" });
    expect(graph).toHaveLength(0);
    expect(await stored(id)).toHaveLength(0);

    now = new Date(now.getTime() + 30 * HOUR);
    await dm("¿me escriben?"); // en handoff: solo se guarda
    await reply(id, new Date(now.getTime() + HOUR));
    expect(graph).toHaveLength(1);
    expect(await stored(id)).toHaveLength(1);
  });

  it("una respuesta larga del equipo también se parte a 1000 bytes", async () => {
    const id = await toHandoff();
    graph = [];
    const long = Array.from({ length: 30 }, (_, i) => `Punto ${i}: ñandú 😀 ¡gracias!`).join(" ");
    await reply(id, now, long);
    expect(graph.length).toBeGreaterThan(1);
    for (const t of sentTexts()) expect(Buffer.byteLength(t, "utf8")).toBeLessThanOrEqual(1000);
    expect(sentTexts().join(" ").replace(/\s+/g, " ")).toBe(long);
  });

  it("el detalle de la conversación en la consola funciona sin teléfono ni nombre, y muestra el contacto que dejó el agente", async () => {
    const id = await toHandoff();
    const detail = async () => ConversationDetail.parse(await withTenant(app, IDS.tenantA, (tx) => merchantRead.getConversationDetail(tx, id)));
    const before = await detail();
    expect(before.conversation).toMatchObject({ channel: "instagram", handoff: true, customer: null });
    // el agente guardó un contacto con solo correo
    const c = await admin.query("INSERT INTO customers (tenant_id, name, email) VALUES ($1, 'Ana', 'ana@example.com') RETURNING id", [IDS.tenantA]);
    await admin.query("UPDATE conversations SET customer_id = $1 WHERE id = $2", [c.rows[0].id, id]);
    const after = await detail();
    expect(after.conversation.customer).toMatchObject({ name: "Ana", email: "ana@example.com", phone: null });
  });
});

// ---------- errores de Meta ----------

describe("errores de la Graph API", () => {
  const status = async () => (await admin.query("SELECT status, last_error FROM channel_connections WHERE external_account_id = 'ig-1'")).rows[0];

  it("token vencido (190): la conexión queda 'expired' con el motivo, y los mensajes siguientes se ignoran", async () => {
    graphReply = metaError(400, { message: "Session has expired", type: "OAuthException", code: 190, error_subcode: 463 });
    await dm("hola", [say("respuesta que no se puede entregar")]);
    expect(await status()).toMatchObject({ status: "expired", last_error: expect.stringContaining("venció") });
    expect(JSON.stringify(await status())).not.toContain("Session has expired"); // el texto de Meta no se guarda
    expect(JSON.stringify(await status())).not.toContain("tok-1"); // el token nunca se anota

    graphReply = ok;
    graph = [];
    await dm("¿sigues ahí?", [say("no debería contestar")]);
    expect(graph).toHaveLength(0);
    expect(llm.script).toHaveLength(1); // el modelo ni se llamó

    // al reconectar (upsert) vuelve a atender
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "tok-nuevo" });
    llm.script = [];
    await dm("hola otra vez", [say("¡de vuelta!")]);
    expect(graph.map((g) => [g.auth, g.body.message.text])).toEqual([["Bearer tok-nuevo", "¡de vuelta!"]]);
  });

  it("un error de permisos (200) falla ese envío sin tocar la conexión; HTTP 401 la deja 'expired'", async () => {
    graphReply = metaError(403, { message: "Permissions error", code: 200 });
    await dm("hola", [say("x")]);
    expect(await status()).toMatchObject({ status: "ok", last_error: null }); // p. ej. "Permitir acceso a los mensajes" apagado
    graphReply = () => new Response("unauthorized", { status: 401 });
    await dm("hola", [say("x")]);
    expect(await status()).toMatchObject({ status: "expired" });
  });

  it("límite de uso (429), caída de Meta (5xx) o un rechazo ajeno al token no tocan la conexión", async () => {
    for (const reply of [() => new Response("{}", { status: 429 }), () => new Response("boom", { status: 503 }), metaError(400, { code: 100, message: "param" })]) {
      graphReply = reply;
      await dm("hola", [say("x")]);
      expect(await status()).toMatchObject({ status: "ok", last_error: null });
    }
  });

  it("con la conexión caída, el equipo no puede responder desde la consola (channel_send_failed)", async () => {
    await dm("quiero hablar con alguien", [call("request_human", { reason: "x" }), say("ok")]);
    const id = await convId();
    graph = [];
    graphReply = metaError(400, { code: 190, error_subcode: 463, message: "expired" });
    await expect(merchantInbox.staffReply(app, IDS.tenantA, { conversationId: id, userId: "u", text: "hola", now }, main.delivery)).rejects.toMatchObject({
      reason: "channel_send_failed",
    });
    expect(await status()).toMatchObject({ status: "expired" });
    graphReply = ok;
    graph = [];
    await expect(merchantInbox.staffReply(app, IDS.tenantA, { conversationId: id, userId: "u", text: "hola", now }, main.delivery)).rejects.toMatchObject({
      reason: "channel_send_failed", // la conexión ya no está activa: ni siquiera se intenta
    });
    expect(graph).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversation_messages WHERE author = 'staff'")).rows[0].n).toBe(0);
  });

  it("la respuesta larga del agente se parte a 1000 bytes (tildes, emojis)", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `Opción ${i}: ñandú 😀 áéíóú`).join(" ");
    await dm("hola", [say(long)]);
    expect(graph.length).toBeGreaterThan(2);
    for (const t of sentTexts()) expect(Buffer.byteLength(t, "utf8")).toBeLessThanOrEqual(1000);
    expect(sentTexts().join(" ").replace(/\s+/g, " ")).toBe(long);
  });
});

// ---------- compuertas y aislamiento ----------

describe("compuertas de la base común en Instagram", () => {
  it("negocio suspendido: texto fijo, sin agente ni conversación", async () => {
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantA]);
    await dm("hola");
    expect(llm.calls).toHaveLength(0);
    expect(sentTexts()).toEqual(["Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio."]);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
  });

  it("límite mensual del plan: frena conversaciones nuevas y las abiertas siguen", async () => {
    const plan = await admin.query("INSERT INTO plans (name, max_conversations_per_month, max_active_staff, max_locations) VALUES ('Mini IG', 1, 5, 2) RETURNING id");
    await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, plan.rows[0].id]);
    try {
      await dm("hola", [say("r1")], { from: "igsid-a" });
      await dm("hola", [], { from: "igsid-b" });
      await dm("sigo", [say("r1b")], { from: "igsid-a" });
      expect(sentTexts()).toEqual(["r1", "En este momento no podemos atender más conversaciones nuevas. Por favor, contacta al negocio por otro medio.", "r1b"]);
    } finally {
      await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, originalPlan]);
      await admin.query("DELETE FROM plans WHERE id = $1", [plan.rows[0].id]);
    }
  });

  it("límite por cliente: avisa una vez y calla", async () => {
    const limited = make({ rateLimit: { max: 2, windowMs: 60_000 } });
    for (let i = 1; i <= 4; i++) await dm(`mensaje ${i}`, i <= 2 ? [say(String(i))] : [], { server: limited.server, mid: `mid.r${i}`, from: "spam" });
    expect(sentTexts()).toEqual(["1", "2", "Me estás escribiendo muy rápido y no alcanzo a responder todo. Espera unos minutos y sigo contigo."]);
  });
});

describe("aislamiento entre negocios y sitios", () => {
  it("cada cuenta atiende a su negocio: el mismo cliente en dos negocios son dos conversaciones", async () => {
    let a: any;
    let b: any;
    await dm("¿qué servicios tienen?", [call("list_services", {}), (p) => ((a = lastToolResult(p)), say("Mesas")(p))], { account: "ig-1" });
    await dm("¿qué servicios tienen?", [call("list_services", {}), (p) => ((b = lastToolResult(p)), say("Cortes")(p))], { account: "ig-2" });
    expect(a.services.map((s: any) => s.name)).toEqual(["Mesa cena"]);
    expect(b.services.map((s: any) => s.name)).toEqual(["Corte de pelo"]);
    const { rows } = await admin.query("SELECT tenant_id, location_id, external_id FROM conversations ORDER BY tenant_id");
    expect(rows).toEqual([
      { tenant_id: IDS.tenantA, location_id: IDS.locA, external_id: "igsid-1" },
      { tenant_id: IDS.tenantB, location_id: IDS.locB, external_id: "igsid-1" },
    ]);
    // cada respuesta salió con el token de su negocio
    expect(graph.map((g) => [g.url, g.auth])).toEqual([
      [`${GRAPH}/ig-1/messages`, "Bearer tok-1"],
      [`${GRAPH}/ig-2/messages`, "Bearer tok-2"],
    ]);
  });

  it("una cuenta que no está conectada (ni la de WhatsApp, 'wa-111') no resuelve ningún negocio", async () => {
    await dm("hola", [], { account: "ig-desconocida" });
    await dm("hola", [], { account: "wa-111" });
    expect(llm.calls).toHaveLength(0);
    expect(graph).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
  });

  it("una cuenta conectada como WhatsApp no recibe mensajes de Instagram con ese id", async () => {
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "solo-wa", token: "t" });
    await dm("hola", [], { account: "solo-wa" });
    expect(llm.calls).toHaveLength(0);
  });
});
