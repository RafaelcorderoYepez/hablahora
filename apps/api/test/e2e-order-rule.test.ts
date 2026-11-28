import { describe, expect, it } from "vitest";

/** La regla del LLM simulado de los e2e para pedidos (la usa e2e/server.mjs). */
const { orderRule, ORDER_MARK, ORDER_CONTACT, ORDER_TABLE, ORDER_ADDRESS } = (await import(new URL("../../../e2e/order-rule.mjs", import.meta.url).href)) as {
  orderRule: (params: unknown, asked: string) => { tool?: { name: string; input: any }; text?: string } | null;
  ORDER_MARK: string;
  ORDER_CONTACT: { name: string; phone: string; email: string };
  ORDER_TABLE: string;
  ORDER_ADDRESS: string;
};

const tools = (...names: string[]) => names.map((name) => ({ name }));
const WEB = tools("get_menu", "quote_order", "confirm_order", "save_customer_contact", "request_human");
const WA = tools("get_menu", "quote_order", "confirm_order", "request_human");

const user = (text: string) => ({ role: "user", content: text });
const system = () => ({ role: "system", content: "Hoy es..." });
const use = (id: string, name: string, input: object = {}) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const result = (id: string, data: unknown) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(data) }] });

const MENU = {
  accepting: true,
  categories: [
    {
      name: "Pizzas",
      items: [
        {
          item_id: "11111111-1111-4111-8111-111111111111",
          name: "Margarita",
          price: "$9.000",
          option_groups: [
            { name: "Tamaño", choose_min: 1, choose_max: 1, options: [{ option_id: "22222222-2222-4222-8222-222222222222", name: "Mediana" }, { option_id: "33333333-3333-4333-8333-333333333333", name: "Grande" }] },
            { name: "Extras", choose_min: 0, choose_max: 2, options: [{ option_id: "44444444-4444-4444-8444-444444444444", name: "Queso" }] },
          ],
        },
      ],
    },
  ],
};
const QUOTED = { quoted: true, order_id: "55555555-5555-4555-8555-555555555555", items: [{ quantity: 1, name: "Margarita" }], total: "$9.000" };

describe("regla de pedidos del LLM de los e2e", () => {
  const first = [system(), user(`${ORDER_MARK} por favor`)];

  it("recorrido del chat web: contacto, carta, cotización (retiro, primer producto, solo las opciones obligatorias) y resumen", () => {
    expect(orderRule({ tools: WEB, messages: first }, "")).toEqual({ tool: { name: "save_customer_contact", input: ORDER_CONTACT } });
    const afterContact = [...first, use("t1", "save_customer_contact"), result("t1", { saved: true })];
    expect(orderRule({ tools: WEB, messages: afterContact }, "")).toEqual({ tool: { name: "get_menu", input: {} } });
    const afterMenu = [...afterContact, use("t2", "get_menu"), result("t2", MENU)];
    expect(orderRule({ tools: WEB, messages: afterMenu }, "")).toEqual({
      tool: {
        name: "quote_order",
        input: { type: "pickup", contact_name: ORDER_CONTACT.name, items: [{ item_id: MENU.categories[0].items[0].item_id, quantity: 1, option_ids: ["22222222-2222-4222-8222-222222222222"] }] },
      },
    });
    const afterQuote = [...afterMenu, use("t3", "quote_order"), result("t3", QUOTED)];
    expect(orderRule({ tools: WEB, messages: afterQuote }, "")).toEqual({ text: "Resumen: 1 x Margarita. Total $9.000. ¿Lo confirmo?" });
  });

  it("las marcas 'mesa' y 'delivery' cotizan a la mesa o con dirección; sin ellas, retiro", () => {
    const quoteFor = (text: string) => {
      const msgs = [system(), user(text), use("t2", "get_menu"), result("t2", MENU)];
      return (orderRule({ tools: WEB, messages: msgs }, "") as { tool: { input: any } }).tool.input;
    };
    const dine = quoteFor(`${ORDER_MARK} mesa`);
    expect(dine).toMatchObject({ type: "dine_in", table_name: ORDER_TABLE });
    expect(dine.delivery_address).toBeUndefined();
    const delivery = quoteFor(`Quiero un ${ORDER_MARK} delivery`);
    expect(delivery).toMatchObject({ type: "delivery", delivery_address: ORDER_ADDRESS });
    expect(delivery.table_name).toBeUndefined();
    expect(quoteFor(ORDER_MARK).type).toBe("pickup");
  });

  it("en WhatsApp no guarda el contacto (el número ya está probado): empieza por la carta", () => {
    expect(orderRule({ tools: WA, messages: first }, "")).toEqual({ tool: { name: "get_menu", input: {} } });
  });

  it("tras el resumen, un 'sí' confirma el borrador y responde con el número de la herramienta", () => {
    const summary = [...first, use("t3", "quote_order"), result("t3", QUOTED), { role: "assistant", content: [{ type: "text", text: "Resumen..." }] }];
    const yes = [...summary, user("Sí"), system()];
    expect(orderRule({ tools: WEB, messages: yes }, "")).toEqual({ tool: { name: "confirm_order", input: { order_id: QUOTED.order_id } } });
    const done = [...yes, use("t4", "confirm_order"), result("t4", { confirmed: true, order_number: 7 })];
    expect(orderRule({ tools: WEB, messages: done }, "")).toEqual({ text: "Listo, tu pedido #7 quedó confirmado." });
    const failed = [...yes, use("t4", "confirm_order"), result("t4", { confirmed: false, reason: "orders_not_accepting" })];
    expect(orderRule({ tools: WEB, messages: failed }, "")).toEqual({ text: "No pude confirmar el pedido: orders_not_accepting." });
  });

  it("si la cotización falla o la carta está vacía, lo dice en lugar de inventar", () => {
    const afterMenu = [...first, use("t2", "get_menu"), result("t2", { categories: [] })];
    expect(orderRule({ tools: WA, messages: afterMenu }, "")).toEqual({ text: "La carta está vacía." });
    const failed = [...first, use("t3", "quote_order"), result("t3", { quoted: false, reason: "orders_not_accepting" })];
    expect(orderRule({ tools: WA, messages: failed }, "")).toEqual({ text: "No pude cotizar el pedido: orders_not_accepting." });
  });

  it("no aplica sin la herramienta, sin la marca, ni con otra respuesta que un 'sí'", () => {
    expect(orderRule({ tools: tools("get_menu", "request_human"), messages: first }, "")).toBeNull();
    expect(orderRule({ tools: WEB, messages: [user("hola")] }, "")).toBeNull();
    expect(orderRule({ tools: WEB }, "")).toBeNull();
    const asked = [...first, use("t3", "quote_order"), result("t3", QUOTED), user("mejor no, gracias")];
    expect(orderRule({ tools: WEB, messages: asked }, "")).toBeNull();
  });
});
