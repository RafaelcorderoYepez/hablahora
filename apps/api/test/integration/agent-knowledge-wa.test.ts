import type Anthropic from "@anthropic-ai/sdk";
import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, BookingService, InboundProcessor, KnowledgeService, type WhatsAppSender } from "@hablahora/core";
import { buildServer } from "../../src/server.js";
import { IDS, seed } from "../../../../test/support/fixtures.js";
import { call, FAKE_MODEL, FakeLlm, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { waPayload } from "../../../../test/support/wa-payload.js";

/** search_business_info por WhatsApp: la herramienta sale en este canal también, y cada número ve solo su negocio. */

const SECRET = "app-secret";
let admin: pg.Pool;
let app: pg.Pool;
let server: ReturnType<typeof buildServer>;
let knowledge: KnowledgeService;
let sent: string[];
const llm = new FakeLlm();
const sender: WhatsAppSender = { sendText: async (_id, _to, body) => void sent.push(body), markRead: async () => {} };

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  knowledge = new KnowledgeService({ db: app });
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app), knowledge, model: FAKE_MODEL, llm: llm.client });
  const processor = new InboundProcessor({ db: app, runner, sender, log: { info() {}, warn() {}, error() {} } });
  server = buildServer({ whatsapp: { processor, appSecret: SECRET, verifyToken: "v" } });
});

afterAll(async () => {
  await server.app.close();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seed(admin);
  llm.reset();
  // la misma conversación de WhatsApp cambia de lista de herramientas al aparecer la primera fuente: la API real
  // descarta entonces los bloques de pensamiento viejos (drop_block); el modelo simulado los rechazaría
  llm.thinking = false;
  sent = [];
});

afterEach(() => {
  expect(llm.stepErrors).toEqual([]);
  expect(llm.script).toEqual([]);
});

let seq = 0;
async function receive(phoneNumberId: string, text: string, steps: Step[]) {
  llm.script = steps;
  const first = llm.calls.length;
  const body = JSON.stringify(waPayload({ phoneNumberId, from: "13055551234", id: `wamid.kb${++seq}`, text }));
  const res = await server.app.inject({
    method: "POST",
    url: "/webhook",
    payload: body,
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex") },
  });
  expect(res.statusCode).toBe(200);
  await server.background.idle();
  return llm.calls.slice(first);
}
const names = (p: Anthropic.MessageCreateParamsNonStreaming) => ((p.tools ?? []) as Anthropic.Tool[]).map((t) => t.name);

describe("WhatsApp", () => {
  it("sin fuentes no hay herramienta; con fuentes sí, y cada número ve solo las de su negocio", async () => {
    const none = await receive("wa-111", "hola", [say("Hola")]);
    expect(names(none[0])).not.toContain("search_business_info");
    expect(names(none[0])).not.toContain("save_customer_contact"); // WhatsApp: el número ya está probado

    await knowledge.createNote(IDS.tenantA, { title: "Carta Trattoria", text: "Servimos pasta fresca y tiramisú casero." });
    await knowledge.createNote(IDS.tenantB, { title: "Precios Salón", text: "El tinte cuesta 40 dólares y la pasta capilar 10." });

    const a = await receive("wa-111", "¿tienen pasta?", [
      call("search_business_info", { query: "pasta" }),
      (p) => {
        expect(lastToolResult(p).passages.map((x: any) => x.source)).toEqual(["Carta Trattoria"]);
        return say("Sí, en la Carta Trattoria hay pasta fresca.")(p);
      },
    ]);
    expect(names(a[0])).toContain("search_business_info");
    expect(a[0].system).toBeDefined();
    expect(JSON.stringify(a[0].system)).toContain("Fuentes del negocio:");
    expect(sent.at(-1)).toContain("Carta Trattoria");

    const b = await receive("wa-222", "¿cuánto cuesta el tinte? y la pasta", [
      call("search_business_info", { query: "tinte pasta" }),
      (p) => {
        expect(lastToolResult(p).passages.map((x: any) => x.source)).toEqual(["Precios Salón"]);
        expect(JSON.stringify(lastToolResult(p))).not.toMatch(/tiramisú|Trattoria/);
        return say("El tinte cuesta 40 dólares (Precios Salón).")(p);
      },
    ]);
    expect(names(b[0])).toContain("search_business_info");
  });
});
