// Regla del LLM simulado de los e2e para pedidos (aparte para poder probarla sin levantar el servidor).
// Si la herramienta quote_order está disponible y el cliente escribió la marca, el "modelo" hace el recorrido fijo:
// (save_customer_contact en el chat web) → get_menu → quote_order del primer producto (retiro, con nombre) →
// resumen con el total del resultado. Cuando el cliente responde "sí": confirm_order y responde con el número que
// devolvió la herramienta. No decide nada propio: solo repite lo que devuelven las herramientas.

/** frase que activa la regla (en minúsculas); "pedido e2e mesa" y "pedido e2e delivery" cambian el tipo de pedido (retiro por defecto) */
export const ORDER_MARK = "pedido e2e";
export const ORDER_TABLE = "Mesa 3"; // una mesa del rubro restaurante sembrado (el motor valida que exista)
export const ORDER_ADDRESS = "Av. Siempre Viva 742, Providencia";
export const ORDER_CONTACT = { name: "Cliente Pedido", phone: "+56 9 5555 0177", email: "pedido@cliente.test" };

const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : String(m.content));
const dataOf = (block) => {
  try {
    return JSON.parse(typeof block.content === "string" ? block.content : block.content[0].text);
  } catch {
    return {};
  }
};
const YES = /^\s*(sí|si|yes|ok|dale|confirmo)(?![\p{L}])/iu;

/**
 * @param {{ tools?: { name: string }[], messages: any[] }} params lo que recibe el modelo
 * @returns {{ tool: { name: string, input: object } } | { text: string } | null} null si la regla no aplica
 */
export function orderRule(params, _askedText) {
  const names = (params.tools ?? []).map((t) => t.name);
  if (!names.includes("quote_order")) return null;
  const msgs = params.messages ?? [];
  // mensajes de texto del cliente (las herramientas también son role "user", pero sin texto)
  const userTexts = msgs.map((m, i) => ({ i, text: m.role === "user" ? textOf(m).trim().toLowerCase() : "" })).filter((x) => x.text);
  const mark = userTexts.findLast((x) => x.text.includes(ORDER_MARK));
  if (!mark) return null;
  const asked = userTexts.at(-1);

  // herramientas que ya corrieron en este turno (después del último texto del cliente), con su resultado
  const uses = new Map();
  for (const m of msgs.slice(asked.i)) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") uses.set(b.id, b);
  const results = msgs
    .slice(asked.i)
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === "tool_result")
    .map((b) => ({ name: uses.get(b.tool_use_id)?.name, data: dataOf(b) }));
  const last = results.at(-1);
  const tool = (name, input) => ({ tool: { name, input } });

  if (asked.i === mark.i) {
    if (!last) return names.includes("save_customer_contact") ? tool("save_customer_contact", ORDER_CONTACT) : tool("get_menu", {});
    if (last.name === "save_customer_contact") return tool("get_menu", {});
    if (last.name === "get_menu") {
      const item = last.data.categories?.[0]?.items?.[0];
      if (!item) return { text: "La carta está vacía." };
      const optionIds = (item.option_groups ?? []).flatMap((g) => (g.options ?? []).slice(0, g.choose_min).map((o) => o.option_id));
      const kind = mark.text.includes(`${ORDER_MARK} mesa`) ? "dine_in" : mark.text.includes(`${ORDER_MARK} delivery`) ? "delivery" : "pickup";
      return tool("quote_order", {
        type: kind,
        contact_name: ORDER_CONTACT.name,
        ...(kind === "dine_in" ? { table_name: ORDER_TABLE } : {}),
        ...(kind === "delivery" ? { delivery_address: ORDER_ADDRESS } : {}),
        items: [{ item_id: item.item_id, quantity: 1, option_ids: optionIds }],
      });
    }
    if (last.name === "quote_order") {
      if (!last.data.quoted) return { text: `No pude cotizar el pedido: ${last.data.reason ?? "error"}.` };
      const lines = last.data.items.map((i) => `${i.quantity} x ${i.name}`).join(", ");
      return { text: `Resumen: ${lines}. Total ${last.data.total}. ¿Lo confirmo?` };
    }
    return null;
  }

  // el cliente respondió después del resumen
  if (!YES.test(asked.text)) return null;
  if (!last) {
    // el order_id del último quote_order de la conversación
    const quoted = msgs
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result")
      .map(dataOf)
      .findLast((d) => d.quoted && d.order_id);
    return quoted ? tool("confirm_order", { order_id: quoted.order_id }) : { text: "No tengo un pedido para confirmar." };
  }
  if (last.name === "confirm_order") {
    return last.data.confirmed ? { text: `Listo, tu pedido #${last.data.order_number} quedó confirmado.` } : { text: `No pude confirmar el pedido: ${last.data.reason ?? "error"}.` };
  }
  return null;
}
