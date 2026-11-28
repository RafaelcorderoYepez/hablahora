import { describe, expect, it } from "vitest";

/** La regla del LLM simulado de los e2e para reservar en otro sitio (la usa e2e/server.mjs). */
const { siteRule, SITE_MARK } = (await import(new URL("../../../e2e/site-rule.mjs", import.meta.url).href)) as {
  siteRule: (params: unknown, asked: string) => ({ tool: { name: string; input: any } } | { text: string }) | null;
  SITE_MARK: string;
};

const SYSTEM = [{ type: "text", text: "Otros sitios de la empresa:\n- Aurora Norte (site: aurora-norte · Dirección: Av. Recoleta 456)\nTú atiendes este sitio" }];
const TOOLS = [{ name: "check_availability", input_schema: { properties: { site: { enum: ["salon-aurora", "aurora-norte"] } } } }];
const asked = `${SITE_MARK} 2026-12-02`;
const user = (text: string) => ({ role: "user", content: text });
const use = (id: string, name: string, input: object) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const res = (id: string, data: object) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(data) }] });
const run = (messages: unknown[], extra: object = {}) => siteRule({ system: SYSTEM, tools: TOOLS, messages, ...extra }, asked);

describe("regla de reserva en otro sitio del LLM de los e2e", () => {
  it("recorre contacto, servicios, disponibilidad, apartado y confirmación, siempre con la clave del otro sitio", () => {
    expect(run([user(asked)])).toMatchObject({ tool: { name: "save_customer_contact" } });
    const m1 = [user(asked), use("a", "save_customer_contact", {}), res("a", { saved: true })];
    expect(run(m1)).toEqual({ tool: { name: "list_services", input: { site: "aurora-norte" } } });
    const m2 = [...m1, use("b", "list_services", { site: "aurora-norte" }), res("b", { services: [{ service_id: "s1", name: "Corte de mujer" }] })];
    expect(run(m2)).toEqual({ tool: { name: "check_availability", input: { site: "aurora-norte", service_id: "s1", date: "2026-12-02", party_size: 1, preferred_time: "11:00" } } });
    const m3 = [...m2, use("c", "check_availability", { service_id: "s1" }), res("c", { options: [{ time: "11:00" }] })];
    expect(run(m3)).toEqual({ tool: { name: "hold_slot", input: { site: "aurora-norte", service_id: "s1", date: "2026-12-02", time: "11:00", party_size: 1 } } });
    const m4 = [...m3, use("d", "hold_slot", {}), res("d", { held: true, booking_id: "b1" })];
    expect(run(m4)).toEqual({ tool: { name: "confirm_booking", input: { booking_id: "b1" } } });
    const m5 = [...m4, use("e", "confirm_booking", {}), res("e", { confirmed: true, summary: { site: "Aurora Norte" } })];
    expect(run(m5)).toEqual({ text: "Listo, quedó confirmada en Aurora Norte." });
  });

  it("no aplica sin la frase, ni sin el parámetro site en las herramientas", () => {
    expect(siteRule({ system: SYSTEM, tools: TOOLS, messages: [user("hola")] }, "hola")).toBeNull();
    expect(run([user(asked)], { tools: [{ name: "check_availability", input_schema: { properties: {} } }] })).toBeNull();
  });

  it("sin otro sitio en el prompt no inventa una clave", () => {
    expect(run([user(asked)], { system: "Hola" })).toEqual({ text: "No encontré otro sitio para reservar." });
  });
});
