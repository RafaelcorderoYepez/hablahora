// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toggleModule } from "./routes/platform/modules.js";
import { json, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Plataforma: el módulo "Inventario de vehículos" por negocio y por rubro (convive con Pedidos).

const SLOW = { timeout: 8000 };
const ME_PLATFORM = {
  user: { id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", locale: null },
  platformAdmin: true,
  business: null,
};
const PLAN = "00000000-0000-4000-8000-0000000000a2";
const AUTO_T = "00000000-0000-4000-8000-0000000000d2";
const BIZ = "00000000-0000-4000-8000-0000000000b2";
const LABEL = { es: { one: "Asesor", other: "Asesores" }, en: { one: "Advisor", other: "Advisors" } };
const TYPE = {
  id: AUTO_T,
  key: "automotora",
  nameEs: "Automotora",
  nameEn: "Car dealership",
  bookingModel: "staff",
  staffLabel: LABEL,
  hiddenPages: [],
  modules: ["booking", "vehicles"],
  agentInstructionsEs: null,
  agentInstructionsEn: null,
  defaults: {
    hours: { weekdays: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" },
    policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true },
    chat: { palette: "pacifico" },
    staff: [{ name: "Asesor", count: 1 }],
    services: [{ name: "Visita con un asesor", nameEn: "Visit with an advisor", description: "", descriptionEn: "", durationMin: 30, price: null }],
  },
  isActive: true,
  sortOrder: 10,
  businesses: 1,
};
const business = (modules: string[]) => ({
  id: BIZ,
  name: "Autos del Sur",
  businessType: { id: AUTO_T, key: "automotora", name: "Automotora", nameEn: "Car dealership" },
  country: "CL",
  currency: "CLP",
  status: "active",
  statusChangedAt: null,
  plan: { id: PLAN, name: "Profesional" },
  agentModel: null,
  modules,
  slug: "autos-del-sur",
  chatEnabled: true,
  owner: { name: "Marco", email: "marco@autos.test" },
  createdAt: "2026-10-01T12:00:00.000Z",
  usage: { conversationsThisMonth: 1, maxConversationsPerMonth: 1500, activeStaff: 1, maxActiveStaff: 10, locations: 1, maxLocations: 1 },
});

let modules = ["booking"];
function api(extra: Record<string, Handler> = {}, me: object = ME_PLATFORM) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/platform/businesses": () => [business(modules)],
    "GET /api/platform/plans": () => [{ id: PLAN, name: "Profesional", maxConversationsPerMonth: 1500, maxActiveStaff: 10, maxLocations: 1, maxKnowledgeSources: null, isDefault: true, businesses: 1 }],
    "GET /api/platform/business-types": () => [TYPE],
    "GET /api/platform/settings": () => ({ defaultModel: null, serverModel: "claude-sonnet-5-5", models: ["claude-sonnet-5-5"] }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(() => {
  setupBrowser();
  modules = ["booking"];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("toggleModule", () => {
  it("conserva los otros módulos, siempre incluye reservas y sigue un orden fijo", () => {
    expect(toggleModule(["booking"], "vehicles", true)).toEqual(["booking", "vehicles"]);
    expect(toggleModule(["booking", "vehicles"], "orders", true)).toEqual(["booking", "orders", "vehicles"]);
    expect(toggleModule(["booking", "orders", "vehicles"], "orders", false)).toEqual(["booking", "vehicles"]);
    expect(toggleModule(["booking", "orders"], "orders", false)).toEqual(["booking"]);
    expect(toggleModule(["orders"], "vehicles", true)).toEqual(["booking", "orders", "vehicles"]);
  });
});

describe("plataforma: módulo Inventario de vehículos", () => {
  it("el negocio muestra la casilla, la activa sin perder Pedidos y la desactiva", async () => {
    modules = ["booking", "orders"];
    api({
      [`PATCH /api/platform/businesses/${BIZ}`]: (body) => {
        modules = body.modules;
        return business(modules);
      },
    });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: /Autos del Sur/ }, SLOW));
    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("group", { name: "Módulos" });
    const vehicles = within(group).getByLabelText("Inventario de vehículos") as HTMLInputElement;
    expect(vehicles.checked).toBe(false);
    fireEvent.click(vehicles);
    await waitFor(() => expect(sent("PATCH", `/api/platform/businesses/${BIZ}`)[0]?.body).toEqual({ modules: ["booking", "orders", "vehicles"] }));
    await waitFor(() => expect((within(dialog).getByLabelText("Inventario de vehículos") as HTMLInputElement).checked).toBe(true));
    fireEvent.click(within(dialog).getByLabelText("Inventario de vehículos"));
    await waitFor(() => expect(sent("PATCH", `/api/platform/businesses/${BIZ}`)[1]?.body).toEqual({ modules: ["booking", "orders"] }));
  }, 30_000);

  it("el rubro Automotora trae el módulo y se guarda con él", async () => {
    api({ [`PUT /api/platform/business-types/${AUTO_T}`]: (body) => json({ ...TYPE, ...body }) });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Editar" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    const group = within(dialog).getByRole("group", { name: "Módulos" });
    expect((within(group).getByLabelText("Inventario de vehículos") as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByLabelText("Pedidos") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    expect(sent("PUT", `/api/platform/business-types/${AUTO_T}`)[0]!.body.modules).toEqual(["booking", "vehicles"]);
  }, 30_000);

  it("el rubro con profesionales edita la capacidad por profesional; en inglés y sin ese dato manda 1 como ausente", async () => {
    const { staff: _junk, ...cleanDefaults } = TYPE.defaults;
    const withCap = { ...TYPE, defaults: { ...cleanDefaults, staffCapacityMax: 4 } };
    api({
      "GET /api/platform/business-types": () => [withCap],
      [`PUT /api/platform/business-types/${AUTO_T}`]: (body) => json({ ...withCap, ...body }),
    });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Editar" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    const field = within(dialog).getByLabelText("Capacidad por profesional") as HTMLInputElement;
    expect(field.value).toBe("4");
    // con otro modelo el campo no existe
    fireEvent.change(within(dialog).getByLabelText("Modelo de reserva"), { target: { value: "table" } });
    expect(within(dialog).queryByLabelText("Capacidad por profesional")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Modelo de reserva"), { target: { value: "staff" } });
    fireEvent.change(within(dialog).getByLabelText("Capacidad por profesional"), { target: { value: "6" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    expect(sent("PUT", `/api/platform/business-types/${AUTO_T}`)[0]!.body.defaults.staffCapacityMax).toBe(6);
  }, 30_000);

  it("la capacidad por profesional en inglés", async () => {
    api({}, { ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale: "en" } });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    expect((within(dialog).getByLabelText("Capacity per professional") as HTMLInputElement).value).toBe("1");
  }, 30_000);

  it("en inglés se llama Vehicle inventory", async () => {
    api({}, { ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale: "en" } });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: /Autos del Sur/ }, SLOW));
    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("group", { name: "Modules" });
    expect(within(group).getByLabelText("Vehicle inventory")).toBeTruthy();
  }, 30_000);
});
