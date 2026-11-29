import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AgentRunner,
  BookingService,
  ChannelConnectionService,
  ChannelDelivery,
  ChannelInbound,
  ChannelSendError,
  InboundProcessor,
  withTenant,
  WHATSAPP_LAST_ERRORS,
  type WhatsAppSender,
  type WhatsAppSetup,
} from "@hablahora/core";
import { buildServer } from "../../src/server.js";
import { call, FAKE_MODEL, FakeLlm, findInHistory, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { connectBoth, hmac, makeOwn, ownBody, postOwn, silent, WA_OWN } from "../../../../test/support/whatsapp-own.js";
import { waPayload } from "../../../../test/support/wa-payload.js";

/**
 * WhatsApp por sitio de punta a punta: webhook por conexión -> pipeline común (compuertas, dedupe, un mensaje a la vez) ->
 * agente con herramientas reales -> envío por una Graph falsa con el token y el número de ESA conexión. Más: respuestas del
 * equipo, token rechazado, y convivencia con el webhook global (WA_*), que no puede tocar una conexión propia.
 */

const KEY = randomBytes(32).toString("base64");
const TUE = "2026-10-13";
const GLOBAL_SECRET = "secreto-global-de-la-plataforma";
const llm = new FakeLlm();
let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let own: ReturnType<typeof makeOwn>;
let setup: { a: WhatsAppSetup; b: WhatsAppSetup };
let runner: AgentRunner;
let originalPlan: string;
let now = new Date("2026-10-12T16:00:00Z"); // 12:00 en Nueva York
const servers: ReturnType<typeof buildServer>[] = [];
const tokenOf = (phone: string) => graph.numbers.get(phone)!.token;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
  originalPlan = (await admin.query("SELECT plan_id FROM tenants WHERE id = $1", [IDS.tenantA])).rows[0].plan_id;
  runner = new AgentRunner({ db: app, bookings: new BookingService(app, () => now), clock: () => now, model: FAKE_MODEL, llm: llm.client });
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
  await admin.query("UPDATE locations SET wa_phone_number_id = CASE id WHEN $1 THEN 'wa-111' ELSE 'wa-222' END", [IDS.locA]);
  now = new Date("2026-10-12T16:00:00Z");
  graph = new FakeWhatsAppGraph();
  own = makeOwn({ app, runner, key: KEY, graph, clock: () => now });
  servers.push(own.server);
  setup = await connectBoth(own.own, graph);
  llm.reset();
  llm.thinking = false;
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

let seq = 0;
/** Un mensaje del cliente al webhook de la conexión (firmado con su App Secret) y espera a que termine. */
async function wa(who: "a" | "b", text: string, steps: Step[] = [], o: { from?: string; id?: string; server?: ReturnType<typeof buildServer> } = {}) {
  llm.script = steps;
  const server = o.server ?? own.server;
  const raw = ownBody(WA_OWN[who].phone, { text, from: o.from, id: o.id ?? `wamid.f${++seq}` });
  const res = await postOwn(server, setup[who].webhookPath, raw, hmac(raw, WA_OWN[who].secret));
  expect(res.statusCode).toBe(200);
  await server.background.idle();
}
const bodies = () => graph.sends.map((s) => s.body.text.body as string);

describe("conversación completa por una conexión propia", () => {
  it("consulta, aparta y confirma: la reserva queda en la base y todo sale con el token y el número de SU conexión", async () => {
    await wa("a", "Mesa para 2 mañana 21:00", [
      call("check_availability", { service_id: IDS.cena, date: TUE, party_size: 2, preferred_time: "21:00" }),
      (p) => (expect(lastToolResult(p).options.map((o: any) => o.time)).toContain("21:00"), say("Tengo mesa a las 9:00 PM. ¿A nombre de quién?")(p)),
    ]);
    await wa("a", "A nombre de Rafael", [
      call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: "Rafael" }),
      (p) => (expect(lastToolResult(p)).toMatchObject({ held: true }), say("Mesa para 2, martes 13, 9:00 PM. ¿La confirmo?")(p)),
    ]);
    await wa("a", "Sí", [
      call("confirm_booking", (p) => ({ booking_id: findInHistory(p, "booking_id").booking_id })),
      (p) => (expect(lastToolResult(p)).toMatchObject({ confirmed: true }), say("¡Listo, Rafael!")(p)),
    ]);
    expect(llm.script).toHaveLength(0);
    expect(bodies()).toEqual(["Tengo mesa a las 9:00 PM. ¿A nombre de quién?", "Mesa para 2, martes 13, 9:00 PM. ¿La confirmo?", "¡Listo, Rafael!"]);
    expect(graph.sends.every((s) => s.phoneNumberId === WA_OWN.a.phone && s.auth === tokenOf(WA_OWN.a.phone) && s.body.to === "13055551234")).toBe(true);
    expect((await admin.query(`SELECT b.status, b.source, b.tenant_id, c.name, c.phone_e164, c.verified_via FROM bookings b JOIN customers c ON c.id = b.customer_id`)).rows).toEqual([
      { status: "confirmed", source: "whatsapp", tenant_id: IDS.tenantA, name: "Rafael", phone_e164: "+13055551234", verified_via: "whatsapp" },
    ]);
    // el acuse de lectura también va con el token de la conexión
    const reads = graph.calls.filter((c) => c.step === "read");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => c.auth === tokenOf(WA_OWN.a.phone) && c.path === `/${WA_OWN.a.phone}/messages`)).toBe(true);
    expect((await admin.query("SELECT DISTINCT channel FROM llm_usage")).rows).toEqual([{ channel: "whatsapp" }]);
  });

  it("cada negocio con su número, su token y sus datos: ninguno ve lo del otro", async () => {
    let a: any;
    let b: any;
    await wa("a", "¿Qué servicios tienen?", [call("list_services", {}), (p) => ((a = lastToolResult(p)), say("Mesas")(p))]);
    await wa("b", "¿Qué servicios tienen?", [call("list_services", {}), (p) => ((b = lastToolResult(p)), say("Cortes")(p))]);
    expect(a.services.map((s: any) => s.name)).toEqual(["Mesa cena"]);
    expect(b.services.map((s: any) => s.name)).toEqual(["Corte de pelo"]);
    expect(graph.sends.map((s) => [s.phoneNumberId, s.auth])).toEqual([
      [WA_OWN.a.phone, tokenOf(WA_OWN.a.phone)],
      [WA_OWN.b.phone, tokenOf(WA_OWN.b.phone)],
    ]);
    expect((await admin.query("SELECT tenant_id, location_id FROM conversations ORDER BY tenant_id")).rows).toEqual([
      { tenant_id: IDS.tenantA, location_id: IDS.locA },
      { tenant_id: IDS.tenantB, location_id: IDS.locB },
    ]);
  });

  it("nota de voz: aviso fijo sin pasar por el modelo", async () => {
    llm.script = [];
    const raw = ownBody(WA_OWN.a.phone, { type: "audio", id: "wamid.audio" });
    await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
    expect(bodies()).toEqual(["Por ahora solo puedo leer mensajes de texto. ¿Me lo escribes, por favor?"]);
  });
});

describe("compuertas de la base común", () => {
  it("negocio suspendido: texto fijo con su token, sin agente ni conversación", async () => {
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantA]);
    await wa("a", "hola");
    expect(llm.calls).toHaveLength(0);
    expect(bodies()).toEqual(["Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio."]);
    expect(graph.sends[0].auth).toBe(tokenOf(WA_OWN.a.phone));
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
  });

  it("límite mensual del plan: frena conversaciones nuevas y las abiertas siguen", async () => {
    const plan = await admin.query("INSERT INTO plans (name, max_conversations_per_month, max_active_staff, max_locations) VALUES ('Mini WA', 1, 5, 2) RETURNING id");
    await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, plan.rows[0].id]);
    try {
      await wa("a", "hola", [say("r1")], { from: "13055550001" });
      await wa("a", "hola", [], { from: "13055550002" });
      await wa("a", "sigo", [say("r1b")], { from: "13055550001" });
      expect(bodies()).toEqual(["r1", "En este momento no podemos atender más conversaciones nuevas. Por favor, contacta al negocio por otro medio.", "r1b"]);
    } finally {
      await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, originalPlan]);
      await admin.query("DELETE FROM plans WHERE id = $1", [plan.rows[0].id]);
    }
  });

  it("límite por cliente: avisa una vez y calla", async () => {
    const limited = makeOwn({ app, runner, key: KEY, graph, clock: () => now, rateLimit: { max: 2, windowMs: 60_000 } });
    servers.push(limited.server);
    for (let i = 1; i <= 4; i++) await wa("a", `mensaje ${i}`, i <= 2 ? [say(String(i))] : [], { server: limited.server, from: "13055559999" });
    expect(bodies()).toEqual(["1", "2", "Me estás escribiendo muy rápido y no alcanzo a responder todo. Espera unos minutos y sigo contigo."]);
  });

  it("tope por conexión: pasado el tope se descarta en silencio", async () => {
    // un pipeline con tope bajo: se arma a mano para fijar connectionCap
    const pipeline = new ChannelInbound({ db: app, runner, connections: new ChannelConnectionService(app, KEY), clock: () => now, log: silent, connectionCap: { max: 2, windowMs: 60_000 } });
    const server = buildServer({ whatsappOwn: { connections: own.own.service, pipeline, sender: own.own.sender } });
    servers.push(server);
    for (let i = 1; i <= 4; i++) await wa("a", `m${i}`, i <= 2 ? [say(String(i))] : [], { server, from: `1305555000${i}` });
    expect(bodies()).toEqual(["1", "2"]);
  });

  it("un reintento de Meta con el mismo id de mensaje se procesa una vez", async () => {
    llm.script = [say("uno")];
    const raw = ownBody(WA_OWN.a.phone, { id: "wamid.dup", text: "hola" });
    await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect(bodies()).toEqual(["uno"]);
    expect((await admin.query("SELECT provider, event_id FROM inbound_events")).rows).toEqual([{ provider: "whatsapp", event_id: "wamid.dup" }]);
  });
});

describe("respuestas del equipo desde la consola (ChannelDelivery)", () => {
  const delivery = () => new ChannelDelivery([own.own.adapter], KEY);
  async function conversation(): Promise<{ locationId: string; channel: string; externalId: string }> {
    return { locationId: IDS.locA, channel: "whatsapp", externalId: "+13055550001" };
  }

  it("envía con el número y el token de la conexión del sitio", async () => {
    const d = delivery();
    const plan = await withTenant(app, IDS.tenantA, async (tx) => d.prepare(tx, await conversation()));
    expect(plan.account).toEqual({ id: WA_OWN.a.phone, token: tokenOf(WA_OWN.a.phone) });
    await d.deliver(plan, "Hola, te escribe el equipo");
    expect(graph.sends).toHaveLength(1);
    expect(graph.sends[0]).toMatchObject({ phoneNumberId: WA_OWN.a.phone, auth: tokenOf(WA_OWN.a.phone), body: { to: "13055550001", text: { body: "Hola, te escribe el equipo" } } });
  });

  it("fuera de la ventana de 24 h (131047 de Meta): ChannelSendError con windowExpired", async () => {
    const d = delivery();
    const plan = await withTenant(app, IDS.tenantA, async (tx) => d.prepare(tx, await conversation()));
    graph.fail("send", 400, { error: { code: 131047, message: "Re-engagement message" } });
    const err = await d.deliver(plan, "Hola").catch((e) => e);
    expect(err).toBeInstanceOf(ChannelSendError);
    expect((err as ChannelSendError).windowExpired).toBe(true);
    // un rechazo que no es de token no toca la conexión
    expect((await admin.query("SELECT status FROM channel_connections WHERE location_id = $1", [IDS.locA])).rows).toEqual([{ status: "ok" }]);
  });

  it("conexión que no está 'ok': no se envía", async () => {
    await admin.query("UPDATE channel_connections SET status = 'expired' WHERE location_id = $1", [IDS.locA]);
    await expect(withTenant(app, IDS.tenantA, async (tx) => delivery().prepare(tx, await conversation()))).rejects.toBeInstanceOf(ChannelSendError);
    expect(graph.sends).toHaveLength(0);
  });

  it("el sitio sin conexión propia ni número antiguo no tiene cuenta para enviar", async () => {
    await own.own.service.disconnect(IDS.tenantB, IDS.locB);
    await admin.query("UPDATE locations SET wa_phone_number_id = NULL WHERE id = $1", [IDS.locB]);
    await expect(withTenant(app, IDS.tenantB, async (tx) => delivery().prepare(tx, { locationId: IDS.locB, channel: "whatsapp", externalId: "+1" }))).rejects.toBeInstanceOf(ChannelSendError);
  });
});

describe("token rechazado por Meta", () => {
  it("al enviar, la conexión queda vencida con un texto fijo; deja de recibir; la otra conexión no se toca", async () => {
    // el token de A deja de valer en Meta
    graph.numbers.get(WA_OWN.a.phone)!.token = "EAAG-token-revocado-0000";
    llm.script = [say("no llegará")];
    const raw = ownBody(WA_OWN.a.phone, { id: "wamid.revocado" });
    await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    await own.server.background.idle();
    const { rows } = await admin.query("SELECT location_id, status, last_error FROM channel_connections ORDER BY location_id");
    const byLoc = Object.fromEntries(rows.map((r) => [r.location_id, r]));
    expect(byLoc[IDS.locA]).toMatchObject({ status: "expired", last_error: WHATSAPP_LAST_ERRORS.tokenExpired });
    expect(byLoc[IDS.locB]).toMatchObject({ status: "ok", last_error: null });
    expect(JSON.stringify(rows)).not.toContain("Invalid OAuth");
    // ya no recibe, y reconectar con un token nuevo la deja en 'ok'
    const again = ownBody(WA_OWN.a.phone, { id: "wamid.otro" });
    expect((await postOwn(own.server, setup.a.webhookPath, again, hmac(again, WA_OWN.a.secret))).statusCode).toBe(401);
    graph.numbers.get(WA_OWN.a.phone)!.token = "EAAG-token-nuevo-0000000";
    await own.own.service.connect(IDS.tenantA, IDS.locA, { phoneNumberId: WA_OWN.a.phone, wabaId: WA_OWN.a.waba, accessToken: "EAAG-token-nuevo-0000000", appSecret: WA_OWN.a.secret });
    expect((await admin.query("SELECT status, last_error FROM channel_connections WHERE location_id = $1", [IDS.locA])).rows).toEqual([{ status: "ok", last_error: null }]);
    await wa("a", "hola de nuevo", [say("de vuelta")], { id: "wamid.nuevo" });
    expect(graph.sends.at(-1)).toMatchObject({ auth: "EAAG-token-nuevo-0000000" });
  });
});

describe("convivencia con el webhook global (variables WA_*)", () => {
  const legacySent: { phoneNumberId: string; to: string; body: string }[] = [];
  let both: ReturnType<typeof buildServer>;
  const legacyPost = async (phone: string, text: string, secret = GLOBAL_SECRET) => {
    const raw = JSON.stringify(waPayload({ phoneNumberId: phone, from: "13055557777", id: `wamid.g${++seq}`, text }));
    const res = await both.app.inject({ method: "POST", url: "/webhook", payload: raw, headers: { "content-type": "application/json", "x-hub-signature-256": hmac(raw, secret) } });
    await both.background.idle();
    return res;
  };

  beforeEach(() => {
    legacySent.length = 0;
    const sender: WhatsAppSender = { sendText: async (phoneNumberId, to, body) => void legacySent.push({ phoneNumberId, to, body }), markRead: async () => {} };
    const processor = new InboundProcessor({ db: app, runner, sender, clock: () => now, log: silent, connections: new ChannelConnectionService(app, KEY) });
    both = buildServer({
      whatsapp: { processor, appSecret: GLOBAL_SECRET, verifyToken: "verify-me" },
      whatsappOwn: { connections: own.own.service, pipeline: own.own.pipeline, sender: own.own.sender },
    });
    servers.push(both);
  });

  it("el camino global sigue funcionando para un sitio sin conexión propia (wa-222)", async () => {
    await own.own.service.disconnect(IDS.tenantB, IDS.locB);
    llm.script = [say("hola desde el global")];
    expect((await legacyPost("wa-222", "hola")).statusCode).toBe(200);
    expect(legacySent).toEqual([{ phoneNumberId: "wa-222", to: "+13055557777", body: "hola desde el global" }]);
    expect((await both.app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=9" })).body).toBe("9");
  });

  it("el webhook global no puede inyectar mensajes en un sitio con conexión propia (ni por su número ni por el antiguo)", async () => {
    llm.script = [say("no debería llegar")];
    await legacyPost(WA_OWN.a.phone, "por el número propio");
    await legacyPost("wa-111", "por el número antiguo del sitio");
    await legacyPost("wa-222", "por el número antiguo del otro sitio");
    expect(llm.calls).toHaveLength(0);
    expect(legacySent).toHaveLength(0);
    expect(graph.sends).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM conversations")).rows[0].n).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM inbound_events")).rows[0].n).toBe(0);
  });

  it("y el webhook por conexión no acepta el secreto global", async () => {
    const raw = ownBody(WA_OWN.a.phone);
    expect((await postOwn(both, setup.a.webhookPath, raw, hmac(raw, GLOBAL_SECRET))).statusCode).toBe(401);
    expect((await postOwn(both, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(200);
    await both.background.idle();
  });

  it("sin variables WA_*, solo con conexiones por sitio: /webhook no existe", async () => {
    expect((await own.server.app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=1" })).statusCode).toBe(404);
  });
});
