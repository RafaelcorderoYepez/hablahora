import { AgentRunner, BookingService, MemoryEmailSender, WebChatProcessor } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { routeLlm } from "../../src/llm/router.js";
import { buildServer } from "../../src/server.js";
import { ORIGIN } from "../../../../test/support/auth.js";
import { FAKE_MODEL, FakeLlm, say } from "../../../../test/support/fake-llm.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";
import { chatClient } from "../../../../test/support/web-chat.js";

/** Un negocio de un país donde Claude no está disponible (Venezuela) nunca llega a Claude. */

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let now: Date;
const claude = new FakeLlm();
const gemini = new FakeLlm();
const servers: ReturnType<typeof buildServer>[] = [];

/** `restrictedModel` es lo que da GEMINI_MODEL cuando hay GEMINI_API_KEY. */
function chatWith(restrictedModel: string | undefined) {
  const clock = () => now;
  const runner = new AgentRunner({
    db: app,
    bookings: new BookingService(app, clock),
    clock,
    model: FAKE_MODEL,
    restrictedModel,
    llm: routeLlm({ anthropic: claude.client, gemini: restrictedModel ? gemini.client : undefined }),
  });
  const server = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock },
    webChat: new WebChatProcessor({ db: app, runner, clock, log: { info() {}, warn() {}, error() {} } }),
  });
  servers.push(server);
  return chatClient(server.app, AURORA.slug);
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: new MemoryEmailSender(),
  });
  auth = created.auth;
  authDb = created.pool;
});

afterAll(async () => {
  for (const s of servers) await s.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  now = DateTime.fromISO("2026-10-12T12:00", { zone: AURORA.timezone }).toJSDate();
  claude.reset();
  gemini.reset();
});

afterEach(() => {
  expect(claude.stepErrors).toEqual([]);
  expect(gemini.stepErrors).toEqual([]);
});

const toVenezuela = () => admin.query("UPDATE tenants SET country = 'VE', currency = 'USD' WHERE id = $1", [AURORA.tenant]);

describe("país sin Claude (Venezuela)", () => {
  it("responde con el modelo del otro proveedor y no llama a Claude", async () => {
    await toVenezuela();
    const chat = chatWith("gemini-test");
    gemini.script = [say("Hola, ¿en qué te ayudo?")];
    const sessionId = await chat.newSession();
    const { reply } = await chat.send(sessionId, "Hola");
    expect(reply).toBe("Hola, ¿en qué te ayudo?");
    expect(claude.calls).toHaveLength(0);
    expect(gemini.calls).toHaveLength(1);
    expect(gemini.calls[0].model).toBe("gemini-test");
    // el prompt habla del país del negocio y de dólares
    const prompt = (gemini.calls[0].system as { text: string }[]).map((b) => b.text).join("\n");
    expect(prompt).toContain("El negocio está en Venezuela");
    expect(prompt).toContain("dólares");
  });

  it("aunque el negocio tenga elegido un modelo de Claude, usa el otro proveedor", async () => {
    await toVenezuela();
    await admin.query("UPDATE tenants SET agent_model = 'claude-opus-5-5' WHERE id = $1", [AURORA.tenant]);
    const chat = chatWith("gemini-test");
    gemini.script = [say("Hola")];
    await chat.send(await chat.newSession(), "Hola");
    expect(claude.calls).toHaveLength(0);
    expect(gemini.calls[0].model).toBe("gemini-test");
  });

  it("sin otro modelo configurado no hay agente y tampoco se usa Claude como respaldo", async () => {
    await toVenezuela();
    const chat = chatWith(undefined);
    claude.script = [say("esto no debe ocurrir")];
    const { reply } = await chat.send(await chat.newSession(), "Hola");
    expect(claude.calls).toHaveLength(0);
    expect(gemini.calls).toHaveLength(0);
    expect(reply).not.toContain("esto no debe ocurrir");
  });

  it("un negocio de Chile sigue con Claude", async () => {
    const chat = chatWith("gemini-test");
    claude.script = [say("Hola")];
    await chat.send(await chat.newSession(), "Hola");
    expect(claude.calls).toHaveLength(1);
    expect(claude.calls[0].model).toBe(FAKE_MODEL);
    expect(gemini.calls).toHaveLength(0);
  });
});
