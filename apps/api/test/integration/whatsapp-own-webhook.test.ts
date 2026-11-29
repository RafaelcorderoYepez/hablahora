import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, BookingService, ChannelConnectionService, type WhatsAppSetup } from "@hablahora/core";
import { buildServer } from "../../src/server.js";
import { requestSerializer } from "../../src/log-serializers.js";
import { FakeLlm, FAKE_MODEL, say } from "../../../../test/support/fake-llm.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { seed, IDS } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { connectBoth, hmac, makeOwn, ownBody, postOwn, WA_OWN } from "../../../../test/support/whatsapp-own.js";

/**
 * Webhook de WhatsApp por conexión (`/api/webhooks/whatsapp/:clave`): verificación con el token de ESA conexión, firma con
 * el App Secret de ESA conexión, claves cruzadas entre negocios, desconexión y registros sin secretos.
 */

const KEY = randomBytes(32).toString("base64");
const GLOBAL_SECRET = "secreto-global-de-la-plataforma";
const llm = new FakeLlm();
let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let own: ReturnType<typeof makeOwn>;
let setup: { a: WhatsAppSetup; b: WhatsAppSetup };
const servers: ReturnType<typeof buildServer>[] = [];
const clock = () => new Date("2026-10-12T16:00:00Z");
const keyOf = (s: WhatsAppSetup) => s.webhookPath.split("/").pop()!;
const count = async (sql: string) => (await admin.query(sql)).rows[0].n as number;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
});
afterAll(async () => {
  for (const s of servers) await s.app.close();
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await admin.query("TRUNCATE channel_connections, conversations, inbound_events CASCADE");
  graph = new FakeWhatsAppGraph();
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app, clock), clock, model: FAKE_MODEL, llm: llm.client });
  own = makeOwn({ app, runner, key: KEY, graph, clock });
  servers.push(own.server);
  setup = await connectBoth(own.own, graph);
  llm.reset();
  llm.thinking = false;
});
afterEach(() => expect(llm.stepErrors).toEqual([]));

const q = (path: string, mode: string, token: string, challenge = "4242") => `${path}?hub.mode=${mode}&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=${challenge}`;

describe("GET: verificación de Meta con el token de la conexión", () => {
  it("responde el desafío solo con el token de verificación de esa conexión", async () => {
    const ok = await own.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("4242");
    expect(ok.headers["content-type"]).toContain("text/plain");
    const okB = await own.server.app.inject({ url: q(setup.b.webhookPath, "subscribe", setup.b.verifyToken, "77") });
    expect(okB.body).toBe("77");
  });

  it("token equivocado, el de otra conexión, otro modo o sin token: 403 sin cuerpo (todos iguales)", async () => {
    const bads = [
      q(setup.a.webhookPath, "subscribe", "otro-token"),
      q(setup.a.webhookPath, "subscribe", setup.b.verifyToken), // el token de B no abre la URL de A
      q(setup.a.webhookPath, "subscribe", setup.a.verifyToken.slice(0, -1)),
      q(setup.a.webhookPath, "subscribe", `${setup.a.verifyToken}x`),
      q(setup.a.webhookPath, "unsubscribe", setup.a.verifyToken),
      `${setup.a.webhookPath}?hub.mode=subscribe&hub.challenge=1`,
      setup.a.webhookPath,
      `${setup.a.webhookPath}?hub.mode=subscribe&hub.verify_token=${setup.a.verifyToken}&hub.verify_token=${setup.a.verifyToken}&hub.challenge=1`, // un arreglo no es un texto
    ];
    for (const url of bads) {
      const res = await own.server.app.inject({ url });
      expect(res.statusCode, url).toBe(403);
      expect(res.body).toBe("");
    }
  });

  it("clave desconocida, mal formada o de otro ancho: la misma respuesta uniforme (403)", async () => {
    for (const key of ["a".repeat(43), "x", "a".repeat(44), "..%2F..%2Fetc", "a".repeat(42) + "!"]) {
      const res = await own.server.app.inject({ url: q(`/api/webhooks/whatsapp/${key}`, "subscribe", setup.a.verifyToken) });
      expect(res.statusCode, key).toBe(403);
      expect(res.body).toBe("");
    }
  });

  it("el token de verificación no se parece al webhook global: el del entorno no abre una conexión", async () => {
    expect((await own.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", "verify-me") })).statusCode).toBe(403);
  });
});

describe("POST: firma con el App Secret de la conexión", () => {
  it("firma válida con el secreto de esa conexión: 200 y se procesa con SU número y SU token", async () => {
    llm.script = [say("Hola desde A")];
    const raw = ownBody(WA_OWN.a.phone, { text: "hola" });
    const res = await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    expect(res.statusCode).toBe(200);
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect(graph.sends).toHaveLength(1);
    expect(graph.sends[0]).toMatchObject({ phoneNumberId: WA_OWN.a.phone, auth: graph.numbers.get(WA_OWN.a.phone)!.token, body: { to: "13055551234", text: { body: "Hola desde A" } } });
  });

  it("sin firma, firma mala, de otro cuerpo o del secreto global: 401 y nada se procesa", async () => {
    const raw = ownBody(WA_OWN.a.phone);
    llm.script = [say("no debería llegar")];
    for (const sig of [null, "sha256=00", "sha256=", "md5=abc", hmac(raw, "otro-secreto-0123456789"), hmac(raw + " ", WA_OWN.a.secret), hmac(raw, GLOBAL_SECRET)]) {
      const res = await postOwn(own.server, setup.a.webhookPath, raw, sig);
      expect(res.statusCode, String(sig)).toBe(401);
      expect(res.body).toBe("");
    }
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
    expect(graph.sends).toHaveLength(0);
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM inbound_events")).toBe(0);
  });

  it("firmado con el secreto de OTRA conexión: 401 (cada URL exige el secreto de su propia conexión)", async () => {
    const raw = ownBody(WA_OWN.a.phone);
    expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.b.secret))).statusCode).toBe(401);
    const rawB = ownBody(WA_OWN.b.phone);
    expect((await postOwn(own.server, setup.b.webhookPath, rawB, hmac(rawB, WA_OWN.a.secret))).statusCode).toBe(401);
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
  });

  it("clave desconocida o mal formada: 401, igual que una firma mala (no revela si la clave existe)", async () => {
    const raw = ownBody(WA_OWN.a.phone);
    const known = await postOwn(own.server, setup.a.webhookPath, raw, "sha256=00");
    for (const key of ["a".repeat(43), "x", "a".repeat(44)]) {
      const res = await postOwn(own.server, `/api/webhooks/whatsapp/${key}`, raw, hmac(raw, WA_OWN.a.secret));
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe(known.body);
    }
  });

  it("la clave de A con un cuerpo para el número de B, bien firmado con el secreto de A: 200 pero se ignora", async () => {
    llm.script = [say("no debería llegar")];
    const raw = ownBody(WA_OWN.b.phone, { text: "hola B" });
    const res = await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    expect(res.statusCode).toBe(200);
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
    expect(graph.sends).toHaveLength(0);
    expect(await count("SELECT count(*)::int AS n FROM conversations")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM inbound_events")).toBe(0);
  });

  it("un lote con un mensaje propio y otro de otro número: solo se atiende el propio", async () => {
    llm.script = [say("solo A")];
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [JSON.parse(ownBody(WA_OWN.b.phone, { id: "wamid.ajeno" })).entry[0], JSON.parse(ownBody(WA_OWN.a.phone, { id: "wamid.propio" })).entry[0]],
    });
    expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(200);
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(1);
    expect((await admin.query("SELECT event_id FROM inbound_events")).rows).toEqual([{ event_id: "wamid.propio" }]);
  });

  it("cuerpo que no es JSON o con forma rara, bien firmado: 200 y nada pasa", async () => {
    for (const raw of ["esto no es json", "", "null", "[]", JSON.stringify({ object: "whatsapp_business_account", entry: [null, { changes: null }] }), JSON.stringify({ object: "instagram", entry: [] })]) {
      const res = await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
      expect(res.statusCode, raw).toBe(200);
    }
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
  });

  it("responde 200 de inmediato: no espera al agente ni al envío", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new FakeWhatsAppGraph();
    slow.numbers.set(WA_OWN.a.phone, graph.numbers.get(WA_OWN.a.phone)!);
    const orig = slow.fetch;
    slow.fetch = async (i, init) => (await gate, orig(i, init));
    const runner = new AgentRunner({ db: app, bookings: new BookingService(app, clock), clock, model: FAKE_MODEL, llm: llm.client });
    const slowOwn = makeOwn({ app, runner, key: KEY, graph: slow, clock });
    servers.push(slowOwn.server);
    llm.script = [say("tarde")];
    const raw = ownBody(WA_OWN.a.phone, { id: "wamid.lento" });
    const res = await postOwn(slowOwn.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    expect(res.statusCode).toBe(200);
    expect(slow.sends).toHaveLength(0);
    release();
    await slowOwn.server.background.idle();
    expect(slow.sends).toHaveLength(1);
  });
});

describe("desconexión y estado de la conexión", () => {
  it("desconectar: la URL deja de funcionar (GET 403, POST 401) y los mensajes no se procesan", async () => {
    await own.own.service.disconnect(WA_OWN.a.tenant, WA_OWN.a.location);
    const raw = ownBody(WA_OWN.a.phone);
    expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(401);
    expect((await own.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) })).statusCode).toBe(403);
    // la otra conexión sigue
    expect((await own.server.app.inject({ url: q(setup.b.webhookPath, "subscribe", setup.b.verifyToken) })).statusCode).toBe(200);
    await own.server.background.idle();
    expect(llm.calls).toHaveLength(0);
  });

  it("una conexión vencida, con error o desactivada no recibe nada (como las demás: hay que reconectar)", async () => {
    for (const status of ["expired", "error", "disabled"]) {
      await admin.query("UPDATE channel_connections SET status = $1 WHERE location_id = $2", [status, WA_OWN.a.location]);
      const raw = ownBody(WA_OWN.a.phone);
      expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode, status).toBe(401);
      expect((await own.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) })).statusCode, status).toBe(403);
    }
    // reconectar la deja en 'ok' con la misma URL
    const again = await own.own.service.connect(WA_OWN.a.tenant, WA_OWN.a.location, { phoneNumberId: WA_OWN.a.phone, wabaId: WA_OWN.a.waba, accessToken: graph.numbers.get(WA_OWN.a.phone)!.token, appSecret: WA_OWN.a.secret });
    expect(again.webhookPath).toBe(setup.a.webhookPath);
    llm.script = [say("de vuelta")];
    const raw = ownBody(WA_OWN.a.phone);
    expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(200);
    await own.server.background.idle();
    expect(graph.sends).toHaveLength(1);
  });

  it("rotar la URL: la anterior deja de valer y la nueva, con el mismo secreto, funciona", async () => {
    const rotated = await own.own.service.rotateWebhook(WA_OWN.a.tenant, WA_OWN.a.location);
    const raw = ownBody(WA_OWN.a.phone);
    expect((await postOwn(own.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(401);
    llm.script = [say("nueva")];
    expect((await postOwn(own.server, rotated.webhookPath, raw, hmac(raw, WA_OWN.a.secret))).statusCode).toBe(200);
    await own.server.background.idle();
    expect(graph.sends).toHaveLength(1);
  });

  it("sin WhatsApp por sitio configurado la ruta no existe; el parser de cuerpo crudo no afecta al resto de la API", async () => {
    const bare = buildServer({});
    servers.push(bare);
    expect((await bare.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) })).statusCode).toBe(404);
    expect((await bare.app.inject({ method: "POST", url: setup.a.webhookPath, payload: "{}", headers: { "content-type": "application/json" } })).statusCode).toBe(404);
    expect((await own.server.app.inject({ method: "POST", url: "/api/otra-cosa", payload: { a: 1 } })).statusCode).toBe(404);
  });
});

describe("nada secreto en respuestas ni registros", () => {
  it("el registro de acceso no lleva la clave del webhook, ni la consulta (hub.verify_token), ni secretos", async () => {
    const lines: string[] = [];
    const runner = new AgentRunner({ db: app, bookings: new BookingService(app, clock), clock, model: FAKE_MODEL, llm: llm.client });
    const logged = makeOwn({
      app,
      runner,
      key: KEY,
      graph,
      clock,
      logger: { level: "info", serializers: { req: requestSerializer }, stream: { write: (s: string) => void lines.push(s) } } as never,
    });
    servers.push(logged.server);
    llm.script = [say("ok")];
    await logged.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) });
    await logged.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", "token-malo") });
    const raw = ownBody(WA_OWN.a.phone);
    await postOwn(logged.server, setup.a.webhookPath, raw, hmac(raw, WA_OWN.a.secret));
    await postOwn(logged.server, setup.a.webhookPath, raw, hmac(raw, "mal-secreto-0123456789"));
    await logged.server.background.idle();
    const all = lines.join("");
    expect(all).toContain("/api/webhooks/whatsapp/:key");
    for (const secret of [keyOf(setup.a), setup.a.verifyToken, "token-malo", "hub.verify_token", WA_OWN.a.secret, graph.numbers.get(WA_OWN.a.phone)!.token]) expect(all).not.toContain(secret);
  });

  it("la API de conexiones nunca devuelve token, secreto ni verificación en el estado", async () => {
    const dump = JSON.stringify(await own.own.service.status(WA_OWN.a.tenant));
    for (const secret of [graph.numbers.get(WA_OWN.a.phone)!.token, WA_OWN.a.secret, setup.a.verifyToken]) expect(dump).not.toContain(secret);
    expect(dump).toContain(keyOf(setup.a)); // la URL sí: es lo que el administrador pega en Meta
  });
});

describe("la conexión del webhook global (WA_*) sigue igual", () => {
  it("una conexión de plataforma no tiene clave de webhook ni responde en las URL por conexión", async () => {
    await new ChannelConnectionService(app, KEY).upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "tok" });
    expect((await own.server.app.inject({ url: q(setup.a.webhookPath, "subscribe", setup.a.verifyToken) })).statusCode).toBe(403);
  });
});
