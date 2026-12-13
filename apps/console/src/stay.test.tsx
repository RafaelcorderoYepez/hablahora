// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { todayIn } from "./agenda.js";
import { json, ME_ADMIN, ME_STAFF, mockApi, ONE_SITE, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Un hotel (modelo de alojamiento) en la consola: habitaciones, tipos, políticas, calendario y estadías.

const SITE = "00000000-0000-4000-8000-000000000002";
const COAL = "00000000-0000-4000-8000-000000000003";
const R1 = "00000000-0000-4000-8000-000000000301";
const R2 = "00000000-0000-4000-8000-000000000302";
const TYPE = "svc-doble";
const TZ = "America/Santiago";
const BUSINESS = {
  name: "Hotel Ñandú",
  locationName: "Centro",
  address: null,
  timezone: TZ,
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
  webChatSlug: "hotel-nandu",
  chatEnabled: true,
  chatSettings: { palette: "pacifico", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
  businessType: {
    key: "hotel",
    name: "Hotel (alojamiento)",
    nameEn: "Hotel (lodging)",
    bookingModel: "stay",
    staffLabel: { es: { one: "Habitación", other: "Habitaciones" }, en: { one: "Room", other: "Rooms" } },
  },
};
const ROOMS = [
  { id: R1, name: "Hab 101", capacity: 2, active: true, serviceIds: [TYPE], locationIds: [SITE] },
  { id: R2, name: "Hab 102", capacity: 4, active: true, serviceIds: [TYPE], locationIds: [SITE] },
];
const TYPES = [
  {
    id: TYPE,
    name: "Doble",
    description: null,
    nameEn: "Double",
    descriptionEn: null,
    durationMin: 1440,
    bufferAfterMin: 0,
    durationRules: [],
    price: 50000,
    active: true,
    staffIds: [R1, R2],
    minNights: 2,
    maxNights: 7,
  },
];
const POLICIES = {
  slotIntervalMin: 15,
  minLeadTimeMin: 120,
  maxAdvanceDays: 365,
  cancelCutoffMin: 2880,
  autoConfirm: true,
  maxPartySize: 4,
  pacingMaxCovers: null,
  checkInTime: "15:00",
  checkOutTime: "11:00",
};

/** Una estadía completa (lo que listan las reservas). Fechas de 2030: ni pasadas ni en curso. */
function stay(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    date: "2030-03-02",
    time: "15:00",
    endTime: "11:00",
    status: "confirmed",
    source: "staff",
    service: { id: TYPE, name: "Doble" },
    location: { id: SITE, name: "Centro" },
    staff: { id: R1, name: "Hab 101" },
    customer: { id: "c1", name: "Rosa Díaz", phone: "+56911112222", email: null },
    guestName: null,
    conversationId: null,
    notes: null,
    partySize: 2,
    endDate: "2030-03-05",
    nights: 3,
    unitPrice: 50000,
    totalPrice: 150000,
    createdAt: "2030-01-12T16:00:00.000Z",
    ...over,
  };
}

const cal = (over: Record<string, unknown>) => ({
  id: "x",
  roomId: R1,
  serviceId: TYPE,
  serviceName: "Doble",
  checkIn: "2030-03-02",
  checkOut: "2030-03-05",
  nights: 3,
  guests: 2,
  status: "confirmed",
  source: "staff",
  customerName: "Rosa Díaz",
  guestName: null,
  totalPrice: 150000,
  currency: "CLP",
  locationId: SITE,
  locationName: "Centro",
  conversationId: null,
  ...over,
});

const CALENDAR = {
  timezone: TZ,
  from: "2030-03-01",
  to: "2030-03-14",
  locations: [{ id: SITE, name: "Centro" }],
  rooms: [
    { id: R1, name: "Hab 101", capacityMax: 2, active: true, locationIds: [SITE], serviceIds: [TYPE] },
    { id: R2, name: "Hab 102", capacityMax: 4, active: true, locationIds: [SITE], serviceIds: [TYPE] },
    { id: "r3", name: "Hab 103", capacityMax: 2, active: true, locationIds: [SITE], serviceIds: [TYPE] },
  ],
  bookings: [
    cal({ id: "s1" }),
    // sale el 5 y entra otra el mismo día
    cal({ id: "s2", checkIn: "2030-03-05", checkOut: "2030-03-07", nights: 2, customerName: "Marta Gómez", status: "pending", guests: 1 }),
    // empezó antes de la ventana
    cal({ id: "s3", roomId: R2, checkIn: "2030-02-27", checkOut: "2030-03-03", nights: 4, customerName: "Luis Peña", guests: 3 }),
    // sigue después de la ventana
    cal({ id: "s4", roomId: R2, checkIn: "2030-03-12", checkOut: "2030-03-20", nights: 8, customerName: "Ana Soto", guestName: "Familia Soto", guests: 4 }),
  ],
};

const FREE = {
  rooms: [
    { id: R1, name: "Hab 101", capacityMax: 2 },
    { id: R2, name: "Hab 102", capacityMax: 4 },
  ],
  nights: 2,
  unitPrice: 50000,
  totalPrice: 100000,
  currency: "CLP",
  checkInTime: "15:00",
  checkOutTime: "11:00",
  alternatives: [],
};

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => BUSINESS,
    "GET /api/merchant/services": () => TYPES,
    "GET /api/merchant/rooms": () => ROOMS,
    "GET /api/merchant/staff": () => json({ error: "conflict", reason: "wrong_booking_model", message: "x" }, 409),
    "GET /api/merchant/tables": () => json({ error: "conflict", reason: "wrong_booking_model", message: "x" }, 409),
    "GET /api/merchant/agenda": () => json({ error: "conflict", reason: "wrong_booking_model", message: "x" }, 409),
    "GET /api/merchant/policies": () => POLICIES,
    "GET /api/merchant/stays/calendar": () => CALENDAR,
    "GET /api/merchant/bookings": () => ({ items: [stay()] }),
    "GET /api/merchant/stay-availability": () => FREE,
    "GET /api/merchant/customers": () => ({ items: [] }),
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

const calendarCalls = () => sent("GET", "/api/merchant/stays/calendar");
const lastCalendar = () => calendarCalls().at(-1)!.url.searchParams;
const el = <T extends HTMLElement>(node: HTMLElement | null) => node as T;

// ---------------------------------------------------------------------
// Menú y rutas
// ---------------------------------------------------------------------

describe("menú de un hotel", () => {
  it("Habitaciones, Tipos de habitación y Calendario; sin Equipo, Mesas ni Agenda", async () => {
    api();
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Habitaciones" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Calendario" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Tipos de habitación" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Equipo" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Mesas" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Agenda" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Servicios" })).toBeNull();
  });

  it("en inglés", async () => {
    api({}, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Rooms" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Calendar" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Room types" })).toBeTruthy();
  });

  it("un salón y un restaurante siguen igual", async () => {
    api({ "GET /api/merchant/business": () => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, bookingModel: "staff" } }) });
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Equipo" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Agenda" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Servicios" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Habitaciones" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Calendario" })).toBeNull();
    cleanup();

    api({ "GET /api/merchant/business": () => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, bookingModel: "table" } }) });
    renderAt("/");
    expect(await screen.findByRole("link", { name: "Mesas" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Equipo" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Habitaciones" })).toBeNull();
  });

  it("las páginas de otro modelo llevan al inicio sin pedirle nada a la API", async () => {
    api();
    renderAt("/equipo");
    expect(await screen.findByRole("heading", { name: /Hola, Valeria/ })).toBeTruthy();
    expect(sent("GET", "/api/merchant/staff")).toHaveLength(0);
    cleanup();

    api({ "GET /api/merchant/business": () => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, bookingModel: "staff" } }) });
    renderAt("/habitaciones");
    expect(await screen.findByRole("heading", { name: /Hola, Valeria/ })).toBeTruthy();
    expect(sent("GET", "/api/merchant/rooms")).toHaveLength(0);
  });

  it("la agenda por horas no se pide: /agenda es el calendario", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    expect(await screen.findByRole("heading", { name: "Calendario" })).toBeTruthy();
    expect(sent("GET", "/api/merchant/agenda")).toHaveLength(0);
  });
});

describe("horario de un hotel", () => {
  it("sin horario semanal: solo los cierres, por habitación, y no pide el horario", async () => {
    api({
      "GET /api/merchant/closures": () => [{ id: "c1", from: "2030-03-04", to: "2030-03-05", staffId: R1, reason: "Pintura" }],
      "POST /api/merchant/closures": (b) => json({ id: "c2", ...b }, 201),
    });
    renderAt("/horario");
    expect(await screen.findByText("Cierres del hotel o de una habitación (mantenimiento, vacaciones).")).toBeTruthy();
    expect(await screen.findByText(/Hab 101 · Pintura/)).toBeTruthy();
    expect(screen.queryByText("Horario semanal")).toBeNull();
    const who = screen.getByLabelText("Quién") as HTMLSelectElement;
    expect(Array.from(who.options).map((o) => o.text)).toEqual(["Todo el hotel", "Hab 101", "Hab 102"]);
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2030-04-01" } });
    fireEvent.change(who, { target: { value: R2 } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar cierre" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/closures")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/closures")[0].body).toMatchObject({ from: "2030-04-01", staffId: R2 });
    expect(sent("GET", "/api/merchant/hours")).toHaveLength(0);
    expect(sent("GET", "/api/merchant/staff")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// Habitaciones
// ---------------------------------------------------------------------

describe("habitaciones", () => {
  it("lista con su capacidad y tipos, y crea una", async () => {
    api({ "POST /api/merchant/rooms": (b) => json({ id: "r9", locationIds: [SITE], ...b }, 201) });
    renderAt("/habitaciones");
    const r2 = (await screen.findByText("Hab 102")).closest("li")!;
    expect(within(r2).getByText("4 huéspedes")).toBeTruthy();
    expect(within(r2).getByText("Doble")).toBeTruthy();
    expect(within(screen.getByText("Hab 101").closest("li")!).getByText("2 huéspedes")).toBeTruthy();
    // un hotel nunca pide equipo ni mesas
    expect(sent("GET", "/api/merchant/staff")).toHaveLength(0);
    expect(sent("GET", "/api/merchant/tables")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Nueva habitación" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el nombre.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Hab 103" } });
    fireEvent.change(within(dialog).getByLabelText("Capacidad (huéspedes)"), { target: { value: "21" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Entre 1 y 20 huéspedes.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/rooms")).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText("Capacidad (huéspedes)"), { target: { value: "3" } });
    fireEvent.click(within(dialog).getByLabelText("Doble"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Habitación agregada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/rooms")[0].body).toEqual({ name: "Hab 103", capacity: 3, active: true, serviceIds: [TYPE] });
  });

  it("al desactivar avisa de las estadías que siguen y de los tipos que quedaron sin habitaciones", async () => {
    api({ [`PATCH /api/merchant/rooms/${R1}`]: (b) => ({ ...ROOMS[0], ...b, futureBookings: 2, servicesWithoutRooms: ["Suite"] }) });
    renderAt("/habitaciones");
    fireEvent.click(within((await screen.findByText("Hab 101")).closest("li")!).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: "Activa (recibe reservas)" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Tiene 2 estadías pendientes o en curso: siguen en pie.")).toBeTruthy();
    expect(await screen.findByText("Estos tipos de habitación quedaron sin habitaciones: Suite.")).toBeTruthy();
    expect(sent("PATCH", `/api/merchant/rooms/${R1}`)[0].body).toEqual({ name: "Hab 101", capacity: 2, active: false, serviceIds: [TYPE] });
  });

  it("el staff las ve pero no las cambia", async () => {
    api({}, ME_STAFF);
    renderAt("/habitaciones");
    expect(await screen.findByText("Hab 101")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Nueva habitación" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Abrir" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Guardar" })).toBeNull();
  });

  it("con varios sitios se eligen los sitios de la habitación", async () => {
    api({
      "GET /api/merchant/locations": () => ({
        items: [ONE_SITE.items[0], { id: COAL, name: "Costa", address: null, webChatSlug: null, chatEnabled: false }],
        maxLocations: 3,
      }),
      [`PATCH /api/merchant/rooms/${R1}`]: (b) => ({ ...ROOMS[0], ...b, futureBookings: 0, servicesWithoutRooms: [] }),
    });
    renderAt("/habitaciones");
    expect((await screen.findAllByText("Atiende en: Brickell")).length).toBe(2);
    fireEvent.click(within(screen.getByText("Hab 101").closest("li")!).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Costa" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/rooms/${R1}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/rooms/${R1}`)[0].body.locationIds).toEqual([SITE, COAL]);
  });
});

// ---------------------------------------------------------------------
// Tipos de habitación
// ---------------------------------------------------------------------

describe("tipos de habitación", () => {
  it("la lista dice el precio por noche, las noches y las habitaciones", async () => {
    api();
    renderAt("/servicios");
    expect(await screen.findByRole("heading", { name: "Tipos de habitación" })).toBeTruthy();
    const doble = (await screen.findByText("Doble")).closest("li")!;
    expect(doble.textContent).toMatch(/\$50\.000 por noche/);
    expect(doble.textContent).toContain("mínimo 2 noches, máximo 7 noches");
    expect(doble.textContent).toContain("Hab 101, Hab 102");
    expect(doble.textContent).not.toContain("min");
  });

  it("el formulario no pide duración ni limpieza; crea con precio por noche y noches, sin duración", async () => {
    api({ "POST /api/merchant/services": (b) => json({ id: "svc-suite", durationMin: 1440, bufferAfterMin: 0, durationRules: [], ...b }, 201) });
    renderAt("/servicios");
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo tipo de habitación" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Duración (minutos)")).toBeNull();
    expect(within(dialog).queryByLabelText("Tiempo libre después (minutos)")).toBeNull();
    expect(within(dialog).queryByText("Duración según el grupo")).toBeNull();
    expect(within(dialog).getByLabelText("Precio por noche (CLP)")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("Nombre", { selector: "#svc-name" }), { target: { value: "Suite" } });
    fireEvent.change(within(dialog).getByLabelText("Precio por noche (CLP)"), { target: { value: "abc" } });
    fireEvent.change(within(dialog).getByLabelText("Noches mínimas"), { target: { value: "5" } });
    fireEvent.change(within(dialog).getByLabelText("Noches máximas"), { target: { value: "3" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText(/Escribe un precio válido/)).toBeTruthy();
    expect(await within(dialog).findByText("Las noches mínimas no pueden superar a las máximas.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/services")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Precio por noche (CLP)"), { target: { value: "90.000" } });
    fireEvent.change(within(dialog).getByLabelText("Noches mínimas"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Noches máximas"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByLabelText("Hab 102"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Tipo de habitación creado.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/services")[0].body).toEqual({
      name: "Suite",
      description: null,
      nameEn: null,
      descriptionEn: null,
      price: 90000,
      staffIds: [R2],
      active: true,
      minNights: 2,
      maxNights: null,
    });
  });

  it("editar un tipo guardado (su duración de 1440 no estorba)", async () => {
    api({ "PATCH /api/merchant/services/svc-doble": (b) => ({ ...TYPES[0], ...b }) });
    renderAt("/servicios");
    fireEvent.click(within((await screen.findByText("Doble")).closest("li")!).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Noches mínimas") as HTMLInputElement).value).toBe("2");
    expect((within(dialog).getByLabelText("Precio por noche (CLP)") as HTMLInputElement).value).toBe("50.000");
    fireEvent.change(within(dialog).getByLabelText("Noches máximas"), { target: { value: "10" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/services/svc-doble")).toHaveLength(1));
    const body = sent("PATCH", "/api/merchant/services/svc-doble")[0].body;
    expect(body).toMatchObject({ price: 50000, minNights: 2, maxNights: 10, staffIds: [R1, R2] });
    expect(body).not.toHaveProperty("durationMin");
    expect(body).not.toHaveProperty("bufferAfterMin");
  });
});

// ---------------------------------------------------------------------
// Políticas
// ---------------------------------------------------------------------

describe("políticas de alojamiento", () => {
  it("entrada y salida, huéspedes máximos; sin intervalo de horarios ni ritmo", async () => {
    api({ "PUT /api/merchant/policies": (b) => b });
    renderAt("/politicas");
    const checkIn = (await screen.findByLabelText("Hora de entrada (check-in)")) as HTMLInputElement;
    const checkOut = screen.getByLabelText("Hora de salida (check-out)") as HTMLInputElement;
    expect(checkIn.value).toBe("15:00");
    expect(checkOut.value).toBe("11:00");
    expect(screen.getByText("El mismo día hay 4 h entre la salida y la siguiente entrada.")).toBeTruthy();
    expect(screen.queryByLabelText("Cada cuánto se ofrecen horarios")).toBeNull();
    expect(screen.queryByLabelText("Comensales por intervalo (ritmo)")).toBeNull();
    // hasta 730 días y 14 días de plazo
    expect(within(screen.getByLabelText("Hasta cuántos días adelante se puede reservar")).getByRole("option", { name: "730 días" })).toBeTruthy();
    expect(within(screen.getByLabelText("Plazo para cancelar o mover")).getByRole("option", { name: "14 días" })).toBeTruthy();

    // la salida no puede ir después de la entrada, ni las 00:00
    fireEvent.change(checkOut, { target: { value: "16:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("La hora de salida debe ser antes que la de entrada.")).toBeTruthy();
    fireEvent.change(checkOut, { target: { value: "00:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Las 00:00 no se permiten.")).toBeTruthy();
    fireEvent.change(checkOut, { target: { value: "10:30" } });
    fireEvent.change(screen.getByLabelText("Máximo de huéspedes por reserva"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Entre 1 y 20 huéspedes, o vacío.")).toBeTruthy();
    expect(sent("PUT", "/api/merchant/policies")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Máximo de huéspedes por reserva"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Plazo para cancelar o mover"), { target: { value: "20160" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PUT", "/api/merchant/policies")).toHaveLength(1));
    expect(sent("PUT", "/api/merchant/policies")[0].body).toEqual({
      ...POLICIES,
      cancelCutoffMin: 20160,
      maxPartySize: null,
      checkInTime: "15:00",
      checkOutTime: "10:30",
    });
  });
});

// ---------------------------------------------------------------------
// Inicio, reservas y métricas
// ---------------------------------------------------------------------

describe("inicio, reservas y métricas de un hotel", () => {
  it("la lista de pasos habla de tipos de habitación y no pide horario", async () => {
    api({
      "GET /api/merchant/readiness": () => ({
        ready: false,
        checks: [
          { key: "services", ok: false, required: true },
          { key: "hours", ok: true, required: true },
          { key: "web_chat_slug", ok: true, required: true },
        ],
      }),
    });
    renderAt("/");
    expect(await screen.findByText("Al menos un tipo de habitación activo con una habitación")).toBeTruthy();
    expect(screen.queryByText("El horario del local")).toBeNull();
    expect(screen.queryByText(/Al menos un servicio/)).toBeNull();
  });

  it("el listado dice entrada → salida, noches, huéspedes y total, con la habitación", async () => {
    api();
    renderAt("/reservas?from=2030-03-01&to=2030-03-31");
    const row = (await screen.findByRole("button", { name: /Rosa Díaz/ })).closest("li")!;
    expect(row.textContent).toMatch(/2 mar → 5 mar · 3 noches · 2 huéspedes · \$150\.000/);
    expect(row.textContent).toContain("Hab 101");
    expect(row.textContent).toContain("Doble");

    // el filtro de quien atiende son las habitaciones
    const filter = screen.getByLabelText("Habitación") as HTMLSelectElement;
    expect(within(filter).getByRole("option", { name: "Todas las habitaciones" })).toBeTruthy();
    await within(filter).findByRole("option", { name: "Hab 102" });
    fireEvent.change(filter, { target: { value: R2 } });
    await waitFor(() => expect(sent("GET", "/api/merchant/bookings").at(-1)!.url.searchParams.get("staffId")).toBe(R2));
  });

  it("la ocupación va en porcentaje y noches", async () => {
    api({
      "GET /api/merchant/metrics": (_b, url) => ({
        from: url.searchParams.get("from"),
        to: url.searchParams.get("to"),
        totals: { pending: 0, confirmed: 3, completed: 0, noShow: 0, cancelled: 0, booked: 3 },
        days: [],
        bySource: [],
        topServices: [{ id: TYPE, name: "Doble", count: 3 }],
        chat: { byChannel: [], conversations: 0, withBooking: 0, handedOff: 0, medianTeamReplyMin: null },
        occupancy: [
          { staffId: R1, name: "Hab 101", bookedMin: 3 * 1440, availableMin: 30 * 1440, ratio: 0.1 },
          { staffId: R2, name: "Hab 102", bookedMin: 15 * 1440, availableMin: 30 * 1440, ratio: 0.5 },
        ],
      }),
    });
    renderAt("/metricas");
    // la página de métricas se carga diferida (trae los gráficos): con la suite cargada tarda más de 1 s
    expect(await screen.findByText("Ocupación de las habitaciones", {}, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByText("10 % · 3 de 30 noches")).toBeTruthy();
    expect(screen.getByText("50 % · 15 de 30 noches")).toBeTruthy();
    expect(screen.queryByText(/ h$/)).toBeNull();
  });
});

// ---------------------------------------------------------------------
// Calendario
// ---------------------------------------------------------------------

describe("calendario de habitaciones", () => {
  it("una fila por habitación (también las sin estadías) y 14 días desde la fecha", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    const table = await screen.findByRole("table", { name: "Calendario de habitaciones" });
    const rows = within(table).getAllByRole("row");
    // encabezado + 3 habitaciones
    expect(rows).toHaveLength(4);
    expect(within(rows[3]).getByText("Hab 103")).toBeTruthy();
    expect(within(rows[1]).getByText("hasta 2")).toBeTruthy();
    expect(within(rows[0]).getAllByRole("columnheader")).toHaveLength(15);
    expect(calendarCalls()).toHaveLength(1);
    expect(lastCalendar().get("from")).toBe("2030-03-01");
    expect(lastCalendar().get("to")).toBe("2030-03-14");
    expect(lastCalendar().get("locationId")).toBeNull();
  });

  it("una estadía es UNA barra con su ancho en noches; el día de la salida queda para la próxima entrada", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz, del 2 mar al 5 mar, 3 noches/ });
    // 2 de marzo es el segundo día: columna 3 (la 1 es la de habitaciones); 3 noches
    expect(el(rosa).style.gridColumn).toBe("3 / span 3");
    expect(rosa.textContent).toContain("Rosa Díaz");
    expect(rosa.textContent).toContain("3 noches · 2 huéspedes");

    // la siguiente entra el 5, el mismo día que sale la primera: empieza justo donde termina
    const marta = screen.getByRole("button", { name: /Marta Gómez/ });
    expect(el(marta).style.gridColumn).toBe("6 / span 2");
    expect(marta.textContent).toContain("Por confirmar");
    // las dos en la misma fila, sin tapar la una a la otra
    expect(el(rosa).style.gridRow).toBe(el(marta).style.gridRow);
  });

  it("lo que empezó antes o sigue después se recorta y se indica", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    const luis = await screen.findByRole("button", { name: /Luis Peña/ });
    expect(el(luis).style.gridColumn).toBe("2 / span 2");
    expect(luis.className).toContain("rounded-l-none");
    expect(luis.querySelector("svg.lucide-chevron-left")).toBeTruthy();
    expect(luis.querySelector("svg.lucide-chevron-right")).toBeNull();

    // a nombre de otra persona: se ve ese nombre
    const familia = screen.getByRole("button", { name: /Familia Soto/ });
    expect(el(familia).style.gridColumn).toBe("13 / span 3");
    expect(familia.className).toContain("rounded-r-none");
    expect(familia.querySelector("svg.lucide-chevron-right")).toBeTruthy();
    expect(familia.querySelector("svg.lucide-chevron-left")).toBeNull();
  });

  it("hoy se destaca en el encabezado", async () => {
    api();
    const today = todayIn(TZ);
    renderAt(`/agenda?from=${today}`);
    const table = await screen.findByRole("table", { name: "Calendario de habitaciones" });
    const current = within(table).getAllByRole("columnheader").filter((h) => h.getAttribute("aria-current") === "date");
    expect(current).toHaveLength(1);
    // es la primera columna de días (la 0 es "Habitación")
    expect(within(table).getAllByRole("columnheader")[1]).toBe(current[0]);
    // sin parámetro, la ventana empieza hoy
    cleanup();
    api();
    renderAt("/agenda");
    await screen.findByRole("table", { name: "Calendario de habitaciones" });
    expect(lastCalendar().get("from")).toBe(today);
  });

  it("anterior, siguiente y hoy cambian la fecha de inicio; la fecha también se escribe", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    await screen.findByRole("table", { name: "Calendario de habitaciones" });
    fireEvent.click(screen.getByRole("button", { name: "Semana siguiente" }));
    await waitFor(() => expect(lastCalendar().get("from")).toBe("2030-03-08"));
    expect(lastCalendar().get("to")).toBe("2030-03-21");
    fireEvent.click(await screen.findByRole("button", { name: "Semana anterior" }));
    await waitFor(() => expect(lastCalendar().get("from")).toBe("2030-03-01"));
    fireEvent.click(screen.getByRole("button", { name: "Semana anterior" }));
    await waitFor(() => expect(lastCalendar().get("from")).toBe("2030-02-22"));
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2030-06-10" } });
    await waitFor(() => expect(lastCalendar().get("from")).toBe("2030-06-10"));
    expect(lastCalendar().get("to")).toBe("2030-06-23");
    fireEvent.click(await screen.findByRole("button", { name: "Hoy" }));
    await waitFor(() => expect(lastCalendar().get("from")).toBe(todayIn(TZ)));
  });

  it("con varios sitios: filtro por sitio y borde de color en cada barra", async () => {
    const two = { items: [ONE_SITE.items[0], { id: COAL, name: "Costa", address: null, webChatSlug: null, chatEnabled: false }], maxLocations: 3 };
    api({
      "GET /api/merchant/locations": () => two,
      "GET /api/merchant/stays/calendar": () => ({ ...CALENDAR, locations: [{ id: SITE, name: "Brickell" }, { id: COAL, name: "Costa" }] }),
    });
    renderAt("/agenda?from=2030-03-01");
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });
    expect(rosa.className).toContain("border-l-4");
    expect(el(rosa).style.borderLeftColor).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Sitio", { selector: "#calendar-site" }), { target: { value: COAL } });
    await waitFor(() => expect(lastCalendar().get("locationId")).toBe(COAL));
  });

  it("una celda libre abre la estadía nueva con esa habitación y esa entrada", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    fireEvent.click(await screen.findByRole("button", { name: /Nueva estadía en Hab 101, entrada [^,]+, 1 de marzo/ }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Entrada") as HTMLInputElement).value).toBe("2030-03-01");
    expect((within(dialog).getByLabelText("Salida") as HTMLInputElement).value).toBe("2030-03-02");
    // la habitación elegida queda como preferida al buscar
    await within(dialog).findByLabelText("Tipo de habitación");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    const radio = (await within(dialog).findByRole("radio", { name: /Hab 101/ })) as HTMLInputElement;
    expect(radio.checked).toBe(true);
  });

  it("las noches ocupadas no tienen celda para reservar; el día de la salida, sí", async () => {
    api();
    renderAt("/agenda?from=2030-03-01");
    await screen.findByRole("button", { name: /Rosa Díaz/ });
    // Hab 101: ocupada del 2 al 6 (dos estadías seguidas); libre el 1 y desde el 7
    expect(screen.queryByRole("button", { name: /Nueva estadía en Hab 101, entrada [^,]+, 3 de marzo/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Nueva estadía en Hab 101, entrada [^,]+, 6 de marzo/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Nueva estadía en Hab 101, entrada [^,]+, 7 de marzo/ })).toBeTruthy();
    // Hab 102: sale el 3, queda libre ese día
    expect(screen.getByRole("button", { name: /Nueva estadía en Hab 102, entrada [^,]+, 3 de marzo/ })).toBeTruthy();
  });

  it("cargando y con error se ve el aviso de siempre", async () => {
    api({ "GET /api/merchant/stays/calendar": () => json({ error: "boom" }, 500) });
    renderAt("/agenda?from=2030-03-01");
    expect(await screen.findByText("No pudimos cargar esto. Revisa tu conexión.", {}, { timeout: 8000 })).toBeTruthy();
  }, 15_000);

  it("clic en una barra: el detalle de la estadía con sus acciones", async () => {
    api({ "POST /api/merchant/bookings/s1/cancel": () => stay({ status: "cancelled" }) });
    renderAt("/agenda?from=2030-03-01");
    fireEvent.click(await screen.findByRole("button", { name: /Rosa Díaz/ }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Hab 101")).toBeTruthy();
    // la reserva completa se pide acotada a su entrada y su sitio
    const asked = sent("GET", "/api/merchant/bookings").at(-1)!.url.searchParams;
    expect(asked.get("from")).toBe("2030-03-02");
    expect(asked.get("to")).toBe("2030-03-02");
    expect(asked.get("locationId")).toBe(SITE);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar reserva" }));
    fireEvent.change(within(dialog).getByLabelText("Motivo (opcional)"), { target: { value: "Pidió cambiar de hotel" } });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Cancelar reserva" }).at(-1)!);
    expect(await screen.findByText("Reserva cancelada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/s1/cancel")[0].body).toEqual({ reason: "Pidió cambiar de hotel" });
  });
});

// ---------------------------------------------------------------------
// Detalle de una estadía
// ---------------------------------------------------------------------

describe("detalle de una estadía", () => {
  const open = async (booking: Record<string, unknown>, extra: Record<string, Handler> = {}) => {
    api({ "GET /api/merchant/bookings": () => ({ items: [booking] }), ...extra });
    renderAt(`/reservas?from=${booking.date}&to=${booking.date}`);
    const name = (booking.guestName ?? (booking.customer as { name: string }).name) as string;
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
    return screen.findByRole("dialog");
  };

  it("entrada y salida con su hora, noches, huéspedes, habitación, precio por noche y total", async () => {
    const dialog = await open(stay({ guestName: "Yxzandra" }));
    const text = dialog.textContent!;
    expect(text).toContain("sábado, 2 de marzo");
    expect(text).toContain("15:00");
    expect(text).toContain("martes, 5 de marzo");
    expect(text).toContain("11:00");
    expect(within(dialog).getByText("Yxzandra")).toBeTruthy();
    expect(within(dialog).getByText("Reservó Rosa Díaz (contacto)")).toBeTruthy();
    const rows = Object.fromEntries(Array.from(dialog.querySelectorAll("dt")).map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));
    expect(rows["Noches"]).toBe("3");
    expect(rows["Tipo de habitación"]).toBe("Doble");
    expect(rows["Habitación"]).toBe("Hab 101");
    expect(rows["Huéspedes"]).toBe("2");
    expect(rows["Por noche"]).toMatch(/\$50\.000/);
    expect(rows["Total"]).toMatch(/\$150\.000/);
  });

  it("una estadía sin precio dice Sin precio", async () => {
    const dialog = await open(stay({ unitPrice: null, totalPrice: null }));
    const rows = Object.fromEntries(Array.from(dialog.querySelectorAll("dt")).map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));
    expect(rows["Total"]).toBe("Sin precio");
  });

  it("futura: ni Atendida ni No llegó; se puede mover y cancelar", async () => {
    const dialog = await open(stay());
    expect(within(dialog).queryByRole("button", { name: "Atendida" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "No llegó" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Mover" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancelar reserva" })).toBeTruthy();
  });

  it("en curso (ya entró, no ha salido): No llegó sí, Atendida no", async () => {
    const dialog = await open(stay({ date: "2020-01-01", endDate: "2099-01-01", nights: 1 }));
    expect(within(dialog).getByRole("button", { name: "No llegó" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Atendida" })).toBeNull();
  });

  it("terminada: Atendida y No llegó; marcar atendida", async () => {
    const dialog = await open(stay({ date: "2020-01-10", endDate: "2020-01-12", nights: 2 }), {
      "POST /api/merchant/bookings/s1/status": () => stay({ date: "2020-01-10", endDate: "2020-01-12", status: "completed" }),
    });
    expect(within(dialog).getByRole("button", { name: "No llegó" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Atendida" }));
    expect(await screen.findByText("Estado actualizado.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/s1/status")[0].body).toEqual({ status: "completed" });
    expect(await within(dialog).findByText("Atendida", { selector: "span" })).toBeTruthy();
  });

  it("una pendiente se confirma", async () => {
    const dialog = await open(stay({ status: "pending" }), { "POST /api/merchant/bookings/s1/confirm": () => stay() });
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await screen.findByText("Reserva confirmada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/s1/confirm")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------
// Nueva estadía
// ---------------------------------------------------------------------

describe("nueva estadía", () => {
  const openForm = async (extra: Record<string, Handler> = {}) => {
    api(extra);
    renderAt("/agenda?from=2030-03-01");
    fireEvent.click(await screen.findByRole("button", { name: "Nueva estadía" }));
    const dialog = await screen.findByRole("dialog");
    // los tipos de habitación del sitio ya llegaron
    await within(dialog).findByLabelText("Tipo de habitación");
    return dialog;
  };

  const fill = (dialog: HTMLElement, checkIn = "2030-04-10", checkOut = "2030-04-12", guests = "2") => {
    fireEvent.change(within(dialog).getByLabelText("Entrada"), { target: { value: checkIn } });
    fireEvent.change(within(dialog).getByLabelText("Salida"), { target: { value: checkOut } });
    fireEvent.change(within(dialog).getByLabelText("Huéspedes"), { target: { value: guests } });
  };

  it("buscar → habitaciones libres con noches y total → elegir una → cliente nuevo → crear", async () => {
    const dialog = await openForm({ "POST /api/merchant/stays": () => json(stay(), 201) });
    expect((await within(dialog).findByLabelText("Tipo de habitación")) as HTMLSelectElement).toBeTruthy();
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText(/2 noches · \$50\.000 por noche · Total \$100\.000/)).toBeTruthy();
    expect(within(dialog).getByText("Entrada desde las 15:00, salida hasta las 11:00.")).toBeTruthy();
    const asked = sent("GET", "/api/merchant/stay-availability").at(-1)!.url.searchParams;
    expect(Object.fromEntries(asked)).toEqual({ serviceId: TYPE, checkIn: "2030-04-10", checkOut: "2030-04-12", guests: "2", locationId: SITE });

    // sin elegir habitación se asigna la que corresponda; aquí se elige una
    expect((within(dialog).getByRole("radio", { name: /La que corresponda/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole("radio", { name: "Hab 102 (hasta 4)" }));

    // sin cliente no se guarda
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    expect(await within(dialog).findByText("Elige un cliente o crea uno nuevo.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/stays")).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cliente nuevo" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Lucía Araya" } });
    fireEvent.change(within(dialog).getByLabelText("Teléfono"), { target: { value: "+56 9 1111 2222" } });
    fireEvent.change(within(dialog).getByLabelText("Notas"), { target: { value: "Llega tarde" }, });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    expect(await screen.findByText("Estadía creada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/stays")[0].body).toEqual({
      serviceId: TYPE,
      locationId: SITE,
      checkIn: "2030-04-10",
      checkOut: "2030-04-12",
      guests: 2,
      roomId: R2,
      notes: "Llega tarde",
      customer: { name: "Lucía Araya", phone: "+56 9 1111 2222", email: null },
    });
    // el cliente nunca manda precio ni total
    expect(JSON.stringify(sent("POST", "/api/merchant/stays")[0].body)).not.toMatch(/price|total/i);
  });

  it("con un cliente existente y la habitación que corresponda", async () => {
    const dialog = await openForm({
      "GET /api/merchant/customers": (_b, url) => (url.searchParams.get("q") === "ro" ? { items: [{ id: "c1", name: "Rosa Díaz", phone: "+56911112222", email: null }] } : { items: [] }),
      "POST /api/merchant/stays": () => json(stay(), 201),
    });
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    await within(dialog).findByText(/Total \$100\.000/);
    fireEvent.change(within(dialog).getByLabelText("Buscar cliente"), { target: { value: "ro" } });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Rosa Díaz/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/stays")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/stays")[0].body).toMatchObject({ roomId: null, customer: { id: "c1" }, notes: null });
  });

  it("valida las fechas antes de buscar", async () => {
    const dialog = await openForm();
    fill(dialog, "2030-04-10", "2030-04-10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText("La salida debe ser después de la entrada.")).toBeTruthy();
    fill(dialog, "2030-04-10", "2030-07-10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText("Una estadía va de 1 a 60 noches.")).toBeTruthy();
    fill(dialog, "2030-04-10", "2030-04-12", "0");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText("Entre 1 y 20 huéspedes.")).toBeTruthy();
    expect(sent("GET", "/api/merchant/stay-availability")).toHaveLength(0);
  });

  it("sin lugar: dice por qué y ofrece otras fechas con un clic", async () => {
    const dialog = await openForm({
      "GET /api/merchant/stay-availability": (_b, url) =>
        url.searchParams.get("checkIn") === "2030-04-12"
          ? FREE
          : { ...FREE, rooms: [], reason: "fully_booked", alternatives: [{ checkIn: "2030-04-12", checkOut: "2030-04-14", nights: 2 }] },
    });
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText("No hay habitaciones libres en esas fechas.")).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    // sin habitaciones libres no se guarda
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    expect(sent("POST", "/api/merchant/stays")).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "12 abr → 14 abr (2 noches)" }));
    expect(await within(dialog).findByRole("radio", { name: "Hab 101 (hasta 2)" })).toBeTruthy();
    expect((within(dialog).getByLabelText("Entrada") as HTMLInputElement).value).toBe("2030-04-12");
    expect((within(dialog).getByLabelText("Salida") as HTMLInputElement).value).toBe("2030-04-14");
    expect(sent("GET", "/api/merchant/stay-availability").at(-1)!.url.searchParams.get("checkIn")).toBe("2030-04-12");
  });

  it("explica las reglas de noches y los demás motivos", async () => {
    const dialog = await openForm({ "GET /api/merchant/stay-availability": () => ({ ...FREE, rooms: [], reason: "min_nights", alternatives: [] }) });
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(dialog).findByText("La estadía es más corta que el mínimo de noches de este tipo de habitación.")).toBeTruthy();
  });

  it("si el servidor rechaza el guardado, el motivo sale en español", async () => {
    const dialog = await openForm({
      "POST /api/merchant/stays": () => json({ error: "conflict", reason: "slot_taken", message: "x" }, 409),
    });
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    await within(dialog).findByText(/Total/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cliente nuevo" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Lucía" } });
    fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "lucia@example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    expect(await screen.findByText("Ese horario se acaba de ocupar. Elige otro.")).toBeTruthy();
  });

  it("un 409 de modelo equivocado se explica sin romper nada", async () => {
    const dialog = await openForm({
      "POST /api/merchant/stays": () => json({ error: "conflict", reason: "wrong_booking_model", message: "x" }, 409),
    });
    fill(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buscar disponibilidad" }));
    await within(dialog).findByText(/Total/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cliente nuevo" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Lucía" } });
    fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "lucia@example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar estadía" }));
    expect(await screen.findByText("Esto no aplica al tipo de negocio. Recarga la página.")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------
// Mover una estadía
// ---------------------------------------------------------------------

describe("mover una estadía", () => {
  it("nuevas fechas y huéspedes, con las noches libres de la propia estadía", async () => {
    api({ "POST /api/merchant/stays/s1/reschedule": () => stay({ endDate: "2030-03-06", nights: 4 }) });
    renderAt("/reservas?from=2030-03-01&to=2030-03-31");
    fireEvent.click(await screen.findByRole("button", { name: /Rosa Díaz/ }));
    const detail = await screen.findByRole("dialog");
    fireEvent.click(within(detail).getByRole("button", { name: "Mover" }));
    expect((within(detail).getByLabelText("Entrada") as HTMLInputElement).value).toBe("2030-03-02");
    expect((within(detail).getByLabelText("Salida") as HTMLInputElement).value).toBe("2030-03-05");
    expect((within(detail).getByLabelText("Huéspedes") as HTMLInputElement).value).toBe("2");

    // sin buscar no se mueve
    fireEvent.click(within(detail).getByRole("button", { name: "Mover", description: "" }).closest("form")!.querySelector("button[type=submit]")!);
    expect(await within(detail).findByText("Busca la disponibilidad antes de guardar.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/stays/s1/reschedule")).toHaveLength(0);

    fireEvent.change(within(detail).getByLabelText("Salida"), { target: { value: "2030-03-06" } });
    fireEvent.change(within(detail).getByLabelText("Huéspedes"), { target: { value: "3" } });
    fireEvent.click(within(detail).getByRole("button", { name: "Buscar disponibilidad" }));
    await within(detail).findByText(/Total/);
    const asked = sent("GET", "/api/merchant/stay-availability").at(-1)!.url.searchParams;
    expect(Object.fromEntries(asked)).toEqual({ serviceId: TYPE, checkIn: "2030-03-02", checkOut: "2030-03-06", guests: "3", bookingId: "s1" });

    fireEvent.click(within(detail).getByRole("radio", { name: "Hab 102 (hasta 4)" }));
    fireEvent.click(within(detail).getByRole("button", { name: "Mover" }).closest("form")!.querySelector("button[type=submit]")!);
    expect(await screen.findByText("Estadía movida.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/stays/s1/reschedule")[0].body).toEqual({ checkIn: "2030-03-02", checkOut: "2030-03-06", guests: 3, roomId: R2 });
  });

  it("sin lugar en las fechas nuevas no se mueve", async () => {
    api({
      "GET /api/merchant/stay-availability": () => ({ ...FREE, rooms: [], reason: "closed", alternatives: [] }),
    });
    renderAt("/reservas?from=2030-03-01&to=2030-03-31");
    fireEvent.click(await screen.findByRole("button", { name: /Rosa Díaz/ }));
    const detail = await screen.findByRole("dialog");
    fireEvent.click(within(detail).getByRole("button", { name: "Mover" }));
    fireEvent.click(within(detail).getByRole("button", { name: "Buscar disponibilidad" }));
    expect(await within(detail).findByText("El alojamiento está cerrado en esas fechas.")).toBeTruthy();
    fireEvent.click(within(detail).getByRole("button", { name: "Mover" }).closest("form")!.querySelector("button[type=submit]")!);
    expect(sent("POST", "/api/merchant/stays/s1/reschedule")).toHaveLength(0);
  });
});
