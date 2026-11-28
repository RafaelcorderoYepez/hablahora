// Regla del LLM simulado de los e2e para reservar en otro sitio de la empresa (aparte para poder probarla sin
// levantar el servidor). Si el cliente escribe la marca con una fecha (YYYY-MM-DD) y las herramientas traen el
// parámetro `site`, el "modelo" toma la clave del otro sitio de la lista "Otros sitios de la empresa" del prompt y
// hace el recorrido fijo: contacto → servicios del otro sitio → disponibilidad → apartar → confirmar, siempre con
// `site`. Responde repitiendo el sitio que devolvió la herramienta. No decide nada propio.

/** frase que activa la regla (en minúsculas) */
export const SITE_MARK = "reserva norte e2e";
export const SITE_CONTACT = { name: "Cliente Norte", phone: "+56 9 5555 0199", email: "norte@cliente.test" };

const systemText = (system) => (Array.isArray(system) ? system.map((b) => b.text ?? "").join("\n\n") : String(system ?? ""));
const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ") : String(m.content));

/**
 * @param {{ system?: unknown, tools?: { name: string, input_schema?: any }[], messages: any[] }} params lo que recibe el modelo
 * @param {string} askedText último mensaje de texto del cliente, en minúsculas
 * @returns {{ tool: { name: string, input: object } } | { text: string } | null} null si la regla no aplica
 */
export function siteRule(params, askedText) {
  if (!askedText.includes(SITE_MARK)) return null;
  const tools = params.tools ?? [];
  if (!tools.some((t) => t.name === "check_availability" && t.input_schema?.properties?.site)) return null;
  const site = systemText(params.system).match(/\(site: ([a-z0-9-]+)/)?.[1];
  const date = askedText.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  if (!site || !date) return { text: "No encontré otro sitio para reservar." };
  const tool = (name, input) => ({ tool: { name, input } });

  const msgs = params.messages.filter((m) => m.role !== "system");
  const uses = new Map();
  for (const m of msgs) for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "tool_use") uses.set(b.id, b);
  const last = msgs.at(-1);
  const result = (Array.isArray(last.content) ? last.content : []).findLast((b) => b.type === "tool_result");
  if (!result) return tool("save_customer_contact", SITE_CONTACT);
  const use = uses.get(result.tool_use_id);
  const data = JSON.parse(typeof result.content === "string" ? result.content : result.content[0].text);

  if (use.name === "save_customer_contact") return tool("list_services", { site });
  if (use.name === "list_services") {
    const corte = data.services?.find((s) => /corte/i.test(s.name));
    return corte ? tool("check_availability", { site, service_id: corte.service_id, date, party_size: 1, preferred_time: "11:00" }) : { text: "No encontré el servicio." };
  }
  if (use.name === "check_availability" && data.options?.length) {
    return tool("hold_slot", { site, service_id: use.input.service_id, date, time: data.options[0].time, party_size: 1 });
  }
  if (use.name === "hold_slot" && data.held) return tool("confirm_booking", { booking_id: data.booking_id });
  if (use.name === "confirm_booking" && data.confirmed) return { text: `Listo, quedó confirmada en ${data.summary.site}.` };
  return { text: "No pude reservar en el otro sitio." };
}
