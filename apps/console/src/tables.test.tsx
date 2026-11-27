// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Negocio del rubro "restaurante" (modelo de mesas) en la consola.

const DATE = "2026-10-14";
const SITE = "00000000-0000-4000-8000-000000000002";
const MESA1 = "00000000-0000-4000-8000-000000000201";
const MESA2 = "00000000-0000-4000-8000-000000000202";
const BUSINESS = {
  name: "Trattoria",
  locationName: "Centro",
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
  webChatSlug: "trattoria",
  chatEnabled: true,
  chatSettings: { palette: "pacifico", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
  businessType: {
    key: "restaurante",
    name: "Restaurante",
    nameEn: "Restaurant",
    bookingModel: "table",
    staffLabel: { es: { one: "Mesa", other: "Mesas" }, en: { one: "Table", other: "Tables" } },
  },
};
const TABLES = [
  { id: MESA1, name: "Mesa 1", capacityMin: 1, capacityMax: 2, active: true, serviceIds: ["svc-cena"], locationIds: [SITE] },
  { id: MESA2, name: "Mesa 2", capacityMin: 2, capacityMax: 4, active: true, serviceIds: ["svc-cena"], locationIds: [SITE] },
];
const SERVICES = [
  {
    id: "svc-cena",
    name: "Mesa cena",
    description: null,
    nameEn: null,
    descriptionEn: null,
    durationMin: 120,
    bufferAfterMin: 15,
    durationRules: [{ partyMax: 2, minutes: 90 }],
    price: null,
    active: true,
    staffIds: [MESA1, MESA2],
  },
];
const POLICIES = { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true, maxPartySize: 6, pacingMaxCovers: 20 };
const AGENDA = {
  date: DATE,
  timezone: "America/Santiago",
  locations: [{ id: SITE, name: "Centro" }],
  locationId: null,
  open: [{ start: 720, end: 1380 }],
  staff: TABLES.map((t) => ({ id: t.id, name: t.name, locationIds: [SITE], windows: [{ start: 720, end: 1380 }] })),
  bookings: [
    {
      id: "b1",
      date: DATE,
      time: "20:00",
      endTime: "22:15",
      startMin: 1200,
      endMin: 1335,
      status: "confirmed",
      source: "staff",
      service: { id: "svc-cena", name: "Mesa cena" },
      location: { id: SITE, name: "Centro" },
      staff: { id: MESA2, name: "Mesa 2" },
      customer: { id: "c1", name: "Rosa Díaz", phone: "+56911112222", email: null },
      guestName: null,
      conversationId: null,
      notes: null,
      partySize: 4,
      createdAt: "2026-10-12T16:00:00.000Z",
    },
  ],
};

function api(extra: Record<string, Handler> = {}) {
  mockApi({
    "GET /api/me": () => ME_ADMIN,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => BUSINESS,
    "GET /api/merchant/services": () => SERVICES,
    "GET /api/merchant/tables": () => TABLES,
    "GET /api/merchant/staff": () => json({ error: "conflict", reason: "wrong_booking_model", message: "x" }, 409),
    "GET /api/merchant/policies": () => POLICIES,
    "GET /api/merchant/agenda": () => AGENDA,
    "GET /api/merchant/bookings": () => ({ items: AGENDA.bookings }),
    "GET /api/merchant/availability": () => ({ times: [{ time: "20:00", staffIds: [MESA1] }] }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("negocio de mesas", () => {
  it("el menú dice Mesas y no Equipo", async () => {
    api();
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Mesas" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Equipo" })).toBeNull();
  });

  it("lista las mesas con su capacidad y crea una", async () => {
    api({ "POST /api/merchant/tables": (b) => ({ id: "m3", serviceIds: [], locationIds: [SITE], ...b }) });
    renderAt("/mesas");
    const mesa2 = (await screen.findByText("Mesa 2")).closest("li")!;
    expect(within(mesa2).getByText("2–4 personas")).toBeTruthy();
    expect(within(mesa2).getByText("Mesa cena")).toBeTruthy();
    // nunca se pide el equipo en un negocio de mesas
    expect(sent("GET", "/api/merchant/staff")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Nueva mesa" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el nombre.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Terraza 1" } });
    fireEvent.change(within(dialog).getByLabelText("Mínimo de personas"), { target: { value: "5" } });
    fireEvent.change(within(dialog).getByLabelText("Máximo de personas"), { target: { value: "2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("El mínimo no puede superar al máximo.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Mínimo de personas"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Máximo de personas"), { target: { value: "8" } });
    fireEvent.click(within(dialog).getByLabelText("Mesa cena"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Mesa agregada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/tables")[0].body).toEqual({
      name: "Terraza 1",
      capacityMin: 2,
      capacityMax: 8,
      active: true,
      serviceIds: ["svc-cena"],
    });
  });

  it("servicios: elige mesas y guarda los tramos de duración según el grupo", async () => {
    api({ "PATCH /api/merchant/services/svc-cena": (b) => ({ ...SERVICES[0], ...b }) });
    renderAt("/servicios");
    const cena = (await screen.findByText("Mesa cena")).closest("li")!;
    expect(within(cena).getByText(/hasta 2 pers\.: 90 min/)).toBeTruthy();
    fireEvent.click(within(cena).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByLabelText("Mesa 1")).toBeTruthy();
    expect((within(dialog).getByLabelText("Hasta (personas)") as HTMLInputElement).value).toBe("2");

    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar tramo" }));
    const [, second] = within(dialog).getAllByLabelText("Hasta (personas)");
    fireEvent.change(second, { target: { value: "2" } });
    fireEvent.change(within(dialog).getAllByLabelText("Duración (minutos)")[2], { target: { value: "100" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Los tramos van de menos a más personas, sin repetir.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/services/svc-cena")).toHaveLength(0);

    fireEvent.change(second, { target: { value: "6" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/services/svc-cena")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/services/svc-cena")[0].body.durationRules).toEqual([
      { partyMax: 2, minutes: 90 },
      { partyMax: 6, minutes: 100 },
    ]);
  });

  it("políticas: máximo de personas y ritmo (vacío = sin límite)", async () => {
    api({ "PUT /api/merchant/policies": (b) => b });
    renderAt("/politicas");
    const party = (await screen.findByLabelText("Máximo de personas por reserva")) as HTMLInputElement;
    expect(party.value).toBe("6");
    expect((screen.getByLabelText("Comensales por intervalo (ritmo)") as HTMLInputElement).value).toBe("20");
    fireEvent.change(party, { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Entre 1 y 50 personas, o vacío.")).toBeTruthy();
    expect(sent("PUT", "/api/merchant/policies")).toHaveLength(0);

    fireEvent.change(party, { target: { value: "8" } });
    fireEvent.change(screen.getByLabelText("Comensales por intervalo (ritmo)"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PUT", "/api/merchant/policies")).toHaveLength(1));
    expect(sent("PUT", "/api/merchant/policies")[0].body).toEqual({ ...POLICIES, maxPartySize: 8, pacingMaxCovers: null });
  });

  it("agenda: columnas por mesa, el grupo en la reserva y Personas al reservar", async () => {
    api({ "POST /api/merchant/bookings": () => json({ ...AGENDA.bookings[0], id: "b9" }, 201) });
    renderAt(`/agenda?date=${DATE}`);
    const block = await screen.findByRole("button", { name: /Rosa Díaz/ });
    expect(block.textContent).toContain("4 pers.");
    expect(screen.getAllByText("Mesa 1").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Nueva reserva" }));
    const dialog = await screen.findByRole("dialog");
    const people = (await within(dialog).findByLabelText("Personas")) as HTMLInputElement;
    expect(people.value).toBe("2");
    await within(dialog).findByRole("button", { name: "20:00" });
    expect(sent("GET", "/api/merchant/availability").at(-1)!.url.searchParams.get("partySize")).toBe("2");

    fireEvent.change(people, { target: { value: "5" } });
    await waitFor(() => expect(sent("GET", "/api/merchant/availability").at(-1)!.url.searchParams.get("partySize")).toBe("5"));
    fireEvent.click(await within(dialog).findByRole("button", { name: "20:00" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cliente nuevo" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Lucía" } });
    fireEvent.change(within(dialog).getByLabelText("Teléfono"), { target: { value: "+56 9 1111 2222" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/bookings")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/bookings")[0].body).toMatchObject({ serviceId: "svc-cena", partySize: 5, time: "20:00" });
  });

  it("al mover una reserva se propone su grupo", async () => {
    api({ "POST /api/merchant/bookings/b1/reschedule": () => AGENDA.bookings[0] });
    renderAt(`/reservas?from=${DATE}&to=${DATE}`);
    fireEvent.click(await screen.findByRole("button", { name: /Rosa Díaz/ }));
    const detail = await screen.findByRole("dialog");
    fireEvent.click(within(detail).getByRole("button", { name: /Mover/ }));
    const people = (await within(detail).findByLabelText("Personas")) as HTMLInputElement;
    expect(people.value).toBe("4");
    fireEvent.click(await within(detail).findByRole("button", { name: "20:00" }));
    fireEvent.click(within(detail).getByRole("button", { name: /^Mover$/ }));
    await waitFor(() => expect(sent("POST", "/api/merchant/bookings/b1/reschedule")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")[0].body).toMatchObject({ partySize: 4, time: "20:00" });
  });
});

describe("aviso al desactivar una mesa", () => {
  async function deactivate(result: { futureBookings: number; servicesWithoutTables: string[] }) {
    api({ [`PATCH /api/merchant/tables/${MESA1}`]: (b) => ({ ...TABLES[0], ...b, ...result }) });
    renderAt("/mesas");
    fireEvent.click(within((await screen.findByText("Mesa 1")).closest("li")!).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: "Activa (recibe reservas)" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/tables/${MESA1}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/tables/${MESA1}`)[0].body).toMatchObject({ active: false });
  }

  it("no avisa cuando no queda nada afectado", async () => {
    await deactivate({ futureBookings: 0, servicesWithoutTables: [] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/siguen en pie|sigue en pie|quedaron sin mesas/)).toBeNull();
  });

  // el aviso va al final: los avisos (toasts) persisten entre pruebas
  it("avisa de las reservas que siguen y de los servicios que quedaron sin mesas", async () => {
    await deactivate({ futureBookings: 2, servicesWithoutTables: ["Mesa cena"] });
    expect(await screen.findByText("Tiene 2 reservas pendientes o en curso: siguen en pie.")).toBeTruthy();
    expect(await screen.findByText("Estos servicios quedaron sin mesas: Mesa cena.")).toBeTruthy();
  });
});

describe("negocio de profesionales", () => {
  it("el menú sigue diciendo Equipo y no pide mesas", async () => {
    api({ "GET /api/merchant/business": () => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, bookingModel: "staff" } }), "GET /api/merchant/staff": () => [] });
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Equipo" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Mesas" })).toBeNull();
    expect(sent("GET", "/api/merchant/tables")).toHaveLength(0);
  });
});
