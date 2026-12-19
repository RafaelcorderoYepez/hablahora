// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// ---------- datos de ejemplo (Salón Aurora, miércoles 14 de octubre) ----------

const DATE = "2026-10-14";
const BUSINESS = {
  name: "Salón Aurora",
  locationName: "Brickell",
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
  businessType: {
    key: "salon",
    name: "Salón de belleza",
    nameEn: "Hair salon",
    bookingModel: "staff",
    staffLabel: { es: { one: "Estilista", other: "Estilistas" }, en: { one: "Stylist", other: "Stylists" } },
  },
};
const VALERIA = "00000000-0000-4000-8000-000000000101";
const CAMILA = "00000000-0000-4000-8000-000000000102";
const SITE = "00000000-0000-4000-8000-000000000002";
const STAFF = [
  { id: VALERIA, name: "Valeria", active: true, serviceIds: ["svc-corte"], locationIds: [SITE], schedule: null },
  { id: CAMILA, name: "Camila", active: true, serviceIds: ["svc-corte"], locationIds: [SITE], schedule: null },
];
const SERVICES = [
  {
    id: "svc-corte",
    name: "Corte de mujer",
    description: null,
    nameEn: null,
    descriptionEn: null,
    durationMin: 60,
    bufferAfterMin: 0,
    durationRules: [],
    price: 5500,
    active: true,
    staffIds: [VALERIA, CAMILA],
  },
];

function booking(over: Partial<Record<string, unknown>> = {}) {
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
    location: { id: SITE, name: "Brickell" },
    staff: { id: VALERIA, name: "Valeria" },
    customer: { id: "c1", name: "Rosa Díaz", phone: "+13055550001", email: "rosa@example.com" },
    conversationId: null,
    notes: null,
    partySize: 1,
    createdAt: "2026-10-12T16:00:00.000Z",
    ...over,
  };
}

const AGENDA = {
  date: DATE,
  timezone: "America/New_York",
  country: "US",
  currency: "USD",
  locations: [{ id: SITE, name: "Brickell" }],
  locationId: null,
  open: [{ start: 540, end: 1140 }],
  staff: [
    { id: VALERIA, name: "Valeria", locationIds: [SITE], windows: [{ start: 540, end: 1140 }] },
    { id: CAMILA, name: "Camila", locationIds: [SITE], windows: [{ start: 540, end: 900 }] },
  ],
  bookings: [
    booking(),
    booking({ id: "b2", time: "11:00", endTime: "11:45", startMin: 660, endMin: 705, status: "pending", staff: { id: CAMILA, name: "Camila" }, customer: { id: "c2", name: "Marta Gómez", phone: null, email: null } }),
  ],
};

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => BUSINESS,
    "GET /api/merchant/services": () => SERVICES,
    "GET /api/merchant/staff": () => STAFF,
    "GET /api/merchant/agenda": () => AGENDA,
    "GET /api/merchant/bookings": () => ({ items: AGENDA.bookings }),
    "GET /api/merchant/availability": () => ({ times: [{ time: "15:00", staffIds: [VALERIA] }, { time: "15:15", staffIds: [VALERIA] }] }),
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

const openBooking = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
  return screen.findByRole("dialog");
};

describe("agenda", () => {
  const withBusy = { ...AGENDA, busy: [{ resourceId: CAMILA, start: 780, end: 840 }] };
  it("muestra el bloque ocupado de Google, gris, con su texto y sin abrir nada (es)", async () => {
    api({ "GET /api/merchant/agenda": () => withBusy });
    renderAt(`/agenda?date=${DATE}`);
    const block = await screen.findByRole("group", { name: "Ocupado (Google), de 13:00 a 14:00" });
    expect(block.textContent).toBe("Ocupado (Google)");
    expect(block.getAttribute("title")).toContain("13:00");
    expect(block.className).toContain("repeating-linear-gradient");
    fireEvent.click(block);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(block.closest("button")).toBeNull();
  });

  it("muestra el bloque ocupado de Google en inglés", async () => {
    api({ "GET /api/merchant/agenda": () => withBusy }, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt(`/agenda?date=${DATE}`);
    const block = await screen.findByRole("group", { name: "Busy (Google), from 13:00 to 14:00" });
    expect(block.textContent).toBe("Busy (Google)");
  });

  it("una columna por profesional con sus reservas y el día en el idioma de la consola", async () => {
    api();
    renderAt(`/agenda?date=${DATE}`);
    expect(await screen.findByRole("heading", { name: /miércoles, 14 de octubre/i })).toBeTruthy();
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });
    expect(rosa.textContent).toContain("10:00–11:00");
    const marta = screen.getByRole("button", { name: /Marta Gómez/ });
    expect(marta.textContent).toContain("Por confirmar");
    expect(screen.getAllByText("Valeria").length).toBeGreaterThan(0);
    expect(sent("GET", "/api/merchant/agenda")).toHaveLength(1);

    // día siguiente
    fireEvent.click(screen.getByRole("button", { name: "Día siguiente" }));
    await waitFor(() => expect(sent("GET", "/api/merchant/agenda")).toHaveLength(2));
  });

  it("una reserva para otra persona muestra su nombre, y en el detalle quién reservó", async () => {
    api({
      "GET /api/merchant/agenda": () => ({
        ...AGENDA,
        bookings: [booking({ guestName: "Yxzandra", customer: { id: "c1", name: "Rafael", phone: "+56930865559", email: null } })],
      }),
    });
    renderAt(`/agenda?date=${DATE}`);
    const dialog = await openBooking("Yxzandra");
    expect(within(dialog).getByText("Yxzandra")).toBeTruthy();
    expect(within(dialog).getByText("Reservó Rafael (contacto)")).toBeTruthy();
  });

  it("confirmar una pendiente: el panel muestra el estado nuevo", async () => {
    api({ "POST /api/merchant/bookings/b2/confirm": () => booking({ id: "b2", status: "confirmed", customer: { id: "c2", name: "Marta Gómez", phone: null, email: null } }) });
    renderAt(`/agenda?date=${DATE}`);
    const dialog = await openBooking("Marta Gómez");
    expect(within(dialog).getByText("Sin datos de contacto")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirmar" }));
    expect(await screen.findByText("Reserva confirmada.")).toBeTruthy();
    expect(await within(dialog).findByText("Confirmada")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/b2/confirm")).toHaveLength(1);
  });

  it("cancelar con motivo", async () => {
    api({ "POST /api/merchant/bookings/b1/cancel": () => booking({ status: "cancelled" }) });
    renderAt(`/agenda?date=${DATE}`);
    const dialog = await openBooking("Rosa Díaz");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar reserva" }));
    fireEvent.change(within(dialog).getByLabelText("Motivo (opcional)"), { target: { value: "Se enfermó Valeria" } });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Cancelar reserva" }).at(-1)!);
    expect(await screen.findByText("Reserva cancelada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/b1/cancel")[0].body).toEqual({ reason: "Se enfermó Valeria" });
  });

  it("mover a una hora libre (su propio horario cuenta como libre)", async () => {
    api({ "POST /api/merchant/bookings/b1/reschedule": () => booking({ id: "b3", time: "15:00" }) });
    renderAt(`/agenda?date=${DATE}`);
    const dialog = await openBooking("Rosa Díaz");
    fireEvent.click(within(dialog).getByRole("button", { name: "Mover" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "15:00" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Mover" }));
    expect(await screen.findByText("Reserva movida.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")[0].body).toEqual({
      date: DATE,
      time: "15:00",
      staffId: VALERIA,
      outsideHours: false,
    });
    const asked = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([u]) => String(u));
    expect(asked.some((u) => u.includes("/api/merchant/availability") && u.includes("bookingId=b1"))).toBe(true);
  });

  it("el staff también crea reservas: busca al cliente, elige hora; un error se explica", async () => {
    let attempt = 0;
    api(
      {
        "GET /api/merchant/customers": (_b, url) =>
          url.searchParams.get("q") === "ro" ? { items: [{ id: "c1", name: "Rosa Díaz", phone: "+13055550001", email: null }] } : { items: [] },
        "POST /api/merchant/bookings": () =>
          ++attempt === 1
            ? json({ error: "conflict", reason: "slot_taken", message: "x" }, 409)
            : json(booking({ id: "b9", time: "15:15", source: "staff" }), 201),
      },
      ME_STAFF,
    );
    renderAt(`/agenda?date=${DATE}`);
    fireEvent.click(await screen.findByRole("button", { name: "Nueva reserva" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Buscar cliente"), { target: { value: "ro" } });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Rosa Díaz/ }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "15:00" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    expect(await screen.findByText("Ese horario se acaba de ocupar. Elige otro.")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "15:15" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    expect(await screen.findByText("Reserva creada.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings")[1].body).toEqual({
      serviceId: "svc-corte",
      locationId: SITE,
      date: DATE,
      time: "15:15",
      staffId: null,
      outsideHours: false,
      notes: null,
      customer: { id: "c1" },
    });
  });

  it("cliente nuevo fuera de horario: pide nombre y contacto", async () => {
    api({ "POST /api/merchant/bookings": () => json(booking({ id: "b9", time: "19:30" }), 201) });
    renderAt(`/agenda?date=${DATE}`);
    fireEvent.click(await screen.findByRole("button", { name: "Nueva reserva" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "Valeria" });
    fireEvent.change(within(dialog).getByLabelText("Estilista"), { target: { value: VALERIA } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Fuera de horario/ }));
    fireEvent.change(within(dialog).getByLabelText("Hora"), { target: { value: "19:30" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cliente nuevo" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    expect(await within(dialog).findByText("Escribe el nombre.")).toBeTruthy();
    expect(within(dialog).getByText("Indica teléfono o email.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Lucía" } });
    fireEvent.change(within(dialog).getByLabelText("Teléfono"), { target: { value: "305 555 0199" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    // fuera de horario se pide confirmación antes de enviar; "Volver" no reserva
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Reserva fuera de horario")).toBeTruthy();
    expect(within(confirm).getByText(/19:30 queda fuera del horario de atención/)).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings")).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Volver" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent("POST", "/api/merchant/bookings")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar reserva" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Guardar reserva" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/bookings")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/bookings")[0].body).toMatchObject({
      time: "19:30",
      staffId: VALERIA,
      outsideHours: true,
      customer: { name: "Lucía", phone: "305 555 0199", email: null },
    });
  });

  it("el rubro del negocio nombra a quien atiende (Estilista / Stylist)", async () => {
    api();
    renderAt("/reservas");
    expect(await screen.findByLabelText("Estilista")).toBeTruthy();
    cleanup();
    api({}, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt("/reservas");
    expect(await screen.findByLabelText("Stylist")).toBeTruthy();
  });

  it("en inglés", async () => {
    api({}, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt(`/agenda?date=${DATE}`);
    expect(await screen.findByRole("heading", { name: /Wednesday, October 14/ })).toBeTruthy();
    expect((await screen.findByRole("button", { name: /Marta Gómez/ })).textContent).toContain("To confirm");
    expect(screen.getByRole("button", { name: "New booking" })).toBeTruthy();
  });
});

describe("mover arrastrando", () => {
  /** Columnas de 600 px (de 9:00 a 19:00, 1 px por minuto); el puntero está sobre la columna `over`. */
  function geometry(over: () => string) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 0, left: 0, bottom: 600, right: 200, width: 200, height: 600, x: 0, y: 0, toJSON() {},
    } as DOMRect);
    document.elementsFromPoint = () => [document.querySelector(`[data-drop-staff="${over()}"]`)!];
  }

  it("a otro profesional y hora: confirma y mueve", async () => {
    api({ "POST /api/merchant/bookings/b1/reschedule": () => booking({ id: "b3", time: "12:00", staff: { id: CAMILA, name: "Camila" } }) });
    let over = VALERIA;
    geometry(() => over);
    renderAt(`/agenda?date=${DATE}`);
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });

    fireEvent.pointerDown(rosa, { button: 0, pointerType: "mouse", clientX: 50, clientY: 70 }); // 10:10, 10 min dentro de la reserva
    over = CAMILA;
    fireEvent.pointerMove(window, { clientX: 250, clientY: 190 }); // 12:10 → empieza a las 12:00 (Marta termina 11:45)
    expect(await screen.findByText("12:00–13:00")).toBeTruthy(); // la silueta
    fireEvent.pointerUp(window, { clientX: 250, clientY: 190 });

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("¿Mover a Camila, 12:00?")).toBeTruthy();
    expect(within(dialog).queryByText(/fuera del horario/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Mover" }));
    expect(await screen.findByText("Reserva movida.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")[0].body).toEqual({
      date: DATE,
      time: "12:00",
      staffId: CAMILA,
      outsideHours: false,
    });
    expect(screen.queryByRole("dialog")).toBeNull(); // soltar no abre el panel
  });

  it("fuera del horario lo avisa; cancelar no cambia nada", async () => {
    api();
    geometry(() => CAMILA);
    renderAt(`/agenda?date=${DATE}`);
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });
    fireEvent.pointerDown(rosa, { button: 0, pointerType: "mouse", clientX: 50, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 420 }); // 16:00, Camila sale a las 15:00
    fireEvent.pointerUp(window, { clientX: 250, clientY: 420 });
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Queda fuera del horario de Camila/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Volver" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")).toHaveLength(0);
  });

  it("encima de otra reserva: la silueta dice Ocupado y al soltar no pide confirmar", async () => {
    api();
    geometry(() => CAMILA);
    renderAt(`/agenda?date=${DATE}`);
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });
    fireEvent.pointerDown(rosa, { button: 0, pointerType: "mouse", clientX: 50, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 140 }); // 11:20 → 11:15, encima de Marta (11:00–11:45)
    expect(await screen.findByText("Ocupado")).toBeTruthy();
    fireEvent.pointerUp(window, { clientX: 250, clientY: 140 });
    expect(await screen.findByText("Ese horario ya está ocupado. Suelta la reserva en un hueco libre.")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")).toHaveLength(0);
  });

  it("con el dedo no se arrastra (queda el botón Mover)", async () => {
    api();
    geometry(() => CAMILA);
    renderAt(`/agenda?date=${DATE}`);
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });
    fireEvent.pointerDown(rosa, { button: 0, pointerType: "touch", clientX: 50, clientY: 60 });
    fireEvent.pointerMove(window, { clientX: 250, clientY: 300 });
    fireEvent.pointerUp(window, { clientX: 250, clientY: 300 });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("agenda de la semana", () => {
  // semana del lunes 12 al domingo 18 de octubre; Valeria atiende todos los días menos el domingo
  const WEEK = ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18"];
  const weekAgenda = (d: string) => {
    const closed = d === "2026-10-18";
    const win = closed ? [] : [{ start: 540, end: 1140 }];
    return {
      ...AGENDA,
      date: d,
      open: win,
      staff: [
        { id: VALERIA, name: "Valeria", locationIds: [SITE], windows: win },
        { id: CAMILA, name: "Camila", locationIds: [SITE], windows: win },
      ],
      bookings: [
        ...(d === DATE ? [booking(), AGENDA.bookings[1]] : []),
        ...(d === "2026-10-16"
          ? [booking({ id: "b9", date: d, time: "15:00", endTime: "16:00", startMin: 900, endMin: 960, customer: { id: "c9", name: "Elena Soto", phone: null, email: null } })]
          : []),
      ],
    };
  };
  const weekApi = (extra: Record<string, Handler> = {}) =>
    api({ "GET /api/merchant/agenda": (_b, url) => weekAgenda(url.searchParams.get("date")!), ...extra });

  it("pide los 7 días, con una pestaña por profesional y sus reservas de toda la semana", async () => {
    weekApi();
    renderAt(`/agenda?date=${DATE}&view=week`);
    expect(await screen.findByRole("heading", { name: /12\s*[–-]\s*18 de octubre/i })).toBeTruthy();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((x) => x.textContent)).toEqual(["Valeria", "Camila"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    // las dos reservas de Valeria, de días distintos; la de Camila no
    expect(await screen.findByRole("button", { name: /Rosa Díaz/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Elena Soto/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Marta Gómez/ })).toBeNull();
    const asked = sent("GET", "/api/merchant/agenda").map((r) => r.url.searchParams.get("date")).sort();
    expect(asked).toEqual(WEEK);
    // el domingo no atiende
    expect(screen.getByText("Cerrado")).toBeTruthy();

    fireEvent.click(tabs[1]);
    expect(await screen.findByRole("button", { name: /Marta Gómez/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Rosa Díaz/ })).toBeNull();
    // cambiar de pestaña no vuelve a pedir nada
    expect(sent("GET", "/api/merchant/agenda")).toHaveLength(7);
  });

  it("con un solo profesional abre en semana, sin vista elegida; con varios, en día", async () => {
    weekApi({ "GET /api/merchant/staff": () => [STAFF[0]] });
    renderAt(`/agenda?date=${DATE}`);
    expect(await screen.findByRole("heading", { name: /12\s*[–-]\s*18 de octubre/i })).toBeTruthy();
    cleanup();
    weekApi();
    renderAt(`/agenda?date=${DATE}`);
    expect(await screen.findByRole("heading", { name: /miércoles, 14 de octubre/i })).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("el selector cambia entre día y semana, y la semana avanza de 7 en 7", async () => {
    weekApi();
    renderAt(`/agenda?date=${DATE}`);
    expect((await screen.findByRole("button", { name: "Día" })).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Semana" }));
    expect(await screen.findByRole("heading", { name: /12\s*[–-]\s*18 de octubre/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Semana siguiente" }));
    expect(await screen.findByRole("heading", { name: /19\s*[–-]\s*25 de octubre/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Día" }));
    expect(await screen.findByRole("heading", { name: /miércoles, 21 de octubre/i })).toBeTruthy();
  });

  it("las mesas no tienen vista semanal", async () => {
    weekApi({
      "GET /api/merchant/business": () => ({ ...BUSINESS, businessType: { ...BUSINESS.businessType, key: "restaurant", bookingModel: "table" } }),
      "GET /api/merchant/tables": () => [],
    });
    renderAt(`/agenda?date=${DATE}&view=week`);
    expect(await screen.findByRole("heading", { name: /miércoles, 14 de octubre/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Semana" })).toBeNull();
  });

  it("hacer clic en un hueco de otro día crea la reserva en ese día", async () => {
    weekApi();
    renderAt(`/agenda?date=${DATE}&view=week`);
    await screen.findAllByRole("tab");
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 0, left: 0, bottom: 600, right: 200, width: 200, height: 600, x: 0, y: 0, toJSON() {},
    } as DOMRect);
    const friday = document.querySelector('[data-drop-staff="' + VALERIA + '"][data-drop-date="2026-10-16"]')!;
    fireEvent.click(friday, { clientY: 300 }); // 14:00
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Fecha") as HTMLInputElement).value).toBe("2026-10-16");
  });

  it("arrastrar a otro día pide confirmación con el día y mueve", async () => {
    weekApi({ "POST /api/merchant/bookings/b1/reschedule": () => booking({ id: "b3", date: "2026-10-15", time: "10:00" }) });
    let over = `[data-drop-staff="${VALERIA}"][data-drop-date="${DATE}"]`;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      top: 0, left: 0, bottom: 600, right: 200, width: 200, height: 600, x: 0, y: 0, toJSON() {},
    } as DOMRect);
    document.elementsFromPoint = () => [document.querySelector(over)!];
    renderAt(`/agenda?date=${DATE}&view=week`);
    const rosa = await screen.findByRole("button", { name: /Rosa Díaz/ });

    fireEvent.pointerDown(rosa, { button: 0, pointerType: "mouse", clientX: 50, clientY: 70 }); // 10:10
    over = `[data-drop-staff="${VALERIA}"][data-drop-date="2026-10-15"]`;
    fireEvent.pointerMove(window, { clientX: 250, clientY: 70 });
    fireEvent.pointerUp(window, { clientX: 250, clientY: 70 });

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/¿Mover a Valeria, jueves, 15 de octubre, 10:00\?/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Mover" }));
    expect(await screen.findByText("Reserva movida.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/bookings/b1/reschedule")[0].body).toEqual({
      date: "2026-10-15",
      time: "10:00",
      staffId: VALERIA,
      outsideHours: false,
    });
  });
});

describe("listado de reservas", () => {
  it("filtra por estado y busca por cliente; el detalle se abre en el panel", async () => {
    api();
    renderAt(`/reservas?from=${DATE}&to=2026-10-31`);
    expect(await screen.findByText("2 reservas")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "pending" } });
    fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "marta" } });
    await waitFor(() => {
      const asked = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([u]) => String(u));
      expect(asked.some((u) => u.includes("/api/merchant/bookings?") && u.includes("status=pending") && u.includes("q=marta"))).toBe(true);
    });
    const dialog = await openBooking("Rosa Díaz");
    expect(within(dialog).getByText("rosa@example.com")).toBeTruthy();
  });

  it("un rango de más de 62 días no se consulta", async () => {
    api();
    renderAt(`/reservas?from=${DATE}&to=2027-01-31`);
    expect(await screen.findByText("Elige un rango de hasta 62 días.")).toBeTruthy();
    expect(sent("GET", "/api/merchant/bookings")).toHaveLength(0);
  });

  it("el inicio avisa de las reservas por confirmar", async () => {
    api({ "GET /api/merchant/bookings": (_b, url) => ({ items: url.searchParams.get("status") === "pending" ? [AGENDA.bookings[1]] : [] }) });
    renderAt("/");
    expect(await screen.findByText("Tienes 1 reserva por confirmar.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Revisar" }).getAttribute("href")).toContain("status=pending");
  });
});
