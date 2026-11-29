import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, BookingService, type WhatsAppSetup } from "@hablahora/core";
import type { buildServer } from "../../src/server.js";
import { FAKE_MODEL, FakeLlm, call, say, type Step } from "../../../../test/support/fake-llm.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { connectBoth, hmac, makeOwn, ownBody, postOwn, WA_OWN } from "../../../../test/support/whatsapp-own.js";

/**
 * Consentimiento (BAJA/ALTA, "sí" preguntado por el agente, escribir por WhatsApp) frente a las compuertas del pipeline y a
 * las fichas con el mismo teléfono. Cada caso reproduce un escenario de la revisión.
 */

const KEY = randomBytes(32).toString("base64");
const llm = new FakeLlm();
const CLIENT = "13055551234";
const PHONE = "+13055551234";
let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let setup: { a: WhatsAppSetup; b: WhatsAppSetup };
let runner: AgentRunner;
let now = new Date("2026-10-12T16:00:00Z");
const servers: ReturnType<typeof buildServer>[] = [];
let own: ReturnType<typeof makeOwn>;

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const bodies = () => graph.sends.filter((s) => s.body.type === "text").map((s) => s.body.text.body as string);
const rows = () => q("SELECT * FROM customers WHERE phone_e164 = $1 ORDER BY verified_via NULLS LAST", [PHONE]);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
  runner = new AgentRunner({ db: app, bookings: new BookingService(app, () => now), clock: () => now, model: FAKE_MODEL, llm: llm.client });
});
afterAll(async () => {
  for (const s of servers) await s.app.close();
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE channel_connections, whatsapp_template_settings, booking_reminders CASCADE");
  await admin.query("UPDATE locations SET default_locale = 'es'");
  now = new Date("2026-10-12T16:00:00Z");
  graph = new FakeWhatsAppGraph();
  llm.reset();
  llm.thinking = false;
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

async function boot(o: { rateLimit?: { max: number; windowMs: number }; connectionCap?: { max: number; windowMs: number } } = {}) {
  own = makeOwn({ app, runner, key: KEY, graph, clock: () => now, ...o });
  servers.push(own.server);
  setup = await connectBoth(own.own, graph);
}

let seq = 0;
async function wa(text: string, steps: Step[] = [], from = CLIENT) {
  llm.script = steps;
  const raw = ownBody(WA_OWN.a.phone, { text, from, id: `wamid.g${++seq}` });
  const res = await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
  expect(res.statusCode).toBe(200);
  await own.server.background.idle();
}

describe("la baja no depende de las compuertas", () => {
  beforeEach(async () => {
    await q("INSERT INTO customers (tenant_id, phone_e164, name, verified_via, whatsapp_optin_at, whatsapp_optin_source) VALUES ($1, $2, 'Rafa', 'whatsapp', now() - interval '1 day', 'whatsapp_chat')", [IDS.tenantA, PHONE]);
  });

  it("con el límite por cliente alcanzado", async () => {
    await boot({ rateLimit: { max: 1, windowMs: 60_000 } });
    await wa("hola", [say("hola")]);
    await wa("BAJA");
    expect((await rows())[0].whatsapp_optout_at).not.toBeNull();
  });

  it("con el tope por conexión alcanzado", async () => {
    await boot({ connectionCap: { max: 1, windowMs: 60_000 } });
    await wa("hola", [say("hola")], "13055550009");
    await wa("BAJA");
    expect((await rows())[0].whatsapp_optout_at).not.toBeNull();
  });

  it("con el límite mensual del plan alcanzado (conversación nueva)", async () => {
    await boot();
    const original = (await q("SELECT plan_id FROM tenants WHERE id = $1", [IDS.tenantA]))[0].plan_id;
    const plan = await q("INSERT INTO plans (name, max_conversations_per_month, max_active_staff, max_locations) VALUES ('Mini consent', 1, 5, 2) RETURNING id");
    await q("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, plan[0].id]);
    try {
      await wa("hola", [say("hola")], "13055550001"); // la primera conversación agota el plan
      await wa("BAJA"); // conversación nueva: el aviso de límite, pero la baja queda
      expect((await rows())[0].whatsapp_optout_at).not.toBeNull();
      expect(bodies().at(-1)).toContain("no podemos atender más conversaciones nuevas");
    } finally {
      await q("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, original]);
      await q("DELETE FROM plans WHERE id = $1", [plan[0].id]);
    }
  });

  it("con el negocio suspendido; y ALTA también se registra", async () => {
    await boot();
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantA]);
    try {
      await wa("BAJA");
      expect((await rows())[0].whatsapp_optout_at).not.toBeNull();
      await wa("ALTA");
      expect((await rows())[0]).toMatchObject({ whatsapp_optout_at: null, whatsapp_optin_source: "whatsapp_chat" });
    } finally {
      await q("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantA]);
    }
  });

  it("el aviso fijo sigue limitado: la confirmación no inunda (una vez por exceso)", async () => {
    await boot({ rateLimit: { max: 1, windowMs: 60_000 } });
    await wa("hola", [say("hola")]);
    await wa("BAJA");
    await wa("STOP");
    expect(bodies().filter((b) => b.startsWith("Me estás escribiendo"))).toHaveLength(1);
  });
});

describe("escribir por WhatsApp no deshace una baja de otra ficha del mismo teléfono", () => {
  it("una ficha creada por el chat web después de la baja no recibe consentimiento", async () => {
    await boot();
    await q("INSERT INTO customers (tenant_id, phone_e164, name, verified_via, whatsapp_optin_at, whatsapp_optin_source) VALUES ($1, $2, 'Rafa', 'whatsapp', now() - interval '1 day', 'whatsapp_chat')", [IDS.tenantA, PHONE]);
    await wa("BAJA");
    // el chat web crea una ficha nueva (sin verificar) con el mismo teléfono
    await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, $2, 'Web')", [IDS.tenantA, PHONE]);
    await wa("hola de nuevo", [say("hola")]);
    const all = await rows();
    expect(all).toHaveLength(2);
    for (const r of all) expect(r.whatsapp_optin_at === null || r.whatsapp_optout_at !== null, "sin consentimiento nuevo").toBe(true);
    expect(all.find((r) => r.verified_via === null).whatsapp_optin_at).toBeNull();
    // solo ALTA lo devuelve, y entonces vale
    await wa("ALTA");
    expect((await rows()).every((r) => r.whatsapp_optout_at === null && r.whatsapp_optin_at !== null)).toBe(true);
  });
});

describe("el 'sí' preguntado por el agente nunca revierte una baja", () => {
  const enable = async () => {
    await boot();
    await own.own.reminders.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "recordatorio_v1", language: "es", enabled: true });
  };
  async function ask(phone: string, ext: string) {
    const [{ id }] = await q("INSERT INTO conversations (tenant_id, location_id, channel, external_id, last_customer_message_at) VALUES ($1, $2, 'instagram', $3, $4) RETURNING id", [IDS.tenantB, IDS.locB, ext, now]);
    llm.script = [call("save_customer_contact", { name: "Rosa", phone, whatsapp_reminders: true }), say("ok")];
    await runner.handleCustomerText({ conversationId: id, tenantId: IDS.tenantB, text: "mi teléfono", waMessageId: `m${++seq}` });
  }
  const mine = (phone: string) => q("SELECT * FROM customers WHERE phone_e164 = $1 ORDER BY created_at", [phone]);

  it("con una baja anterior de ese número, el sí del agente se ignora", async () => {
    await enable();
    await q("INSERT INTO customers (tenant_id, phone_e164, verified_via, whatsapp_optout_at) VALUES ($1, '+13055550077', 'whatsapp', now() - interval '1 day')", [IDS.tenantB]);
    await ask("+13055550077", "ig-1");
    const all = await mine("+13055550077");
    expect(all).toHaveLength(2);
    expect(all.every((r) => r.whatsapp_optin_at === null)).toBe(true);
  });

  it("sin baja previa el sí registra el consentimiento (origen agent_asked)", async () => {
    await enable();
    await ask("+13055550078", "ig-2");
    expect((await mine("+13055550078"))[0]).toMatchObject({ whatsapp_optin_source: "agent_asked" });
  });
});

describe("los logs no llevan filas de la base", () => {
  it("un error de la base en el pipeline (CHECK con 'Failing row') registra solo el nombre", async () => {
    const lines: string[] = [];
    const logged = makeOwn({ app, runner, key: KEY, graph, clock: () => now, logger: { level: "info", stream: { write: (l: string) => void lines.push(l) } } as never });
    servers.push(logged.server);
    own = logged;
    setup = await connectBoth(logged.own, graph);
    // un error de Postgres con la fila entera en su detalle ("Failing row contains (...)")
    const pg = Object.assign(new Error("new row for relation \"customers\" violates check constraint"), { detail: "Failing row contains (Secreta Pérez, +13055550444)" });
    const spy = (logged.own.pipeline as unknown as { process: () => Promise<void> });
    const original = spy.process;
    spy.process = () => Promise.reject(pg);
    try {
      const raw = ownBody(WA_OWN.a.phone, { text: "hola" });
      await postOwn(logged.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
      await logged.server.background.idle();
    } finally {
      spy.process = original;
    }
    const all = lines.join("");
    expect(all).toContain("inbound falló");
    expect(all).not.toMatch(/Secreta|Failing row|3055550444/);
  });
});
