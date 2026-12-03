import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AgentRunner,
  BookingService,
  ChannelConnectionError,
  ChannelApiError,
  ChannelConnectionService,
  ChannelDelivery,
  ChannelInbound,
  InboundProcessor,
  merchantInbox,
  MerchantError,
  parseWebhook,
  whatsappAccessToken,
  withTenant,
  WhatsAppAdapter,
  type WhatsAppSender,
} from "@hablahora/core";
import { FakeChannelAdapter } from "../../../../test/support/fake-channel.js";
import { FAKE_MODEL, FakeLlm, fail, say } from "../../../../test/support/fake-llm.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { waPayload } from "../../../../test/support/wa-payload.js";

/**
 * Base común de canales (M1): pipeline con compuertas, deduplicación genérica, credenciales por sitio cifradas,
 * resolución de sitio y respuestas del equipo por el adaptador. Se prueba con un canal falso (sin Meta) y con
 * WhatsApp sobre el mismo pipeline.
 */

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let runner: AgentRunner;
let originalPlan: string;
const llm = new FakeLlm();
const KEY = randomBytes(32).toString("base64");
const silent = { info() {}, warn() {}, error() {} };
const connections = () => new ChannelConnectionService(app, KEY);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
  originalPlan = (await admin.query("SELECT plan_id FROM tenants WHERE id = $1", [IDS.tenantA])).rows[0].plan_id;
  const clock = () => now;
  runner = new AgentRunner({ db: app, bookings: new BookingService(app, clock), clock, model: FAKE_MODEL, llm: llm.client });
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE channel_connections CASCADE");
  await admin.query("UPDATE tenants SET status = 'active', plan_id = $2 WHERE id = $1", [IDS.tenantA, originalPlan]);
  now = new Date("2026-10-12T16:00:00Z");
  llm.reset();
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

/** Un sitio con Instagram falso conectado (cuenta ig-1, token tok-1). */
async function connectedChannel(opts: { rateLimit?: { max: number; windowMs: number }; connectionCap?: { max: number; windowMs: number }; window?: number | null } = {}) {
  const adapter = new FakeChannelAdapter("instagram", opts.window === undefined ? 24 : opts.window);
  const svc = connections();
  const conn = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "tok-1" });
  const usage: unknown[] = [];
  const pipeline = new ChannelInbound({
    db: app,
    runner,
    connections: svc,
    clock: () => now,
    log: silent,
    rateLimit: opts.rateLimit,
    connectionCap: opts.connectionCap,
    onUsageWarning: (u) => void usage.push(u),
  });
  return { adapter, svc, conn, pipeline, usage };
}

const count = async (sql: string) => (await admin.query(sql)).rows[0].n as number;

describe("pipeline común (canal falso)", () => {
  it("negocio por (canal, cuenta), conversación por cliente, agente y envío con el token del sitio", async () => {
    const { adapter, pipeline } = await connectedChannel();
    llm.script = [say("¡Hola! ¿En qué te ayudo?")];
    await pipeline.process(adapter, { ...FakeChannelAdapter.text("m1", "igsid-1", "Hola"), senderName: "Rafa" });

    expect(adapter.sent).toEqual([{ account: { id: "ig-1", token: "tok-1" }, to: "igsid-1", text: "¡Hola! ¿En qué te ayudo?" }]);
    expect(adapter.acked).toEqual(["m1"]);
    const conv = await admin.query("SELECT tenant_id, location_id, channel, external_id, customer_profile_name FROM conversations");
    expect(conv.rows).toEqual([
      { tenant_id: IDS.tenantA, location_id: IDS.locA, channel: "instagram", external_id: "igsid-1", customer_profile_name: "Rafa" },
    ]);
    // el modelo no recibe tenant, sitio ni el id del cliente
    expect(JSON.stringify(llm.calls[0])).not.toContain("igsid-1");
    expect(JSON.stringify(llm.calls[0])).not.toContain(IDS.tenantA);
  });

  it("parte las respuestas largas por bytes (tildes y emojis) sin pasar del límite del canal", async () => {
    const { adapter, pipeline } = await connectedChannel();
    const long = Array.from({ length: 40 }, (_, i) => `Párrafo ${i}: ¿cómo estás? 😀 ñandú`).join(" ");
    llm.script = [say(long)];
    await pipeline.process(adapter, FakeChannelAdapter.text("m1", "igsid-1", "Hola"));
    expect(adapter.sent.length).toBeGreaterThan(1);
    for (const s of adapter.sent) expect(Buffer.byteLength(s.text, "utf8")).toBeLessThanOrEqual(1000);
    expect(adapter.sent.map((s) => s.text).join(" ").replace(/\s+/g, " ")).toBe(long);
  });

  it("firma y lectura del webhook pasan por el adaptador", async () => {
    const adapter = new FakeChannelAdapter();
    const raw = JSON.stringify({ messages: [{ id: "x", account: "ig-1", from: "u", text: "hola" }, { id: "y", account: "ig-1", from: "u", type: "audio" }] });
    expect(adapter.verifySignature(Buffer.from(raw), { "x-fake-signature": adapter.sign(raw) })).toBe(true);
    expect(adapter.verifySignature(Buffer.from(raw + " "), { "x-fake-signature": adapter.sign(raw) })).toBe(false);
    expect(adapter.parseWebhook(Buffer.from(raw)).map((m) => m.kind)).toEqual(["text", "unsupported"]);
  });

  it("audios y fotos reciben el aviso fijo, sin pasar por el modelo", async () => {
    const { adapter, pipeline } = await connectedChannel();
    await pipeline.process(adapter, { ...FakeChannelAdapter.text("m1", "igsid-1", ""), kind: "unsupported", text: undefined, originalType: "audio" });
    expect(llm.calls).toHaveLength(0);
    expect(adapter.sent[0].text).toContain("solo puedo leer mensajes de texto");
  });

  it("un reintento con el mismo id se procesa una vez (inbound_events por canal)", async () => {
    const { adapter, pipeline } = await connectedChannel();
    llm.script = [say("uno")];
    await pipeline.process(adapter, FakeChannelAdapter.text("dup", "igsid-1", "hola"));
    await pipeline.process(adapter, FakeChannelAdapter.text("dup", "igsid-1", "hola"));
    expect(llm.calls).toHaveLength(1);
    expect(adapter.sent).toHaveLength(1);
    expect((await admin.query("SELECT provider, event_id, tenant_id FROM inbound_events")).rows).toEqual([
      { provider: "instagram", event_id: "dup", tenant_id: IDS.tenantA },
    ]);
    // el mismo id en otro canal no choca: la clave es (canal, id)
    await admin.query("INSERT INTO inbound_events (provider, event_id, tenant_id) VALUES ('whatsapp', 'dup', $1)", [IDS.tenantA]);
    expect(await count("SELECT count(*)::int AS n FROM inbound_events")).toBe(2);
  });

  it("sin conexión activa el mensaje se ignora: no existe, está vencida, con error o desactivada", async () => {
    const { adapter, pipeline, svc, conn } = await connectedChannel();
    await pipeline.process(adapter, FakeChannelAdapter.text("m0", "u", "hola", "otra-cuenta"));
    for (const status of ["expired", "error", "disabled"] as const) {
      await svc.markStatus(IDS.tenantA, conn.id, status, "token rechazado");
      await pipeline.process(adapter, FakeChannelAdapter.text(`m-${status}`, "u", "hola"));
    }
    expect(llm.calls).toHaveLength(0);
    expect(adapter.sent).toHaveLength(0);
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM inbound_events")).toBe(0);
  });
});

describe("aviso fijo cuando el agente falla", () => {
  const MIN = 60_000;
  /** el error imita al del SDK: cabeceras, ids de organización y cuerpo, que no deben salir ni al cliente ni al log */
  const sdkError = () =>
    Object.assign(new Error("400 credit balance is too low org-secret-123", { cause: "intencional" }), {
      name: "BadRequestError",
      status: 400,
      headers: { "anthropic-organization-id": "org-secret-123", "x-api-key": "sk-ant-secret" },
      error: { type: "error", error: { type: "invalid_request_error", message: "credit balance is too low" } },
    });
  const boom = () => () => {
    throw sdkError();
  };

  async function withLog(extra: { locB?: boolean } = {}) {
    const adapter = new FakeChannelAdapter("instagram", 24);
    const svc = connections();
    await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "tok-1" });
    if (extra.locB) await svc.upsert(IDS.tenantB, { locationId: IDS.locB, provider: "instagram", accountId: "ig-2", token: "tok-2" });
    const logs: string[] = [];
    const cap = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    const pipeline = new ChannelInbound({ db: app, runner, connections: svc, clock: () => now, log: { info() {}, warn() {}, error: cap } });
    return { adapter, pipeline, logs };
  }

  it("un solo aviso por cliente en la ventana de 30 min; pasada la ventana, otro; sin detalles del error y con log mínimo", async () => {
    const { adapter, pipeline, logs } = await withLog();
    llm.script = [boom(), boom(), boom()];
    await pipeline.process(adapter, FakeChannelAdapter.text("m1", "igsid-1", "Hola"));
    expect(adapter.sent.map((s) => s.text)).toEqual([
      "Tuvimos un problema para responderte ahora. Intenta de nuevo en unos minutos; si es urgente, el equipo te contactará.",
    ]);

    now = new Date(now.getTime() + 10 * MIN);
    await pipeline.process(adapter, FakeChannelAdapter.text("m2", "igsid-1", "¿Hola?"));
    expect(adapter.sent).toHaveLength(1); // dentro de la ventana: silencio

    now = new Date(now.getTime() + 25 * MIN); // 35 min desde el primero
    await pipeline.process(adapter, FakeChannelAdapter.text("m3", "igsid-1", "¿Hay alguien?"));
    expect(adapter.sent).toHaveLength(2);

    for (const s of adapter.sent) expect(s.text).not.toMatch(/credit|org-|sk-ant|400|anthropic|claude/i);
    // el mensaje del cliente queda guardado y el aviso, como mensaje del agente (lo ve la bandeja)
    const { rows } = await admin.query("SELECT role, author, content FROM conversation_messages WHERE author IN ('customer','agent') ORDER BY created_at, id");
    expect(rows.map((r) => `${r.role}:${r.author}`)).toEqual([
      "user:customer", "assistant:agent", "user:customer", "user:customer", "assistant:agent",
    ]);
    // el log solo lleva clase, estado y tipo
    expect(logs).toHaveLength(3);
    for (const l of logs) {
      expect(l).toContain("BadRequestError status=400 type=invalid_request_error");
      expect(l).not.toMatch(/org-secret|sk-ant|anthropic-organization|headers|credit/i);
    }
    const handoff = await admin.query("SELECT handoff FROM conversations");
    expect(handoff.rows).toEqual([{ handoff: false }]);
  });

  it("el límite es por cliente y por negocio, y el aviso sale en el idioma del sitio", async () => {
    const { adapter, pipeline } = await withLog({ locB: true });
    await admin.query("UPDATE locations SET default_locale = 'en' WHERE id = $1", [IDS.locB]);
    try {
      llm.script = [fail(), fail(), fail(), fail()];
      await pipeline.process(adapter, FakeChannelAdapter.text("a1", "igsid-1", "Hola")); // negocio A
      await pipeline.process(adapter, { ...FakeChannelAdapter.text("b1", "igsid-1", "Hi"), accountId: "ig-2" }); // mismo id de cliente, negocio B
      await pipeline.process(adapter, FakeChannelAdapter.text("a2", "igsid-2", "Hola")); // otro cliente de A
      expect(adapter.sent.map((s) => [s.to, s.text.slice(0, 20)])).toEqual([
        ["igsid-1", "Tuvimos un problema "],
        ["igsid-1", "We had a problem rep"],
        ["igsid-2", "Tuvimos un problema "],
      ]);
    } finally {
      await admin.query("UPDATE locations SET default_locale = 'es' WHERE id = $1", [IDS.locB]);
    }
  });
});

describe("compuertas", () => {
  it("negocio suspendido o dado de baja: texto fijo de 'no disponible', sin agente ni conversación", async () => {
    const { adapter, pipeline } = await connectedChannel();
    for (const status of ["suspended", "closed"]) {
      await admin.query("UPDATE tenants SET status = $2 WHERE id = $1", [IDS.tenantA, status]);
      await pipeline.process(adapter, FakeChannelAdapter.text(`m-${status}`, `igsid-${status}`, "hola"));
    }
    expect(llm.calls).toHaveLength(0);
    expect(adapter.sent.map((s) => s.text)).toEqual([
      "Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio.",
      "Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio.",
    ]);
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(0);
  });

  it("límite mensual del plan: frena conversaciones nuevas, las abiertas siguen, y avisa al 80 %", async () => {
    const { adapter, pipeline, usage } = await connectedChannel();
    const plan = await admin.query(
      "INSERT INTO plans (name, max_conversations_per_month, max_active_staff, max_locations) VALUES ('Mini', 2, 5, 2) RETURNING id",
    );
    await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, plan.rows[0].id]);
    llm.script = [say("r1"), say("r2"), say("r1b")];

    await pipeline.process(adapter, FakeChannelAdapter.text("a1", "cliente-a", "hola"));
    await pipeline.process(adapter, FakeChannelAdapter.text("b1", "cliente-b", "hola"));
        await pipeline.process(adapter, FakeChannelAdapter.text("c1", "cliente-c", "hola")); // nueva, sobre el límite
    await pipeline.process(adapter, FakeChannelAdapter.text("a2", "cliente-a", "sigo aquí")); // abierta: continúa

    expect(adapter.sent.map((s) => s.text)).toEqual([
      "r1",
      "r2",
      "En este momento no podemos atender más conversaciones nuevas. Por favor, contacta al negocio por otro medio.",
      "r1b",
    ]);
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(2);
    expect(usage).toEqual([{ tenantId: IDS.tenantA, used: 2, limit: 2 }]); // el aviso del 80 %, una vez
    await admin.query("UPDATE tenants SET plan_id = $2 WHERE id = $1", [IDS.tenantA, originalPlan]);
    await admin.query("DELETE FROM plans WHERE id = $1", [plan.rows[0].id]);
  });

  it("inundación de una conexión: pasado el tope se descarta en silencio, sin modelo ni envíos; la ventana lo repone", async () => {
    const warns: string[] = [];
    const { adapter, svc } = await connectedChannel();
    const pipeline = new ChannelInbound({
      db: app,
      runner,
      connections: svc,
      clock: () => now,
      log: { info() {}, warn: (m: string) => void warns.push(m), error() {} },
      connectionCap: { max: 5, windowMs: 60_000 },
    });
    llm.script = Array.from({ length: 5 }, (_, i) => say(`r${i}`));
    // 12 clientes distintos (cada uno dentro de su propio límite) inundan la cuenta
    for (let i = 0; i < 12; i++) await pipeline.process(adapter, FakeChannelAdapter.text(`f${i}`, `igsid-f${i}`, "hola"));
    expect(adapter.sent.map((s) => s.text)).toEqual(["r0", "r1", "r2", "r3", "r4"]);
    expect(llm.calls).toHaveLength(5);
    expect(warns.filter((w) => w.includes("tope de mensajes por conexión"))).toHaveLength(1); // un solo aviso al log por ventana
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(5);
    // un reintento de lo descartado sigue siendo duplicado (la deduplicación va primero)
    await pipeline.process(adapter, FakeChannelAdapter.text("f9", "igsid-f9", "hola"));
    expect(adapter.sent).toHaveLength(5);

    now = new Date(now.getTime() + 61_000); // la ventana pasó
    llm.script = [say("de vuelta")];
    await pipeline.process(adapter, FakeChannelAdapter.text("g1", "igsid-g1", "hola"));
    expect(adapter.sent.at(-1)?.text).toBe("de vuelta");
  });

  it("los avisos fijos ('límite' y 'no disponible') llegan una vez por cliente cada 24 h", async () => {
    const { adapter, pipeline } = await connectedChannel();
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantA]);
    for (let i = 0; i < 4; i++) await pipeline.process(adapter, FakeChannelAdapter.text(`s${i}`, "spammer", "hola"));
    await pipeline.process(adapter, FakeChannelAdapter.text("o1", "otro", "hola"));
    expect(adapter.sent.map((s) => s.to)).toEqual(["spammer", "otro"]);
    now = new Date(now.getTime() + 25 * 3_600_000);
    await pipeline.process(adapter, FakeChannelAdapter.text("s9", "spammer", "hola"));
    expect(adapter.sent.map((s) => s.to)).toEqual(["spammer", "otro", "spammer"]);
    expect(llm.calls).toHaveLength(0);
  });

  it("límite por cliente: avisa una sola vez y calla; otro cliente no se ve afectado", async () => {
    const { adapter, pipeline } = await connectedChannel({ rateLimit: { max: 3, windowMs: 60_000 } });
    llm.script = [say("1"), say("2"), say("3"), say("otro")];
    for (let i = 1; i <= 5; i++) await pipeline.process(adapter, FakeChannelAdapter.text(`m${i}`, "spammer", `hola ${i}`));
    await pipeline.process(adapter, FakeChannelAdapter.text("o1", "otro", "hola"));

    expect(adapter.sent.map((s) => s.text)).toEqual([
      "1",
      "2",
      "3",
      "Me estás escribiendo muy rápido y no alcanzo a responder todo. Espera unos minutos y sigo contigo.",
      "otro",
    ]);
    expect(llm.calls).toHaveLength(4);
    // lo que excede no se guarda como mensaje del cliente
    const saved = await count(
      "SELECT count(*)::int AS n FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.external_id = 'spammer' AND m.author = 'customer'",
    );
    expect(saved).toBe(3);
  });

  it("WhatsApp pasa por las mismas compuertas", async () => {
    const sent: string[] = [];
    const sender: WhatsAppSender = { sendText: async (_p, _to, body) => void sent.push(body), markRead: async () => {} };
    const processor = new InboundProcessor({ db: app, runner, sender, clock: () => now, log: silent, rateLimit: { max: 2, windowMs: 60_000 } });
    const msg = (id: string) => parseWebhook(waPayload({ phoneNumberId: "wa-111", from: "13055551234", id, text: "hola" }))[0];

    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantA]);
    await processor.process(msg("w1"));
    expect(sent).toEqual(["Este chat no está disponible por ahora. Por favor, contacta al negocio por otro medio."]);
    expect(llm.calls).toHaveLength(0);

    await admin.query("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantA]);
    llm.script = [say("hola")];
    await processor.process(msg("w2")); // el límite por cliente ya contó w1 y w2
    await processor.process(msg("w3"));
    expect(sent.at(-1)).toContain("escribiendo muy rápido");
    expect(await count("SELECT count(*)::int AS n FROM inbound_events WHERE provider = 'whatsapp'")).toBe(3);
  });
});

describe("conexiones por sitio", () => {
  it("el token se guarda cifrado, ligado al id de la conexión (AAD), y se lee de vuelta", async () => {
    const svc = connections();
    const conn = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "EAAG-secreto-123" });
    expect(conn).toMatchObject({ provider: "instagram", accountId: "ig-1", status: "ok", hasToken: true });
    expect(JSON.stringify(conn)).not.toContain("EAAG");

    const row = (await admin.query("SELECT token_enc FROM channel_connections WHERE id = $1", [conn.id])).rows[0];
    expect(Buffer.isBuffer(row.token_enc)).toBe(true);
    expect(row.token_enc.includes(Buffer.from("EAAG-secreto-123"))).toBe(false);
    expect(await svc.readToken(IDS.tenantA, IDS.locA, "instagram")).toBe("EAAG-secreto-123");
    expect(await svc.tokenForAccount("instagram", "ig-1")).toBe("EAAG-secreto-123");

    // volver a guardar conserva el id (y por tanto el AAD) y reemplaza el token; sin token, conserva el anterior
    const again = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "EAAG-nuevo" });
    expect(again.id).toBe(conn.id);
    expect(await svc.readToken(IDS.tenantA, IDS.locA, "instagram")).toBe("EAAG-nuevo");
    await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1" });
    expect(await svc.readToken(IDS.tenantA, IDS.locA, "instagram")).toBe("EAAG-nuevo");
  });

  it("un blob copiado a la conexión de otro sitio no se descifra", async () => {
    const svc = connections();
    const a = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "token-a" });
    const b = await svc.upsert(IDS.tenantB, { locationId: IDS.locB, provider: "instagram", accountId: "ig-2", token: "token-b" });
    await admin.query("UPDATE channel_connections SET token_enc = (SELECT token_enc FROM channel_connections WHERE id = $1) WHERE id = $2", [a.id, b.id]);
    await expect(svc.readToken(IDS.tenantB, IDS.locB, "instagram")).rejects.toThrow("No se pudo descifrar");
  });

  it("RLS: un negocio no ve ni toca las conexiones de otro", async () => {
    const svc = connections();
    await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "token-a" });
    expect(await svc.get(IDS.tenantB, IDS.locA, "instagram")).toBeNull();
    expect(await svc.readToken(IDS.tenantB, IDS.locA, "instagram")).toBeNull();
    const seen = await withTenant(app, IDS.tenantB, (tx) => tx.query("SELECT count(*)::int AS n FROM channel_connections"));
    expect(seen.rows[0].n).toBe(0);
    // sin tenant, nada
    expect((await app.query("SELECT count(*)::int AS n FROM channel_connections")).rows[0].n).toBe(0);
    // una cuenta externa no se puede conectar a dos sitios
    await expect(svc.upsert(IDS.tenantB, { locationId: IDS.locB, provider: "instagram", accountId: "ig-1" })).rejects.toMatchObject({ reason: "account_taken" });
    // el negocio B no puede crear una conexión con el tenant de A
    await expect(
      withTenant(app, IDS.tenantB, (tx) =>
        tx.query("INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id) VALUES ($1, $2, 'messenger', 'p-1')", [IDS.tenantA, IDS.locA]),
      ),
    ).rejects.toThrow();
  });

  it("sin INTEGRATIONS_KEY no se guardan tokens por sitio; WhatsApp sigue con el token del entorno", async () => {
    const noKey = new ChannelConnectionService(app, null);
    expect(noKey.available).toBe(false);
    await expect(noKey.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "x" })).rejects.toBeInstanceOf(ChannelConnectionError);
    expect(await whatsappAccessToken(noKey, "env-token")("wa-111")).toBe("env-token");
    expect(await whatsappAccessToken(undefined, "env-token")("wa-111")).toBe("env-token");
  });

  it("el token de WhatsApp del sitio tiene prioridad sobre el global", async () => {
    const svc = connections();
    await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "token-del-sitio" });
    const resolve = whatsappAccessToken(svc, "env-token");
    expect(await resolve("wa-111")).toBe("token-del-sitio");
    expect(await resolve("wa-222")).toBe("env-token"); // sin conexión: el global
  });
});

describe("resolve_channel_location", () => {
  it("devuelve solo ids, y solo de conexiones en buen estado", async () => {
    const svc = connections();
    const conn = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "instagram", accountId: "ig-1", token: "t" });
    const ok = await app.query("SELECT * FROM resolve_channel_location('instagram', 'ig-1')");
    expect(ok.rows).toEqual([{ tenant_id: IDS.tenantA, location_id: IDS.locA }]);
    expect(Object.keys(ok.rows[0]).sort()).toEqual(["location_id", "tenant_id"]);
    expect((await app.query("SELECT * FROM resolve_channel_location('messenger', 'ig-1')")).rows).toEqual([]);
    for (const status of ["expired", "error", "disabled"] as const) {
      await svc.markStatus(IDS.tenantA, conn.id, status);
      expect((await app.query("SELECT * FROM resolve_channel_location('instagram', 'ig-1')")).rows).toEqual([]);
    }
    await svc.markStatus(IDS.tenantA, conn.id, "ok");
    expect((await app.query("SELECT * FROM resolve_channel_location('instagram', 'ig-1')")).rows).toHaveLength(1);
  });

  it("WhatsApp: sin conexión cae al número de siempre; con una conexión que no está 'ok', la cuenta queda cerrada", async () => {
    expect((await app.query("SELECT * FROM resolve_channel_location('whatsapp', 'wa-111')")).rows).toEqual([{ tenant_id: IDS.tenantA, location_id: IDS.locA }]);
    // resolve_wa_location sigue intacta
    expect((await app.query("SELECT tenant_id FROM resolve_wa_location('wa-111')")).rows).toEqual([{ tenant_id: IDS.tenantA }]);
    const svc = connections();
    const conn = await svc.upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "t" });
    expect((await app.query("SELECT * FROM resolve_channel_location('whatsapp', 'wa-111')")).rows).toHaveLength(1);
    await svc.markStatus(IDS.tenantA, conn.id, "disabled");
    expect((await app.query("SELECT * FROM resolve_channel_location('whatsapp', 'wa-111')")).rows).toEqual([]);
  });
});

describe("respuestas del equipo por el canal", () => {
  async function handoffConversation(over: { channel?: string; lastCustomerAt?: Date | null; handoff?: boolean; external?: string } = {}) {
    const { rows } = await admin.query(
      `INSERT INTO conversations (tenant_id, location_id, channel, external_id, handoff, last_customer_message_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [IDS.tenantA, IDS.locA, over.channel ?? "instagram", over.external ?? "igsid-9", over.handoff ?? true, over.lastCustomerAt === undefined ? new Date(now.getTime() - 3_600_000) : over.lastCustomerAt],
    );
    return rows[0].id as string;
  }
  const reply = (id: string, delivery?: ChannelDelivery, text = "Hola, te escribe el equipo") =>
    merchantInbox.staffReply(app, IDS.tenantA, { conversationId: id, userId: "u-1", text, now }, delivery);
  const stored = async (id: string) =>
    (await admin.query("SELECT author, content FROM conversation_messages WHERE conversation_id = $1 AND author = 'staff'", [id])).rows;

  it("envía una vez por el adaptador (con el token del sitio) y guarda el mensaje del equipo", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    await reply(id, new ChannelDelivery([adapter], KEY));
    expect(adapter.sent).toEqual([{ account: { id: "ig-1", token: "tok-1" }, to: "igsid-9", text: "Hola, te escribe el equipo" }]);
    expect(await stored(id)).toHaveLength(1);
  });

  it("ventana vencida: no se envía ni se guarda (reply_window_expired)", async () => {
    const { adapter } = await connectedChannel();
    const old = await handoffConversation({ lastCustomerAt: new Date(now.getTime() - 25 * 3_600_000) });
    await expect(reply(old, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ code: "conflict", reason: "reply_window_expired" });
    const never = await handoffConversation({ lastCustomerAt: null, external: "igsid-10" });
    await expect(reply(never, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ reason: "reply_window_expired" });
    expect(adapter.sent).toHaveLength(0);
    expect(await stored(old)).toHaveLength(0);
  });

  it("Meta dice 'fuera de la ventana' (10/2534022): reply_window_expired, no channel_send_failed, y nada guardado", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    adapter.failNext = new ChannelApiError("Instagram API 400 (10/2534022)", { httpStatus: 400, code: 10, subcode: 2534022, tokenProblem: false, expired: false, transient: false, outsideWindow: true });
    await expect(reply(id, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ code: "conflict", reason: "reply_window_expired" });
    expect(await stored(id)).toHaveLength(0);
  });

  /** La base falla al guardar (conexiones 2 en adelante, o solo las primeras `failures`), después de enviar. */
  const flakyDb = (failures: number) => {
    let connects = 0;
    return new Proxy(app, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return (...args: unknown[]) => {
            connects++;
            if (connects > 1 && connects <= 1 + failures) return Promise.reject(new Error("base caída"));
            return (target.connect as (...a: unknown[]) => unknown)(...args);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as pg.Pool;
  };
  const replyOn = (db: pg.Pool, id: string, delivery: ChannelDelivery, errors: unknown[] = []) =>
    merchantInbox.staffReply(db, IDS.tenantA, { conversationId: id, userId: "u-1", text: "Hola, te escribe el equipo", now }, delivery, {}, { log: { error: (o) => void errors.push(o) }, sleep: async () => {} });

  it("el envío salió bien pero guardar falla una vez: se reintenta y queda guardado (un solo envío)", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    await replyOn(flakyDb(1), id, new ChannelDelivery([adapter], KEY));
    expect(adapter.sent).toHaveLength(1);
    expect(await stored(id)).toHaveLength(1);
  });

  it("el envío salió bien pero guardar sigue fallando: message_sent_not_saved (no reintentar a ciegas) y se registra", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    const errors: unknown[] = [];
    const err = await replyOn(flakyDb(99), id, new ChannelDelivery([adapter], KEY), errors).catch((e) => e);
    expect(err).toBeInstanceOf(MerchantError);
    expect(err).toMatchObject({ code: "conflict", reason: "message_sent_not_saved" });
    expect(adapter.sent).toHaveLength(1); // el cliente sí lo recibió
    expect(errors).toHaveLength(1);
    expect(await stored(id)).toHaveLength(0);
  });

  it("canal sin ventana (replyWindowHours null): responde aunque haya pasado tiempo", async () => {
    const { adapter } = await connectedChannel({ window: null });
    const id = await handoffConversation({ lastCustomerAt: new Date(now.getTime() - 100 * 3_600_000) });
    await reply(id, new ChannelDelivery([adapter], KEY));
    expect(adapter.sent).toHaveLength(1);
  });

  it("si el canal falla: channel_send_failed (502) y no queda guardado", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    adapter.failNext = new Error("Meta 190: token vencido");
    const err = await reply(id, new ChannelDelivery([adapter], KEY)).catch((e) => e);
    expect(err).toBeInstanceOf(MerchantError);
    expect(err).toMatchObject({ code: "bad_gateway", reason: "channel_send_failed" });
    expect(err.message).not.toContain("Meta 190"); // el detalle del canal no sale a la consola
    expect(await stored(id)).toHaveLength(0);
    // y se puede reintentar
    await reply(id, new ChannelDelivery([adapter], KEY));
    expect(await stored(id)).toHaveLength(1);
  });

  it("el envío va fuera de la transacción: mientras Meta responde la fila no está bloqueada, y dos respuestas simultáneas envían una sola vez", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    const delivery = new ChannelDelivery([adapter], KEY);
    let release!: () => void;
    adapter.gate = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (adapter.onSendStart = r));
    const first = reply(id, delivery, "primera");
    await started; // el envío está en curso (esperando a Meta)

    // la fila NO está bloqueada: otra conexión puede tomarla sin esperar (NOWAIT falla si hubiera candado)
    const other = await admin.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT id FROM conversations WHERE id = $1 FOR UPDATE NOWAIT", [id]);
      await other.query("ROLLBACK");
    } finally {
      other.release();
    }
    // y la segunda respuesta se rechaza sin enviar
    await expect(reply(id, delivery, "segunda")).rejects.toMatchObject({ code: "conflict", reason: "reply_in_progress" });

    release();
    await first;
    expect(adapter.sent.map((s) => s.text)).toEqual(["primera"]);
    expect(await stored(id)).toHaveLength(1);
    // el reclamo se soltó: una nueva respuesta sí pasa
    adapter.gate = null;
    await reply(id, delivery, "tercera");
    expect(adapter.sent.map((s) => s.text)).toEqual(["primera", "tercera"]);
    expect((await admin.query("SELECT staff_sending_until FROM conversations WHERE id = $1", [id])).rows[0].staff_sending_until).toBeNull();
  });

  it("un reclamo vencido (el proceso cayó a mitad del envío) no bloquea para siempre", async () => {
    const { adapter } = await connectedChannel();
    const id = await handoffConversation();
    await admin.query("UPDATE conversations SET staff_sending_until = $2 WHERE id = $1", [id, new Date(now.getTime() + 30_000)]);
    await expect(reply(id, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ reason: "reply_in_progress" });
    await admin.query("UPDATE conversations SET staff_sending_until = $2 WHERE id = $1", [id, new Date(now.getTime() - 1000)]);
    await reply(id, new ChannelDelivery([adapter], KEY));
    expect(adapter.sent).toHaveLength(1);
  });

  it("sin cuenta conectada o con la conexión caída: channel_send_failed", async () => {
    const adapter = new FakeChannelAdapter();
    const id = await handoffConversation();
    await expect(reply(id, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ reason: "channel_send_failed" });
    const { conn, svc } = await connectedChannel();
    await svc.markStatus(IDS.tenantA, conn.id, "error", "x");
    await expect(reply(id, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ reason: "channel_send_failed" });
    expect(adapter.sent).toHaveLength(0);
  });

  it("reglas de siempre: hay que tomar la conversación; sin adaptador, channel_not_supported", async () => {
    const { adapter } = await connectedChannel();
    const free = await handoffConversation({ handoff: false });
    await expect(reply(free, new ChannelDelivery([adapter], KEY))).rejects.toMatchObject({ reason: "not_in_handoff" });
    const id = await handoffConversation({ external: "igsid-11" });
    await expect(reply(id)).rejects.toMatchObject({ reason: "channel_not_supported" });
    await expect(reply(id, new ChannelDelivery([new FakeChannelAdapter("messenger")], KEY))).rejects.toMatchObject({ reason: "channel_not_supported" });
    expect(adapter.sent).toHaveLength(0);
  });

  it("WhatsApp: responde por el número del sitio (camino antiguo) dentro de las 24 h", async () => {
    const sent: { phoneNumberId: string; to: string; body: string }[] = [];
    const sender: WhatsAppSender = { sendText: async (phoneNumberId, to, body) => void sent.push({ phoneNumberId, to, body }), markRead: async () => {} };
    const delivery = new ChannelDelivery([new WhatsAppAdapter({ sender })], KEY);
    const id = await handoffConversation({ channel: "whatsapp", external: "+13055550001" });
    await reply(id, delivery);
    expect(sent).toEqual([{ phoneNumberId: "wa-111", to: "+13055550001", body: "Hola, te escribe el equipo" }]);
    expect(await stored(id)).toHaveLength(1);
    const old = await handoffConversation({ channel: "whatsapp", external: "+13055550002", lastCustomerAt: new Date(now.getTime() - 24.5 * 3_600_000) });
    await expect(reply(old, delivery)).rejects.toMatchObject({ reason: "reply_window_expired" });
    expect(sent).toHaveLength(1);
  });
});
