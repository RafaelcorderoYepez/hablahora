// Regla del LLM simulado de los e2e para el inventario de vehículos (aparte para poder probarla sin levantar el servidor).
// Si search_vehicles está disponible y el cliente escribió la marca, el "modelo" busca una SUV usada con tope de precio
// y repite lo que devolvió la herramienta (unidades, precio ya formateado y aviso de precios). No calcula ni inventa nada.

/** frase que activa la regla (en minúsculas) */
export const VEHICLE_MARK = "autos e2e";
/** presupuesto del cliente: 15 millones de pesos (la herramienta recibe pesos, la unidad mínima del CLP) */
export const VEHICLE_MAX_PRICE = 15_000_000;

const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : String(m.content));
const dataOf = (block) => {
  try {
    return JSON.parse(typeof block.content === "string" ? block.content : block.content[0].text);
  } catch {
    return {};
  }
};

/**
 * @param {{ tools?: { name: string }[], messages: any[] }} params lo que recibe el modelo
 * @returns {{ tool: { name: string, input: object } } | { text: string } | null} null si la regla no aplica
 */
export function vehicleRule(params, _askedText) {
  const names = (params.tools ?? []).map((t) => t.name);
  if (!names.includes("search_vehicles")) return null;
  const msgs = params.messages ?? [];
  const userTexts = msgs.map((m, i) => ({ i, text: m.role === "user" ? textOf(m).trim().toLowerCase() : "" })).filter((x) => x.text);
  const asked = userTexts.at(-1);
  if (!asked || !asked.text.includes(VEHICLE_MARK)) return null;

  // herramientas que ya corrieron en este turno (después del último texto del cliente)
  const uses = new Map();
  for (const m of msgs.slice(asked.i)) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") uses.set(b.id, b);
  const result = msgs
    .slice(asked.i)
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === "tool_result")
    .map((b) => ({ name: uses.get(b.tool_use_id)?.name, data: dataOf(b) }))
    .at(-1);

  if (!result) return { tool: { name: "search_vehicles", input: { condition: "used", body_type: "suv", max_price: VEHICLE_MAX_PRICE } } };
  if (result.name !== "search_vehicles") return null;
  const { vehicles = [], total = 0, price_disclaimer: disclaimer } = result.data;
  if (!vehicles.length) return { text: "No tengo unidades disponibles que cumplan eso ahora." };
  const lines = vehicles.map((v) => `${v.reference}: ${v.brand} ${v.model} ${v.year}, ${v.price ?? "consultar"}, sucursal ${v.site?.name ?? v.site ?? ""}`.trim()).join(" | ");
  return { text: `Encontré ${total} unidad(es): ${lines}.${disclaimer ? ` ${disclaimer}` : ""}` };
}
