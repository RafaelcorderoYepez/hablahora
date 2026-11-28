import type Anthropic from "@anthropic-ai/sdk";
import { createHmac } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentRunner, BookingService, InboundProcessor, OrderService, type WhatsAppSender } from "@hablahora/core";
import { buildServer } from "../../src/server.js";
import { IDS, seed } from "../../../../test/support/fixtures.js";
import { call, FAKE_MODEL, FakeLlm, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { enableOrders, type TestMenu } from "../../../../test/support/orders.js";
import { waPayload } from "../../../../test/support/wa-payload.js";

/**
 * Pedidos por WhatsApp (negocio de EE.UU., dólares): las herramientas son las mismas, el teléfono sale del canal
 * (nadie lo dicta al modelo) y cada número ve solo su negocio.
 */

const SECRET = "app-secret";
const FROM = "13055551234";
let admin: pg.Pool;
let app: pg.Pool;
let server: ReturnType<typeof buildServer>;
let sent: string[];
let M: TestMenu;
const llm = new FakeLlm();
const sender: WhatsAppSender = { sendText: async (_id, _to, body) => void sent.push(body), markRead: async () => {} };

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const orders = new OrderService({ db: app });
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app), orders, model: FAKE_MODEL, llm: llm.client });
  const processor = new InboundProcessor({ db: app, runner, sender, log: { info() {}, warn() {}, error() {} } });
  server = buildServer({ whatsapp: { processor, appSecret: SECRET, verifyToken: "v" } });
  await seed(admin);
  M = await enableOrders(admin, orders, { tenantId: IDS.tenantA, locationId: IDS.locA }, { scale: 0.1, types: ["pickup", "dine_in"] });
});

afterAll(async () => {
  await server.app.close();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await admin.query("TRUNCATE orders, order_items, order_events, order_counters, conversations, conversation_messages, customers, wa_inbound_events, inbound_events, llm_usage, tool_calls CASCADE");
  llm.reset();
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
  const body = JSON.stringify(waPayload({ phoneNumberId, from: FROM, id: `wamid.ord${++seq}`, text }));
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
  it("el negocio con pedidos tiene las herramientas (sin save_customer_contact); el que no los tiene, no", async () => {
    const a = await receive("wa-111", "hola", [say("Hola")]);
    expect(names(a[0])).toEqual(expect.arrayContaining(["get_menu", "quote_order", "confirm_order", "get_order_status", "cancel_order"]));
    expect(names(a[0])).not.toContain("save_customer_contact");
    expect(JSON.stringify(a[0].system)).toContain("Pedidos (retiro, a la mesa y delivery)");
    const b = await receive("wa-222", "hola", [say("Hola")]);
    expect(names(b[0]).filter((n) => /menu|order/.test(n))).toEqual([]);
    expect(JSON.stringify(b[0].system)).not.toContain("Pedidos (");
  });

  it("pedido a la mesa: el teléfono sale del canal, los precios van en dólares y el pedido queda confirmado", async () => {
    let quoted: any;
    let menu: any;
    await receive("wa-111", "quiero pedir a la mesa 1", [
      call("get_menu", {}),
      (p) => ((menu = lastToolResult(p)), call("quote_order", { type: "dine_in", table_name: "Mesa 1", contact_name: "Sam", items: [{ item_id: M.margarita, quantity: 1, option_ids: [M.grande] }] })(p)),
      (p) => ((quoted = lastToolResult(p)), say("Total $12.00. ¿Confirmo?")(p)),
    ]);
    expect(menu.currency).toBe("USD");
    expect(menu.categories[0].items.find((i: any) => i.item_id === M.margarita).price).toBe("$9.00");
    expect(quoted).toMatchObject({ quoted: true, total: "$12.00", missing_contact: [], table: "Mesa 1" });
    await receive("wa-111", "sí", [
      call("confirm_order", () => ({ order_id: quoted.order_id })),
      (p) => say(`Pedido #${lastToolResult(p).order_number} confirmado.`)(p),
    ]);
    expect(sent.at(-1)).toBe("Pedido #1 confirmado.");
    const [order] = (await admin.query("SELECT * FROM orders WHERE tenant_id = $1", [IDS.tenantA])).rows;
    expect(order).toMatchObject({ status: "new", number: 1, total: 1200, currency: "USD", contact_phone: `+${FROM}`, contact_name: "Sam", table_name: "Mesa 1" });
  });

  it("delivery no está entre los tipos que acepta este sitio", async () => {
    let r: any;
    await receive("wa-111", "delivery", [
      call("quote_order", { type: "delivery", delivery_address: "Calle 1", contact_name: "Sam", items: [{ item_id: M.margarita, quantity: 2, option_ids: [M.mediana] }] }),
      (p) => ((r = lastToolResult(p)), say("Solo retiro o mesa")(p)),
    ]);
    expect(r).toMatchObject({ quoted: false, reason: "order_type_not_allowed" });
  });
});
