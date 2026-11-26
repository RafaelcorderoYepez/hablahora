import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/index.js";
import type { AgentSettings } from "../src/agent/conversations.js";
import { bookingTools, stayTools, toolsForModel } from "../src/agent/tools.js";

/**
 * El prompt de profesionales y mesas no cambia con el modelo de alojamiento (queda fijo en un
 * snapshot) y cada modelo tiene su juego de herramientas, siempre el mismo para el mismo negocio.
 */

const settings = (bookingModel: AgentSettings["bookingModel"]): AgentSettings => ({
  tenantName: "Negocio Prueba",
  publicName: null,
  country: "CL",
  currency: "CLP",
  businessType: "Rubro de prueba",
  bookingModel,
  locationName: "Centro",
  timezone: "America/Santiago",
  tone: "warm",
  instructions: "Abrimos todos los días.",
  instructionsEn: null,
  handoff: null,
  handoffEn: null,
  defaultLocale: "es",
  model: null,
});

const runner = (emailCodes = false) =>
  new AgentRunner({ db: undefined as never, bookings: undefined as never, llm: undefined as never, model: "x", emailCodes: emailCodes ? ({} as never) : undefined });
const prompt = (model: AgentSettings["bookingModel"], channel: "web" | "whatsapp" = "web", emailCodes = false) =>
  runner(emailCodes)
    .systemPrompt({ channel } as never, settings(model))
    .map((b) => b.text)
    .join("\n");

describe("prompt por modelo de reserva", () => {
  it("profesionales y mesas: el prompt no cambia (snapshot) y no habla de estadías", async () => {
    await expect(prompt("staff", "web", true)).toMatchFileSnapshot("./__snapshots__/prompt-staff-web.txt");
    await expect(prompt("staff", "whatsapp")).toMatchFileSnapshot("./__snapshots__/prompt-staff-wa.txt");
    expect(prompt("table")).toBe(prompt("staff"));
    for (const m of ["staff", "table"] as const) {
      const p = prompt(m);
      expect(p).toContain("hold_slot");
      expect(p).not.toMatch(/check_stay_availability|hold_stay|reschedule_stay|huésped/);
    }
  });

  it("alojamiento: habla de estadías y no de horas", () => {
    const p = prompt("stay");
    expect(p).toContain("check_stay_availability");
    expect(p).toContain("hold_stay");
    expect(p).toContain("reschedule_stay");
    expect(p).not.toMatch(/hold_slot|check_availability|reschedule_booking/);
    // lo compartido sigue ahí
    expect(p).toContain("Nunca muestres identificadores internos");
    expect(p).toContain("Información del negocio (Rubro de prueba)");
    expect(prompt("stay", "web", true)).toContain("verify_email_code");
    expect(prompt("stay", "web")).toContain("customer_contact_required");
    expect(prompt("stay", "whatsapp")).not.toContain("customer_contact_required");
  });
});

describe("herramientas por modelo", () => {
  const names = (tools: readonly { name: string }[]) => tools.map((t) => t.name);

  it("profesionales y mesas conservan exactamente la lista de siempre", () => {
    const old = ["list_services", "check_availability", "hold_slot", "confirm_booking", "list_my_bookings", "reschedule_booking", "cancel_booking"];
    expect(names(toolsForModel("staff"))).toEqual(old);
    expect(names(toolsForModel("table"))).toEqual(old);
    expect(toolsForModel("staff")).toBe(bookingTools);
  });

  it("alojamiento tiene las suyas", () => {
    expect(names(toolsForModel("stay"))).toEqual([
      "list_services",
      "check_stay_availability",
      "hold_stay",
      "confirm_booking",
      "list_my_bookings",
      "reschedule_stay",
      "cancel_booking",
    ]);
  });

  it("un modelo desconocido es un error, no un valor por defecto", () => {
    expect(() => toolsForModel("otro" as never)).toThrow(/desconocido/);
  });

  it("ningún esquema acepta campos de más ni precio, total o noches del modelo", () => {
    for (const t of [...bookingTools, ...stayTools]) {
      expect((t.input_schema as any).additionalProperties).toBe(false);
    }
    for (const t of stayTools) {
      const props = Object.keys((t.input_schema as any).properties);
      expect(props.filter((p) => /price|total|nights|precio/.test(p))).toEqual([]);
    }
  });
});
