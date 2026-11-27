// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Rubros de alojamiento en la consola de la plataforma.

const ME_PLATFORM = {
  user: { id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", locale: null },
  platformAdmin: true,
  business: null,
};
const HOTEL_T = "00000000-0000-4000-8000-0000000000e1";
const SLOW = { timeout: 8000 };
const LABEL = { es: { one: "Habitación", other: "Habitaciones" }, en: { one: "Room", other: "Rooms" } };
const HOTEL = {
  id: HOTEL_T,
  key: "hotel",
  nameEs: "Hotel (alojamiento)",
  nameEn: "Hotel (lodging)",
  bookingModel: "stay",
  staffLabel: LABEL,
  hiddenPages: [],
  agentInstructionsEs: null,
  agentInstructionsEn: null,
  defaults: {
    stay: { checkInTime: "15:00", checkOutTime: "11:00" },
    policies: { slotIntervalMin: 15, minLeadTimeMin: 120, maxAdvanceDays: 365, cancelCutoffMin: 2880, autoConfirm: true, maxPartySize: 4 },
    chat: { palette: "pacifico" },
    roomTypes: [
      {
        name: "Doble",
        nameEn: "Double",
        description: "Cama matrimonial",
        capacity: 2,
        count: 4,
        roomPrefix: "Doble",
        pricePerNight: { CLP: 60000, USD: 7000 },
        minNights: 1,
        maxNights: null,
      },
      { name: "Suite", nameEn: "Suite", capacity: 4, count: 1, roomPrefix: "Suite", pricePerNight: null, minNights: 2, maxNights: 14 },
    ],
  },
  isActive: true,
  sortOrder: 40,
  businesses: 0,
};

function api(extra: Record<string, Handler> = {}) {
  mockApi({
    "GET /api/me": () => ME_PLATFORM,
    "GET /api/platform/business-types": () => [HOTEL],
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const headings = (dialog: HTMLElement) => within(dialog).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);

describe("rubros de alojamiento", () => {
  it("la lista muestra el modelo", async () => {
    api();
    renderAt("/plataforma/rubros");
    expect(await screen.findByText("Hotel (alojamiento)", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/Con habitaciones por noche \(alojamiento\)/)).toBeTruthy();
  });

  it("al elegir alojamiento: entrada y salida y tipos de habitación; sin horario, servicios ni mesas; crea un cuerpo válido", async () => {
    api({ "POST /api/platform/business-types": (body) => json({ ...HOTEL, ...body, id: "00000000-0000-4000-8000-0000000000e2" }, 201) });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo rubro" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    // por defecto es de profesionales: horario y servicios
    expect(headings(dialog)).toContain("Horario");
    expect(headings(dialog)).toContain("Servicios");

    fireEvent.change(within(dialog).getByLabelText("Modelo de reserva"), { target: { value: "stay" } });
    expect(headings(dialog)).toEqual(["General", "Entrada y salida", "Tipos de habitación", "Políticas", "Agente", "Chat"]);
    expect(within(dialog).queryByLabelText("Abre")).toBeNull();
    expect(within(dialog).queryByLabelText("Cada cuántos minutos se ofrecen horarios")).toBeNull();
    expect(within(dialog).queryByLabelText("Máximo de comensales por intervalo")).toBeNull();

    fireEvent.change(within(dialog).getByLabelText("Clave"), { target: { value: "posada" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en español"), { target: { value: "Posada" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés", { selector: "#bt-name-en" }), { target: { value: "Inn" } });
    fireEvent.change(within(dialog).getByLabelText("Singular (es)"), { target: { value: "Habitación" } });
    fireEvent.change(within(dialog).getByLabelText("Plural (es)"), { target: { value: "Habitaciones" } });
    fireEvent.change(within(dialog).getByLabelText("Singular (en)"), { target: { value: "Room" } });
    fireEvent.change(within(dialog).getByLabelText("Plural (en)"), { target: { value: "Rooms" } });

    // sin tipos de habitación no se envía
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Revisa los datos:", {}, SLOW)).toBeTruthy();
    expect(within(dialog).getByText(/Agrega al menos un tipo de habitación/)).toBeTruthy();
    expect(sent("POST", "/api/platform/business-types")).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar tipo de habitación" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre", { selector: "#bt-r0-name" }), { target: { value: "Doble" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés", { selector: "#bt-r0-name-en" }), { target: { value: "Double" } });
    fireEvent.change(within(dialog).getByLabelText("Huéspedes por habitación"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Cantidad de habitaciones"), { target: { value: "3" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre de cada habitación"), { target: { value: "Doble" } });
    fireEvent.change(within(dialog).getByLabelText("Precio por noche en pesos (CLP)"), { target: { value: "60.000" } });
    fireEvent.change(within(dialog).getByLabelText("Precio por noche en dólares (USD)"), { target: { value: "70" } });

    // la salida va antes que la entrada
    fireEvent.change(within(dialog).getByLabelText("Hora de salida (check-out)"), { target: { value: "16:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText(/La hora de salida debe ser antes que la de entrada/, {}, SLOW)).toBeTruthy();
    expect(sent("POST", "/api/platform/business-types")).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText("Hora de salida (check-out)"), { target: { value: "11:00" } });

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    expect(sent("POST", "/api/platform/business-types")[0].body).toEqual({
      key: "posada",
      nameEs: "Posada",
      nameEn: "Inn",
      bookingModel: "stay",
      modules: ["booking"], // el esquema lo agrega por defecto; la consola lo edita en la fase de consola de Pedidos
      staffLabel: { es: { one: "Habitación", other: "Habitaciones" }, en: { one: "Room", other: "Rooms" } },
      agentInstructionsEs: null,
      agentInstructionsEn: null,
      defaults: {
        policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true, maxPartySize: null },
        chat: { palette: "pacifico" },
        stay: { checkInTime: "15:00", checkOutTime: "11:00" },
        roomTypes: [
          { name: "Doble", nameEn: "Double", capacity: 2, count: 3, roomPrefix: "Doble", pricePerNight: { CLP: 60000, USD: 7000 }, minNights: 1, maxNights: null },
        ],
      },
      hiddenPages: [],
      isActive: true,
      sortOrder: 0,
    });
  }, 30_000);

  it("editar el rubro Hotel: trae sus tipos de habitación, sus precios y sus noches", async () => {
    api({ [`PUT /api/platform/business-types/${HOTEL_T}`]: (body) => json({ ...HOTEL, ...body }) });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Editar" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    expect(headings(dialog)).not.toContain("Horario");
    expect((within(dialog).getByLabelText("Hora de entrada (check-in)") as HTMLInputElement).value).toBe("15:00");
    expect((within(dialog).getByLabelText("Nombre", { selector: "#bt-r0-name" }) as HTMLInputElement).value).toBe("Doble");
    expect((within(dialog).getByLabelText("Cantidad de habitaciones", { selector: "#bt-r0-count" }) as HTMLInputElement).value).toBe("4");
    expect((within(dialog).getByLabelText("Precio por noche en pesos (CLP)", { selector: "#bt-r0-clp" }) as HTMLInputElement).value).toBe("60.000");
    // la suite no tiene precio
    expect((within(dialog).getAllByLabelText("Sin precio")[1] as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText("Noches máximas", { selector: "#bt-r1-max" }) as HTMLInputElement).value).toBe("14");

    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    const body = sent("PUT", `/api/platform/business-types/${HOTEL_T}`)[0].body;
    expect(body.bookingModel).toBe("stay");
    expect(body.defaults).not.toHaveProperty("hours");
    expect(body.defaults).not.toHaveProperty("services");
    expect(body.defaults).not.toHaveProperty("tables");
    expect(body.defaults.roomTypes[1]).toEqual({ name: "Suite", nameEn: "Suite", capacity: 4, count: 1, roomPrefix: "Suite", pricePerNight: null, minNights: 2, maxNights: 14 });
    expect(body.defaults.roomTypes[0].description).toBe("Cama matrimonial");
  }, 30_000);

  it("en inglés", async () => {
    api({ "GET /api/me": () => ({ ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale: "en" } }) });
    renderAt("/plataforma/rubros");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }, SLOW));
    const dialog = await screen.findByRole("dialog", {}, SLOW);
    expect(headings(dialog)).toEqual(["General", "Check-in and check-out", "Room types", "Policies", "Assistant", "Chat"]);
    expect(within(dialog).getByLabelText("Check-in time")).toBeTruthy();
  }, 30_000);
});
