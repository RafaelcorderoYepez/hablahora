import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, BookingService, saveCustomerContactTool, type WhatsAppSetup } from "@hablahora/core";
import { buildServer } from "../../src/server.js";
import { dbWhatsAppDue, runWhatsAppTick, startWhatsAppJob, WHATSAPP_BOOKINGS_PER_SITE, WHATSAPP_SITES_PER_TICK } from "../../src/whatsapp-jobs.js";
import { call, FAKE_MODEL, FakeLlm, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { connectBoth, hmac, makeOwn, ownBody, postOwn, WA_OWN } from "../../../../test/support/whatsapp-own.js";

/**
 * Consentimiento, BAJA/ALTA, estados de entrega y consentimiento preguntado por el agente, por el pipeline real:
 * webhook por conexión -> pipeline común -> (agente simulado) -> Graph falsa. Más el trabajo periódico.
 */

const KEY = randomBytes(32).toString("base64");
const TUE = "2026-10-13";
const llm = new FakeLlm();
const CLIENT = "13055551234";
const CLIENT_E164 = "+13055551234";
let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let own: ReturnType<typeof makeOwn>;
let setup: { a: WhatsAppSetup; b: WhatsAppSetup };
let runner: AgentRunner;
let now = new Date("2026-10-12T16:00:00Z"); // 12:00 en Nueva York
const servers: ReturnType<typeof buildServer>[] = [];

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const bodies = () => graph.sends.filter((s) => s.body.type === "text").map((s) => s.body.text.body as string);
const customerRow = async () => (await q("SELECT * FROM customers WHERE phone_e164 = $1", [CLIENT_E164]))[0];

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
  own = makeOwn({ app, runner, key: KEY, graph, clock: () => now });
  servers.push(own.server);
  setup = await connectBoth(own.own, graph);
  llm.reset();
  llm.thinking = false;
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

let seq = 0;
async function wa(who: "a" | "b", text: string, steps: Step[] = [], from = CLIENT) {
  llm.script = steps;
  const raw = ownBody(WA_OWN[who].phone, { text, from, id: `wamid.r${++seq}` });
  const res = await postOwn(own.server, setup[who].webhookPath, raw, hmac(raw, WA_OWN[who].secret));
  expect(res.statusCode).toBe(200);
  await own.server.background.idle();
}

describe("consentimiento al escribir por WhatsApp", () => {
  it("un cliente conocido sin consentimiento lo recibe al escribir (origen whatsapp_chat)", async () => {
    await q("INSERT INTO customers (tenant_id, phone_e164, name, verified_via) VALUES ($1, $2, 'Rafa', 'whatsapp')", [IDS.tenantA, CLIENT_E164]);
    await wa("a", "hola", [say("hola")]);
    expect(await customerRow()).toMatchObject({ whatsapp_optin_source: "whatsapp_chat", whatsapp_optout_at: null });
    expect((await customerRow()).whatsapp_optin_at).not.toBeNull();
  });

  it("el cliente que se crea al apartar por WhatsApp nace con consentimiento", async () => {
    await wa("a", "Mesa para 2", [
      call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: "Rafael" }),
      (p) => (expect(lastToolResult(p)).toMatchObject({ held: true }), say("Apartada")(p)),
    ]);
    expect(await customerRow()).toMatchObject({ whatsapp_optin_source: "whatsapp_chat", verified_via: "whatsapp" });
  });

  it("quien ya se dio de baja no vuelve a aceptar por escribir", async () => {
    await q("INSERT INTO customers (tenant_id, phone_e164, verified_via, whatsapp_optout_at) VALUES ($1, $2, 'whatsapp', now())", [IDS.tenantA, CLIENT_E164]);
    await wa("a", "hola", [say("hola")]);
    expect(await customerRow()).toMatchObject({ whatsapp_optin_at: null, whatsapp_optin_source: null });
    await wa("a", "Mesa", [call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: "Rafael" }), say("ok")]);
    expect(await customerRow()).toMatchObject({ whatsapp_optin_at: null });
  });
});

describe("BAJA, STOP, ALTA y START", () => {
  beforeEach(async () => {
    await q("INSERT INTO customers (tenant_id, phone_e164, name, verified_via) VALUES ($1, $2, 'Rafa', 'whatsapp')", [IDS.tenantA, CLIENT_E164]);
  });
  const OPTOUT = "Listo, no te enviaremos más avisos por WhatsApp. Si cambias de idea, escríbenos \"ALTA\".";

  it("todas las variantes de BAJA y STOP (mayúsculas, tildes, signos) se resuelven sin el modelo", async () => {
    for (const text of ["BAJA", "baja", "Baja.", "¡BAJA!", "  stop  ", "STOP", "Stop!", "báJa", "BAJA 🙂"]) {
      await q("UPDATE customers SET whatsapp_optout_at = NULL, whatsapp_optin_at = now(), whatsapp_optin_source = 'whatsapp_chat'");
      graph.sends.length = 0;
      await wa("a", text);
      expect(llm.calls, text).toHaveLength(0);
      expect(bodies(), text).toEqual([OPTOUT]);
      const c = await customerRow();
      expect(c.whatsapp_optout_at, text).not.toBeNull();
      expect(c.whatsapp_optout_at.getTime(), text).toBeGreaterThan(c.whatsapp_optin_at.getTime());
    }
  });

  it("la baja y su respuesta quedan en la conversación; funciona aunque haya un traspaso a una persona", async () => {
    await wa("a", "hola", [say("hola")]);
    await q("UPDATE conversations SET handoff = true");
    await wa("a", "BAJA");
    expect(bodies().at(-1)).toBe(OPTOUT);
    const msgs = await q("SELECT role, author, content FROM conversation_messages ORDER BY id DESC LIMIT 2");
    expect(msgs.map((m) => [m.role, m.author])).toEqual([["assistant", "agent"], ["user", "customer"]]);
  });

  it("ALTA y START devuelven el consentimiento y borran la baja", async () => {
    await wa("a", "BAJA");
    for (const text of ["ALTA", "start", "Alta!"]) {
      await wa("a", "BAJA");
      graph.sends.length = 0;
      await wa("a", text);
      expect(bodies()).toEqual(['Listo, volverás a recibir avisos por WhatsApp. Si quieres dejar de recibirlos, escríbenos "BAJA".']);
      expect(await customerRow()).toMatchObject({ whatsapp_optout_at: null, whatsapp_optin_source: "whatsapp_chat" });
    }
    expect(llm.calls).toHaveLength(0);
  });

  it("en inglés responde en inglés", async () => {
    await admin.query("UPDATE locations SET default_locale = 'en' WHERE id = $1", [IDS.locA]);
    await wa("a", "STOP");
    await wa("a", "START");
    expect(bodies()).toEqual([
      'Done, we won\'t send you any more WhatsApp notices. If you change your mind, write "START".',
      'Done, you\'ll receive WhatsApp notices again. To stop them, write "STOP".',
    ]);
  });

  it("una frase que contiene la palabra va al agente y no cambia nada", async () => {
    await wa("a", "quiero darme de baja de la lista", [say("Claro")]);
    expect(llm.calls).toHaveLength(1);
    expect((await customerRow()).whatsapp_optout_at).toBeNull();
  });

  it("alguien que nunca reservó también queda dado de baja, y reservar después no le devuelve el consentimiento", async () => {
    const other = "13055559876";
    await wa("a", "STOP", [], other);
    const row = (await q("SELECT * FROM customers WHERE phone_e164 = '+13055559876'"))[0];
    expect(row.whatsapp_optout_at).not.toBeNull();
    await wa("a", "Mesa", [call("hold_slot", { service_id: IDS.cena, date: TUE, time: "21:00", party_size: 2, customer_name: "Otro" }), say("ok")], other);
    expect((await q("SELECT * FROM customers WHERE phone_e164 = '+13055559876'"))[0]).toMatchObject({ whatsapp_optin_at: null });
  });

  it("después de la baja ningún aviso sale; después de ALTA, sí", async () => {
    await own.own.reminders.saveSettings(IDS.tenantA, IDS.locA, "booking_reminder", { templateName: "recordatorio_v1", language: "es", enabled: true });
    graph.addTemplate(WA_OWN.a.waba, "recordatorio_v1", "es", "APPROVED");
    await own.own.reminders.checkTemplates(IDS.tenantA, IDS.locA);
    const cid = (await customerRow()).id;
    const mk = async (hoursAhead: number) =>
      (await q(
        `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $5::timestamptz + interval '90 minutes', 'confirmed', 'staff', $6) RETURNING id`,
        [IDS.tenantA, IDS.locA, IDS.cena, cid, new Date(now.getTime() + hoursAhead * 3600_000), new Date(now.getTime() - 72 * 3600_000)],
      ))[0].id;
    await wa("a", "BAJA");
    await mk(5);
    expect(await own.own.reminders.reconcile(IDS.tenantA, IDS.locA, now)).toMatchObject({ sent: 0, skipped: 1 });
    await wa("a", "ALTA");
    await mk(6);
    expect(await own.own.reminders.reconcile(IDS.tenantA, IDS.locA, now)).toMatchObject({ sent: 1 });
    expect(graph.templateSends).toHaveLength(1);
  });
});

describe("estados de entrega por el webhook de la conexión", () => {
  const statusBody = (phone: string, statuses: unknown[]) =>
    JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "1", phone_number_id: phone }, statuses } }] }],
    });
  const post = async (raw: string, sig: string | null = hmac(raw, WA_OWN.a.secret)) => {
    const res = await postOwn(own.server, setup.a.webhookPath, raw, sig);
    await own.server.background.idle();
    return res;
  };
  let wamid: string;

  beforeEach(async () => {
    await own.own.reminders.saveSettings(IDS.tenantA, IDS.locA, "booking_confirmed", { templateName: "confirmada_v1", language: "es", enabled: true });
    graph.addTemplate(WA_OWN.a.waba, "confirmada_v1", "es", "APPROVED");
    await own.own.reminders.checkTemplates(IDS.tenantA, IDS.locA);
    const [{ id: cid }] = await q("INSERT INTO customers (tenant_id, phone_e164, verified_via, whatsapp_optin_at, whatsapp_optin_source) VALUES ($1, $2, 'whatsapp', now(), 'whatsapp_chat') RETURNING id", [IDS.tenantA, CLIENT_E164]);
    const [{ id: bid }] = await q(
      `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source)
       VALUES ($1, $2, $3, $4, $5, $5::timestamptz + interval '90 minutes', 'confirmed', 'staff') RETURNING id`,
      [IDS.tenantA, IDS.locA, IDS.cena, cid, new Date(now.getTime() + 20 * 3600_000)],
    );
    await q("INSERT INTO booking_events (tenant_id, booking_id, event, actor, created_at) VALUES ($1, $2, 'confirmed', 'staff', $3)", [IDS.tenantA, bid, new Date(now.getTime() - 60_000)]);
    expect(await own.own.reminders.reconcile(IDS.tenantA, IDS.locA, now)).toMatchObject({ sent: 1 });
    wamid = (await q("SELECT wamid FROM booking_reminders"))[0].wamid;
    expect(wamid).toBeTruthy();
  });
  const state = async () => (await q("SELECT state, last_error FROM booking_reminders"))[0];

  it("sent, delivered y read avanzan y nunca retroceden; no son mensajes: sin conversación, sin modelo, sin conteo", async () => {
    expect((await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "sent" }, { id: wamid, status: "delivered" }]))).statusCode).toBe(200);
    expect((await state()).state).toBe("delivered");
    await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "read" }]));
    await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "delivered" }, { id: wamid, status: "failed", errors: [{ code: 131026, title: "x" }] }]));
    expect((await state()).state).toBe("read");
    expect(llm.calls).toHaveLength(0);
    expect((await q("SELECT count(*)::int AS n FROM conversations"))[0].n).toBe(0);
    expect((await q("SELECT count(*)::int AS n FROM inbound_events"))[0].n).toBe(0);
    expect(bodies()).toEqual([]);
  });

  it("failed con código registra el motivo fijo", async () => {
    await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "failed", errors: [{ code: 131026, title: "Texto de Meta" }] }]));
    expect(await state()).toEqual({ state: "failed", last_error: "recipient_unreachable" });
  });

  it("wamid desconocido y estados de otro número se ignoran; firma mala o ausente: 401 y nada cambia", async () => {
    expect((await post(statusBody(WA_OWN.a.phone, [{ id: "wamid.nada", status: "read" }]))).statusCode).toBe(200);
    expect((await post(statusBody("999999", [{ id: wamid, status: "read" }]))).statusCode).toBe(200);
    expect((await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "read" }]), "sha256=" + "0".repeat(64))).statusCode).toBe(401);
    expect((await post(statusBody(WA_OWN.a.phone, [{ id: wamid, status: "read" }]), null)).statusCode).toBe(401);
    expect((await state()).state).toBe("sent");
    // basura firmada: 200 sin efectos
    expect((await post("{no es json", hmac("{no es json", WA_OWN.a.secret))).statusCode).toBe(200);
    expect((await post(statusBody(WA_OWN.a.phone, [null, 5, { status: "read" }, { id: 7, status: "read" }, { id: wamid, status: "deleted" }]))).statusCode).toBe(200);
    expect((await state()).state).toBe("sent");
  });

  it("el webhook de otro negocio no puede tocar los avisos de este", async () => {
    const raw = statusBody(WA_OWN.b.phone, [{ id: wamid, status: "read" }]);
    expect((await postOwn(own.server, setup.b.webhookPath, raw, hmac(raw, WA_OWN.b.secret))).statusCode).toBe(200);
    await own.server.background.idle();
    expect((await state()).state).toBe("sent");
  });
});

describe("el agente pregunta por los recordatorios (otros canales)", () => {
  async function conversation(location: string, tenant: string, channel = "instagram", ext = "ig-user-1") {
    const [{ id }] = await q("INSERT INTO conversations (tenant_id, location_id, channel, external_id, last_customer_message_at) VALUES ($1, $2, $3, $4, $5) RETURNING id", [tenant, location, channel, ext, now]);
    return id as string;
  }
  const toolOf = (p: any) => p.tools.find((t: any) => t.name === "save_customer_contact");
  const systemText = (p: any) => (Array.isArray(p.system) ? p.system.map((b: any) => b.text).join("\n") : String(p.system));
  const turn = async (conversationId: string, tenantId: string, steps: Step[]) => {
    llm.script = steps;
    await runner.handleCustomerText({ conversationId, tenantId, text: "mi teléfono", waMessageId: `m${++seq}` });
  };
  const enableB = async () => {
    await own.own.reminders.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "recordatorio_v1", language: "es", enabled: true });
  };

  it("con recordatorios activos el parámetro existe, el prompt lo explica y un sí explícito registra el consentimiento", async () => {
    await enableB();
    const id = await conversation(IDS.locB, IDS.tenantB);
    let result: any;
    await turn(id, IDS.tenantB, [
      (p) => {
        expect(toolOf(p).input_schema.properties.whatsapp_reminders).toMatchObject({ type: "boolean" });
        expect(systemText(p)).toContain("Recordatorios por WhatsApp");
        return call("save_customer_contact", { name: "Rosa", phone: "+1 305 555 0033", whatsapp_reminders: true })(p);
      },
      (p) => ((result = lastToolResult(p)), say("Listo")(p)),
    ]);
    expect(result).toMatchObject({ saved: true, phone: "+13055550033", whatsapp_reminders: true });
    expect((await q("SELECT whatsapp_optin_source, whatsapp_optin_at FROM customers WHERE phone_e164 = '+13055550033'"))[0]).toMatchObject({ whatsapp_optin_source: "agent_asked" });
  });

  it("sin el parámetro (o en false) no se registra nada; sin teléfono tampoco aunque diga true", async () => {
    await enableB();
    const a = await conversation(IDS.locB, IDS.tenantB, "instagram", "ig-a");
    await turn(a, IDS.tenantB, [call("save_customer_contact", { name: "Ana", phone: "+13055550034" }), say("ok")]);
    const b = await conversation(IDS.locB, IDS.tenantB, "instagram", "ig-b");
    await turn(b, IDS.tenantB, [call("save_customer_contact", { name: "Bea", phone: "+13055550035", whatsapp_reminders: false }), say("ok")]);
    const c = await conversation(IDS.locB, IDS.tenantB, "instagram", "ig-c");
    await turn(c, IDS.tenantB, [call("save_customer_contact", { name: "Cata", email: "cata@test.cl", whatsapp_reminders: true }), say("ok")]);
    expect((await q("SELECT name, whatsapp_optin_at FROM customers ORDER BY name")).map((r) => r.whatsapp_optin_at)).toEqual([null, null, null]);
  });

  it("sin recordatorios en el sitio: herramienta y prompt idénticos a los de siempre, y el servidor ignora el parámetro", async () => {
    // el sitio A no tiene plantillas activas
    const id = await conversation(IDS.locA, IDS.tenantA);
    let result: any;
    await turn(id, IDS.tenantA, [
      (p) => {
        expect(toolOf(p)).toEqual(saveCustomerContactTool);
        expect(systemText(p)).not.toContain("Recordatorios por WhatsApp");
        expect(systemText(p)).not.toContain("whatsapp_reminders");
        return call("save_customer_contact", { name: "Dani", phone: "+13055550036", whatsapp_reminders: true })(p);
      },
      (p) => ((result = lastToolResult(p)), say("ok")(p)),
    ]);
    expect(result.whatsapp_reminders).toBeUndefined();
    expect((await q("SELECT whatsapp_optin_at FROM customers WHERE phone_e164 = '+13055550036'"))[0].whatsapp_optin_at).toBeNull();
  });

  it("con una conexión caída el sitio deja de ofrecerlo; en WhatsApp la herramienta no existe", async () => {
    await enableB();
    await admin.query("UPDATE channel_connections SET status = 'expired' WHERE location_id = $1", [IDS.locB]);
    const id = await conversation(IDS.locB, IDS.tenantB);
    await turn(id, IDS.tenantB, [(p) => (expect(toolOf(p)).toEqual(saveCustomerContactTool), say("ok")(p))]);
    await admin.query("UPDATE channel_connections SET status = 'ok' WHERE location_id = $1", [IDS.locB]);
    const wa2 = await conversation(IDS.locB, IDS.tenantB, "whatsapp", "+13055550037");
    await turn(wa2, IDS.tenantB, [(p) => (expect(toolOf(p)).toBeUndefined(), expect(systemText(p)).not.toContain("Recordatorios por WhatsApp"), say("ok")(p))]);
  });
});

describe("trabajo periódico", () => {
  const log = () => {
    const errors: string[] = [];
    const details: string[] = [];
    return { errors, details, log: { error: (d: string, m: string) => (details.push(d), void errors.push(m)) } };
  };

  it("pide los sitios con avisos, reconcilia cada uno con su límite y suma lo enviado", async () => {
    await own.own.reminders.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "rec_v1", language: "es", enabled: true });
    expect(await dbWhatsAppDue(app).due(now, 10)).toEqual([{ tenantId: IDS.tenantB, locationId: IDS.locB }]);
    const calls: unknown[][] = [];
    const l = log();
    const r = await runWhatsAppTick({
      reminders: { reconcile: async (...a: unknown[]) => (calls.push(a), { created: 0, sent: 2, skipped: 0, cancelled: 0, failed: 0, deferred: 0 }) } as never,
      ...dbWhatsAppDue(app),
      clock: () => now,
      log: l.log,
    });
    expect(r).toEqual({ sites: 1, sent: 2, failed: 0 });
    expect(calls).toEqual([[IDS.tenantB, IDS.locB, now, { limit: WHATSAPP_BOOKINGS_PER_SITE }]]);
  });

  it("acota los sitios por pasada y nunca lanza, aunque falle la consulta o un sitio", async () => {
    const many = Array.from({ length: WHATSAPP_SITES_PER_TICK + 10 }, (_, i) => ({ tenantId: `t${i}`, locationId: `l${i}` }));
    const seen: string[] = [];
    const l = log();
    const r = await runWhatsAppTick({
      reminders: { reconcile: async (_t: string, loc: string) => (seen.push(loc), loc === "l1" ? Promise.reject(new Error("boom")) : { created: 0, sent: 1, skipped: 0, cancelled: 0, failed: 0, deferred: 0 }) } as never,
      due: async () => many,
      log: l.log,
    });
    expect(seen).toHaveLength(WHATSAPP_SITES_PER_TICK);
    expect(r).toMatchObject({ sites: WHATSAPP_SITES_PER_TICK - 1, failed: 1 });
    expect(l.errors).toHaveLength(1);
    const l2 = log();
    await expect(runWhatsAppTick({ reminders: { reconcile: async () => ({}) } as never, due: async () => Promise.reject(new Error("db caída")), log: l2.log })).resolves.toEqual({ sites: 0, sent: 0, failed: 0 });
    expect(l2.errors).toEqual(["whatsapp_reminders_due falló"]);
    // un error con una fila de la base en su mensaje: solo se registra el nombre
    const l3 = log();
    await runWhatsAppTick({ reminders: { reconcile: async () => Promise.reject(new Error('Failing row contains (Pedro Pérez, +13055550002)')) } as never, due: async () => [{ tenantId: "t", locationId: "l" }], log: l3.log });
    expect(l3.details).toEqual(["Error"]);
    expect(JSON.stringify(l3)).not.toMatch(/Pedro|3055550002|Failing row/);
  });

  it("una pasada a la vez (sin solaparse) y stop() la detiene", async () => {
    let active = 0;
    let max = 0;
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const job = startWhatsAppJob({
      intervalMs: 5,
      reminders: { reconcile: async () => ({ created: 0, sent: 0, skipped: 0, cancelled: 0, failed: 0, deferred: 0 }) } as never,
      due: async () => {
        runs++;
        active++;
        max = Math.max(max, active);
        await gate;
        active--;
        return [];
      },
      log: log().log,
    });
    await new Promise((r) => setTimeout(r, 60)); // varios intervalos con la primera pasada detenida
    expect(runs).toBe(1);
    release();
    await new Promise((r) => setTimeout(r, 40));
    job.stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(after);
    expect(max).toBe(1);
  });
});
