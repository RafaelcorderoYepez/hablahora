import { randomUUID } from "node:crypto";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import { AgentRunner, BookingService, KnowledgeService, VehicleService, WebChatProcessor } from "@hablahora/core";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../src/server.js";
import { call, FAKE_MODEL, FakeLlm, lastToolResult, say } from "../../../../test/support/fake-llm.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { chatClient } from "../../../../test/support/web-chat.js";

/**
 * Cableado de la regla de financiamiento: con inventario y fuentes, la herramienta search_business_info está disponible
 * y el guion la llama ante una pregunta de financiamiento; la respuesta cita el título de la fuente. Esto prueba el
 * cableado (herramienta ofrecida, regla en el prompt, resultado llega al modelo), NO el comportamiento del modelo real.
 */

let admin: pg.Pool;
let app: pg.Pool;
let server: ReturnType<typeof buildServer>;
let chat: ReturnType<typeof chatClient>;
let knowledge: KnowledgeService;
const llm = new FakeLlm();

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  knowledge = new KnowledgeService({ db: app });
  const vehicles = new VehicleService({ db: app });
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app), knowledge, vehicles, model: FAKE_MODEL, llm: llm.client });
  const quiet = { info() {}, warn() {}, error() {} };
  server = buildServer({ webChat: new WebChatProcessor({ db: app, runner, log: quiet }), chatSessionsPerIpPerHour: 100_000 });
  chat = chatClient(server.app, AURORA.slug as string);
  await seedSalonAurora(admin);
  await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [AURORA.tenant]);
  await vehicles.updateSettings(AURORA.tenant, { enabled: true });
  await vehicles.create(AURORA.tenant, {
    locationId: AURORA.location, stockCode: `V-${randomUUID().slice(0, 6)}`, brand: "Toyota", model: "Corolla", year: 2020,
    condition: "used", bodyType: "sedan", fuel: "gasoline", transmission: "automatic", mileageKm: 40000, price: 12_000_000,
  });
});

afterAll(async () => {
  await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant]);
  await server.app.close();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant]);
  llm.reset();
});

afterEach(() => {
  expect(llm.stepErrors).toEqual([]);
  expect(llm.script).toEqual([]);
});

describe("financiamiento con inventario y fuentes", () => {
  it("la regla pide consultar las fuentes, la herramienta se ofrece y la respuesta cita el título", async () => {
    await knowledge.createNote(AURORA.tenant, { title: "Financiamiento", text: "Financiamos hasta en 48 cuotas con pie del 20 por ciento, sujeto a evaluación crediticia." });
    llm.script = [
      (p) => {
        const sys = (p.system as { text: string }[]).map((b) => b.text).join("\n");
        expect(sys).toContain("si tienes la herramienta search_business_info, consúltala PRIMERO");
        expect(((p.tools ?? []) as { name: string }[]).map((t) => t.name)).toContain("search_business_info");
        return call("search_business_info", { query: "financiamiento cuotas pie" })(p);
      },
      (p) => {
        const r = lastToolResult(p);
        expect(r.passages[0]).toEqual({ source: "Financiamiento", text: expect.stringContaining("48 cuotas") });
        return say("Según «Financiamiento»: hasta 48 cuotas con pie del 20 %, sujeto a evaluación. Un asesor lo confirma.")(p);
      },
    ];
    const session = await chat.newSession();
    const { reply, events } = await chat.send(session, "¿tienen financiamiento?");
    expect(events.at(-1)?.event).toBe("done");
    expect(reply).toContain("Financiamiento");
    const { rows } = await admin.query(
      `SELECT tc.name FROM tool_calls tc JOIN conversations c ON c.id = tc.conversation_id WHERE c.external_id = $1`, [session]);
    expect(rows.map((r) => r.name)).toEqual(["search_business_info"]);
  });
});
