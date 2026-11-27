// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calls, json, ME_ADMIN, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Una empresa con dos sitios: selector de sitio, alta de sitios, equipo en varios sitios y agenda de toda la empresa.

const BRICKELL = "00000000-0000-4000-8000-000000000002";
const CORAL = "00000000-0000-4000-8000-000000000003";
const VALERIA = "00000000-0000-4000-8000-000000000101";
const CAMILA = "00000000-0000-4000-8000-000000000102";
const DATE = "2026-10-14";

const SITES = {
  items: [
    { id: BRICKELL, name: "Brickell", address: "1250 Brickell Ave", webChatSlug: "salon-aurora", chatEnabled: true },
    { id: CORAL, name: "Coral Gables", address: null, webChatSlug: null, chatEnabled: false },
  ],
  maxLocations: 3,
};
const BUSINESS = {
  name: "Salón Aurora",
  locationName: "Brickell",
  publicName: null,
  address: null,
  timezone: "America/New_York",
  country: "US",
  currency: "USD",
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
  chatSettings: { palette: "rosa", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
};
const STAFF = [
  { id: VALERIA, name: "Valeria", active: true, serviceIds: ["svc-corte"], locationIds: [BRICKELL, CORAL], schedule: null },
  { id: CAMILA, name: "Camila", active: true, serviceIds: ["svc-corte"], locationIds: [BRICKELL], schedule: null },
];
const service = (id: string, name: string, staffIds: string[]) => ({
  id,
  name,
  description: null,
  nameEn: null,
  descriptionEn: null,
  durationMin: 60,
  bufferAfterMin: 0,
  durationRules: [],
  price: 5500,
  active: true,
  staffIds,
});

function booking(over: Record<string, unknown>) {
  return {
    id: "b1",
    date: DATE,
    time: "10:00",
    endTime: "11:00",
    startMin: 600,
    endMin: 660,
    status: "confirmed",
    source: "web",
    service: { id: "svc-corte", name: "Corte de mujer" },
    location: { id: BRICKELL, name: "Brickell" },
    staff: { id: VALERIA, name: "Valeria" },
    customer: { id: "c1", name: "Rosa Díaz", phone: null, email: null },
    conversationId: null,
    notes: null,
    createdAt: "2026-10-12T16:00:00.000Z",
    ...over,
  };
}

const AGENDA = {
  date: DATE,
  timezone: "America/New_York",
  locations: [
    { id: BRICKELL, name: "Brickell" },
    { id: CORAL, name: "Coral Gables" },
  ],
  locationId: null,
  open: [{ start: 540, end: 1140 }],
  staff: [
    { id: VALERIA, name: "Valeria", locationIds: [BRICKELL, CORAL], windows: [{ start: 540, end: 1140 }] },
    { id: CAMILA, name: "Camila", locationIds: [BRICKELL], windows: [{ start: 540, end: 900 }] },
  ],
  bookings: [
    booking({}),
    booking({ id: "b2", time: "13:00", endTime: "14:00", startMin: 780, endMin: 840, location: { id: CORAL, name: "Coral Gables" }, customer: { id: "c2", name: "Marta Gómez", phone: null, email: null } }),
  ],
};

/** La API responde según el sitio del encabezado, como la real. */
const siteOf = () => calls.at(-1)?.site ?? BRICKELL;

function api(extra: Record<string, Handler> = {}) {
  mockApi({
    "GET /api/me": () => ME_ADMIN,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/locations": () => SITES,
    "GET /api/merchant/business": () => ({ ...BUSINESS, locationName: siteOf() === CORAL ? "Coral Gables" : "Brickell" }),
    "GET /api/merchant/services": () =>
      siteOf() === CORAL ? [service("svc-coral", "Corte en Coral", [VALERIA])] : [service("svc-corte", "Corte de mujer", [VALERIA, CAMILA])],
    "GET /api/merchant/staff": () => STAFF,
    "GET /api/merchant/hours": () => ({ schedule: [] }),
    "GET /api/merchant/agenda": () => AGENDA,
    "GET /api/merchant/availability": () => ({ times: [{ time: "15:00", staffIds: [VALERIA] }] }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("varios sitios", () => {
  it("la configuración es la del sitio elegido, y se recuerda", async () => {
    api();
    renderAt("/negocio");
    expect(await screen.findByRole("button", { name: "Sitio: Brickell" })).toBeTruthy();
    expect(((await screen.findByLabelText("Nombre del sitio")) as HTMLInputElement).value).toBe("Brickell");

    fireEvent.click(await screen.findByRole("button", { name: "Configurar" }));
    expect(await screen.findByRole("button", { name: "Sitio: Coral Gables" })).toBeTruthy();
    await waitFor(() => expect(((screen.getByLabelText("Nombre del sitio")) as HTMLInputElement).value).toBe("Coral Gables"));
    expect(sent("GET", "/api/merchant/business").at(-1)!.site).toBe(CORAL);
    expect(localStorage.getItem("hablahora.site.t1")).toBe(CORAL);
  });

  it("en Chat web, cada sitio puede tener el nombre que ven sus clientes", async () => {
    api({
      "GET /api/merchant/web-chat": () => ({ slug: "salon-aurora", enabled: true, publicUrl: "http://localhost:5173/salon-aurora", embedScriptUrl: "http://localhost:5173/embed.js", logoUrl: null }),
      "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, publicName: null, ...b }),
    });
    renderAt("/chat-web");
    const field = (await screen.findByLabelText("Nombre")) as HTMLInputElement;
    expect(field.placeholder).toBe("Salón Aurora");
    fireEvent.change(field, { target: { value: "POS para Clínicas Dentales" } });
    fireEvent.click(within(field.closest("form")!).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({ publicName: "POS para Clínicas Dentales" });
  });

  it("crea un sitio nuevo", async () => {
    api({ "POST /api/merchant/locations": (b) => json({ id: "00000000-0000-4000-8000-000000000004", address: null, webChatSlug: null, chatEnabled: false, ...b }, 201) });
    renderAt("/negocio");
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo sitio" }));
    fireEvent.change(screen.getByLabelText("Nombre del sitio", { selector: "#site-name" }), { target: { value: "Doral" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar" }));
    expect(await screen.findByText(/Sitio "Doral" creado/)).toBeTruthy();
    expect(sent("POST", "/api/merchant/locations")[0].body).toEqual({ name: "Doral", address: null });
  });

  it("en el equipo se eligen los sitios donde atiende cada persona", async () => {
    api({ "PATCH /api/merchant/staff/00000000-0000-4000-8000-000000000101": (b) => ({ ...STAFF[0], ...b, futureBookings: 0, servicesWithoutStaff: [] }) });
    renderAt("/equipo");
    expect(await screen.findByText("Atiende en: Brickell, Coral Gables")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Editar" })[0]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Coral Gables" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/staff/${VALERIA}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/staff/${VALERIA}`)[0].body).toMatchObject({ locationIds: [BRICKELL], serviceIds: ["svc-corte"] });
  });

  it("la agenda es de toda la empresa, con filtro por sitio", async () => {
    api();
    renderAt(`/agenda?date=${DATE}`);
    const marta = await screen.findByRole("button", { name: /Marta Gómez/ });
    expect(marta.textContent).toContain("Coral Gables");
    expect(screen.getByText("Brickell · Coral Gables")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Sitio"), { target: { value: CORAL } });
    await waitFor(() => expect(sent("GET", "/api/merchant/agenda").at(-1)!.url.searchParams.get("locationId")).toBe(CORAL));
  });

  it("una reserva nueva se hace en el sitio que se elija, con sus servicios", async () => {
    api();
    renderAt(`/agenda?date=${DATE}`);
    fireEvent.click(await screen.findByRole("button", { name: "Nueva reserva" }));
    const dialog = await screen.findByRole("dialog");
    const site = within(dialog).getByLabelText("Sitio") as HTMLSelectElement;
    expect(site.value).toBe(BRICKELL);
    fireEvent.change(site, { target: { value: CORAL } });
    expect(await within(dialog).findByRole("option", { name: /Corte en Coral/ })).toBeTruthy();
    expect(sent("GET", "/api/merchant/services").some((c) => c.site === CORAL)).toBe(true);
    await waitFor(() =>
      expect(sent("GET", "/api/merchant/availability").at(-1)!.url.searchParams.get("locationId")).toBe(CORAL),
    );
  });
});
