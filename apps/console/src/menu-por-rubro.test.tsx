// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Menú lateral por rubro: el rubro oculta páginas opcionales (dato de la plataforma).

const SLOW = { timeout: 8000 };
const OPTIONAL = ["Métricas", "Políticas", "Conocimiento"];
const BUSINESS = {
  name: "Salón Aurora",
  locationName: "Brickell",
  address: null,
  timezone: "America/Santiago",
  country: "CL",
  currency: "CLP",
  defaultLocale: "es",
  agentTone: "warm",
  agentInstructions: null,
  agentInstructionsEn: null,
  companyInstructions: null,
  companyInstructionsEn: null,
  phone: null,
  directions: null,
  parking: null,
  publicHours: null,
  website: null,
  social: null,
  agentHandoff: null,
  agentHandoffEn: null,
  webChatSlug: "salon-aurora",
  chatEnabled: true,
  chatSettings: { palette: "pacifico", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
  businessType: {
    key: "salon",
    name: "Salón de belleza",
    nameEn: "Hair salon",
    bookingModel: "staff",
    staffLabel: { es: { one: "Estilista", other: "Estilistas" }, en: { one: "Stylist", other: "Stylists" } },
    hiddenPages: [] as string[],
  },
};
const withHidden = (hiddenPages: string[]) => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, hiddenPages } });

function api(hidden: string[], extra: Record<string, Handler> = {}) {
  mockApi({
    "GET /api/me": () => ME_ADMIN,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => withHidden(hidden),
    "GET /api/merchant/staff": () => [],
    "GET /api/merchant/services": () => [],
    "GET /api/merchant/conversations/handoff-count": () => ({ count: 0 }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const menu = () => within(screen.getAllByRole("navigation")[0]);
const has = (name: string) => menu().queryByRole("link", { name }) !== null;

describe("menú por rubro", () => {
  it("un rubro sin páginas ocultas muestra el menú completo", async () => {
    api([]);
    renderAt("/");
    await screen.findByText("Tu chat está listo para atender", {}, SLOW);
    for (const name of OPTIONAL) expect(has(name), name).toBe(true);
    expect(has("Agente")).toBe(true);
  });

  it("muestra el rubro del negocio bajo su nombre, solo como texto", async () => {
    api([]);
    renderAt("/");
    const label = await screen.findByTestId("business-type", {}, SLOW);
    expect(label.textContent).toBe("Rubro: Salón de belleza");
    expect(label.querySelector("a,button,input,select")).toBeNull();
  });

  it("oculta solo las páginas del rubro; lo esencial siempre está", async () => {
    api(["metrics", "knowledge"]);
    renderAt("/");
    await screen.findByText("Tu chat está listo para atender", {}, SLOW);
    await waitFor(() => expect(has("Métricas")).toBe(false));
    expect(has("Conocimiento")).toBe(false);
    for (const name of ["Horario", "Políticas", "Chat web", "Agenda", "Reservas", "Conversaciones", "Negocio", "Equipo", "Agente", "Usuarios"]) {
      expect(has(name), name).toBe(true);
    }
  });

  it("por la dirección, una página oculta lleva al inicio; una visible se abre", async () => {
    api(["metrics"]);
    renderAt("/metricas");
    expect(await screen.findByText("Tu chat está listo para atender", {}, SLOW)).toBeTruthy();
    expect(sent("GET", "/api/merchant/metrics")).toHaveLength(0);
    cleanup();

    api(["metrics"], { "GET /api/merchant/policies": () => ({ slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true, maxPartySize: null, pacingMaxCovers: null, checkInTime: "15:00", checkOutTime: "11:00" }) });
    renderAt("/politicas");
    expect(await screen.findByRole("heading", { name: "Políticas" }, SLOW)).toBeTruthy();
  });

  it.each([
    ["policies", "/politicas"],
    ["knowledge", "/conocimiento"],
  ])("la guardia de %s lleva %s al inicio", async (page, path) => {
    api([page]);
    renderAt(path);
    expect(await screen.findByText("Tu chat está listo para atender", {}, SLOW)).toBeTruthy();
  });

  it("Agente: con Conocimiento oculto la nota no enlaza a la página", async () => {
    api(["knowledge"]);
    renderAt("/agente");
    expect(await screen.findByText(/reglas que debe seguir el agente/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Conocimiento" })).toBeNull();
    cleanup();

    api([]);
    renderAt("/agente");
    expect((await screen.findByRole("link", { name: "Conocimiento" }, SLOW)).getAttribute("href")).toBe("/conocimiento");
  });

  it("Horario y Chat web no se ocultan: aunque el rubro traiga valores viejos, siguen en el menú y su paso de Inicio enlaza", async () => {
    const checks = {
      ready: false,
      checks: [
        { key: "hours", ok: false, required: true },
        { key: "web_chat_slug", ok: false, required: true },
      ],
    };
    api(["hours", "webChat"], { "GET /api/merchant/readiness": () => checks });
    renderAt("/");
    await screen.findByText("Falta configurar tu negocio", {}, SLOW);
    expect(has("Horario")).toBe(true);
    expect(has("Chat web")).toBe(true);
    const hrefs = screen.getAllByRole("link", { name: "Configurar" }).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/horario", "/chat-web"]);
  });

  it("en inglés usa los nombres en inglés", async () => {
    api(["metrics"], { "GET /api/me": () => ({ ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } }) });
    renderAt("/");
    await screen.findByText("Your chat is ready to take bookings", {}, SLOW);
    await waitFor(() => expect(menu().queryByRole("link", { name: "Insights" })).toBeNull());
    expect(menu().getByRole("link", { name: "Web chat" })).toBeTruthy();
  });
});

// ---------- formulario de la plataforma ----------

const ME_PLATFORM = {
  user: { id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", locale: null },
  platformAdmin: true,
  business: null,
};
const TYPE_ID = "00000000-0000-4000-8000-0000000000f1";
const RESTO = {
  id: TYPE_ID,
  key: "restaurante",
  nameEs: "Restaurante",
  nameEn: "Restaurant",
  bookingModel: "table",
  staffLabel: { es: { one: "Mesa", other: "Mesas" }, en: { one: "Table", other: "Tables" } },
  hiddenPages: ["metrics"],
  agentInstructionsEs: null,
  agentInstructionsEn: null,
  defaults: {
    hours: { weekdays: [1, 2, 3, 4, 5], start: "12:00", end: "23:00" },
    policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true },
    chat: { palette: "pacifico" },
    services: [{ name: "Cena", nameEn: "Dinner", description: "", descriptionEn: "", durationMin: 90, price: null }],
    tables: [{ name: "Mesa", capacityMin: 1, capacityMax: 4, count: 5 }],
  },
  isActive: true,
  sortOrder: 0,
  businesses: 2,
};

describe("rubros: páginas que se ocultan", () => {
  const platform = (locale: string | null = null) =>
    mockApi({
      "GET /api/me": () => ({ ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale } }),
      "GET /api/platform/business-types": () => [RESTO],
      "GET /api/auth/organization/list": () => [],
      [`PUT /api/platform/business-types/${TYPE_ID}`]: (body) => json({ ...RESTO, ...body }),
    });

  it("la lista cuenta las páginas ocultas", async () => {
    platform();
    renderAt("/plataforma/rubros");
    expect(await screen.findByText(/1 página oculta/, {}, SLOW)).toBeTruthy();
  });

  it("el formulario marca las ocultas y guarda los cambios", async () => {
    platform();
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Editar" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    const group = within(within(dialog).getByRole("group", { name: "Páginas que se ocultan en el menú" }));
    expect((group.getByLabelText("Métricas") as HTMLInputElement).checked).toBe(true);
    expect((group.getByLabelText("Conocimiento") as HTMLInputElement).checked).toBe(false);
    expect(group.getAllByRole("checkbox")).toHaveLength(3);
    expect(group.queryByLabelText("Horario")).toBeNull();
    expect(group.queryByLabelText("Chat web")).toBeNull();
    fireEvent.click(group.getByLabelText("Conocimiento"));
    fireEvent.click(group.getByLabelText("Métricas"));
    fireEvent.click(group.getByLabelText("Políticas"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    expect(sent("PUT", `/api/platform/business-types/${TYPE_ID}`)[0].body.hiddenPages).toEqual(["knowledge", "policies"]);
  }, 30_000);

  it("en inglés", async () => {
    platform("en");
    renderAt("/plataforma/rubros");
    expect(await screen.findByText(/1 page hidden/, {}, SLOW)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    const group = within(within(dialog).getByRole("group", { name: "Pages hidden from the menu" }));
    expect(group.getByLabelText("Insights")).toBeTruthy();
    expect(group.getByLabelText("Policies")).toBeTruthy();
    expect(group.getAllByRole("checkbox")).toHaveLength(3);
  }, 30_000);
});
