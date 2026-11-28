// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Plataforma: módulos por negocio y por rubro (Pedidos).

const SLOW = { timeout: 8000 };
const ME_PLATFORM = {
  user: { id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", locale: null },
  platformAdmin: true,
  business: null,
};
const PLAN = "00000000-0000-4000-8000-0000000000a2";
const REST_T = "00000000-0000-4000-8000-0000000000d1";
const BIZ = "00000000-0000-4000-8000-0000000000b1";
const LABEL = { es: { one: "Mesa", other: "Mesas" }, en: { one: "Table", other: "Tables" } };
const DEFAULTS = {
  hours: { weekdays: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" },
  policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true },
  chat: { palette: "pacifico" },
  tables: [{ name: "Mesa", capacityMin: 1, capacityMax: 4, count: 2 }],
  services: [{ name: "Almuerzo", nameEn: "Lunch", description: "", descriptionEn: "", durationMin: 60, price: null }],
};
const TYPE = {
  id: REST_T,
  key: "restaurante",
  nameEs: "Restaurante",
  nameEn: "Restaurant",
  bookingModel: "table",
  staffLabel: LABEL,
  hiddenPages: [],
  modules: ["booking", "orders"],
  agentInstructionsEs: null,
  agentInstructionsEn: null,
  defaults: DEFAULTS,
  isActive: true,
  sortOrder: 10,
  businesses: 1,
};
const business = (modules: string[]) => ({
  id: BIZ,
  name: "Trattoria",
  businessType: { id: REST_T, key: "restaurante", name: "Restaurante", nameEn: "Restaurant" },
  country: "CL",
  currency: "CLP",
  status: "active",
  statusChangedAt: null,
  plan: { id: PLAN, name: "Profesional" },
  agentModel: null,
  modules,
  slug: "trattoria",
  chatEnabled: true,
  owner: { name: "Marco", email: "marco@trattoria.test" },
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

describe("plataforma: módulos", () => {
  it("el detalle del negocio muestra Reservas fijo y deja activar y desactivar Pedidos", async () => {
    api({
      [`PATCH /api/platform/businesses/${BIZ}`]: (body) => {
        modules = body.modules;
        return business(modules);
      },
    });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: /Trattoria/ }, SLOW));
    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("group", { name: "Módulos" });
    const booking = within(group).getByLabelText("Reservas") as HTMLInputElement;
    expect(booking.checked).toBe(true);
    expect(booking.disabled).toBe(true);
    const orders = within(group).getByLabelText("Pedidos") as HTMLInputElement;
    expect(orders.checked).toBe(false);

    fireEvent.click(orders);
    await waitFor(() => expect(sent("PATCH", `/api/platform/businesses/${BIZ}`)[0]?.body).toEqual({ modules: ["booking", "orders"] }));
    await waitFor(() => expect((within(dialog).getByLabelText("Pedidos") as HTMLInputElement).checked).toBe(true));

    fireEvent.click(within(dialog).getByLabelText("Pedidos"));
    await waitFor(() => expect(sent("PATCH", `/api/platform/businesses/${BIZ}`)[1]?.body).toEqual({ modules: ["booking"] }));
  }, 30_000);

  it("el formulario de rubros trae los módulos del rubro y los guarda", async () => {
    api({ [`PUT /api/platform/business-types/${REST_T}`]: (body) => json({ ...TYPE, ...body }) });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Editar" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    const group = within(dialog).getByRole("group", { name: "Módulos" });
    expect((within(group).getByLabelText("Reservas") as HTMLInputElement).disabled).toBe(true);
    const orders = within(group).getByLabelText("Pedidos") as HTMLInputElement;
    expect(orders.checked).toBe(true);
    fireEvent.click(orders);
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    expect(sent("PUT", `/api/platform/business-types/${REST_T}`)[0]!.body.modules).toEqual(["booking"]);
  }, 30_000);

  it("en inglés", async () => {
    api({}, { ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale: "en" } });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: /Trattoria/ }, SLOW));
    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("group", { name: "Modules" });
    expect(within(group).getByLabelText("Bookings")).toBeTruthy();
    expect(within(group).getByLabelText("Orders")).toBeTruthy();
  }, 30_000);
});
