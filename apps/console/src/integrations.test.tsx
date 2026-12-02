// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, openSection, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const SLOW = { timeout: 8000 };
const BASE = "/api/merchant/integrations/google";
const R1 = "00000000-0000-4000-8000-0000000000b1";
const R2 = "00000000-0000-4000-8000-0000000000b2";

const link = (over: Record<string, unknown> = {}) => ({
  resourceId: R1,
  resourceName: "Camila",
  calendarId: "cal-camila",
  calendarName: "Agenda Camila",
  mirror: true,
  import: true,
  status: "ok",
  lastSyncedAt: "2026-11-27T15:30:00.000Z",
  lastError: null,
  ...over,
});
const connected = (over: Record<string, unknown> = {}) => ({
  configured: true,
  connected: true,
  accountEmail: "valeria@gmail.com",
  status: "ok",
  lastError: null,
  links: [link()],
  ...over,
});
const NOT_CONNECTED = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
const CALENDARS = {
  calendars: [
    { id: "cal-camila", name: "Agenda Camila", primary: false, accessRole: "owner" },
    { id: "cal-main", name: "valeria@gmail.com", primary: true, accessRole: "owner" },
    { id: "cal-feriados", name: "Feriados", primary: false, accessRole: "reader" },
  ],
};

const STAFF_LIST = [
  { id: R1, name: "Camila", active: true, locationIds: [] },
  { id: R2, name: "Diego", active: true, locationIds: [] },
];

let status: object;

function api(extra: Record<string, Handler> = {}, opts: { me?: object; model?: string } = {}) {
  mockApi({
    "GET /api/me": () => opts.me ?? ME_ADMIN,
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: opts.model ?? "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/staff": () => STAFF_LIST,
    "GET /api/merchant/tables": () => [{ id: R1, name: "Mesa 1", active: true, locationIds: [] }],
    "GET /api/merchant/rooms": () => [{ id: R1, name: "Habitación 101", active: true, locationIds: [] }],
    "GET /api/auth/organization/list": () => [],
    [`GET ${BASE}/status`]: () => status,
    [`GET ${BASE}/calendars`]: () => CALENDARS,
    ...extra,
  });
}

const assign = vi.fn();
beforeEach(() => {
  setupBrowser();
  status = connected();
  assign.mockReset();
  vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const navLinks = async () => within(await screen.findByRole("navigation", { name: /^Men/ })).getAllByRole("link").map((l) => l.textContent);
const loadCalendars = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Cargar mis calendarios" }, SLOW));
  await screen.findByLabelText("Calendario de Camila", {}, SLOW);
};

describe("integraciones: menú y acceso", () => {
  it("el menú la muestra solo si el servidor tiene la función", async () => {
    status = NOT_CONNECTED;
    api();
    renderAt("/");
    await waitFor(async () => expect(await navLinks()).toContain("Integraciones"), SLOW);
    cleanup();
    status = { configured: false };
    api();
    renderAt("/");
    await screen.findByRole("heading", { level: 1 }, SLOW);
    await waitFor(() => expect(sent("GET", `${BASE}/status`).length).toBeGreaterThan(0));
    expect(await navLinks()).not.toContain("Integraciones");
  }, 30_000);

  it("sin la función, la página dice que no está configurada", async () => {
    status = { configured: false };
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText(/no está configurada en este servidor/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Conectar con Google" })).toBeNull();
  }, 30_000);
});

describe("integraciones: conexión", () => {
  it("sin conectar explica los permisos y 'Conectar con Google' lleva a la pantalla de Google", async () => {
    status = NOT_CONNECTED;
    api({ [`POST ${BASE}/connect`]: () => ({ url: "https://accounts.google.test/auth?state=abc" }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("Sin conectar", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/crear, modificar y borrar eventos/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Conectar con Google" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://accounts.google.test/auth?state=abc"));
    expect(sent("POST", `${BASE}/connect`)).toHaveLength(1);
    // la nota de cómo funciona va siempre
    expect(screen.getByText(/La copia es de una vía/)).toBeTruthy();
    expect(screen.getByText(/nunca el teléfono ni el correo/)).toBeTruthy();
  }, 30_000);

  it.each(["javascript:alert(1)", "data:text/html,hola", "no es una url"])("rechaza una dirección que no es http(s): %s", async (bad) => {
    status = NOT_CONNECTED;
    api({ [`POST ${BASE}/connect`]: () => ({ url: bad }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar con Google" }, SLOW));
    await waitFor(() => expect(sent("POST", `${BASE}/connect`)).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.getByRole("button", { name: "Conectar con Google" }).hasAttribute("disabled")).toBe(false), SLOW);
    expect(assign).not.toHaveBeenCalled();
  }, 30_000);

  it("conectada: cuenta, estado y botones", async () => {
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("valeria@gmail.com", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Conectado")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sincronizar ahora" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Desconectar" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Conectar con Google" })).toBeNull();
  }, 30_000);

  it("revocada: avisa y ofrece Reconectar (que usa el mismo camino de conexión)", async () => {
    status = connected({ status: "revoked", lastError: "Google revocó el acceso: vuelve a conectar la cuenta" });
    api({ [`POST ${BASE}/connect`]: () => ({ url: "https://accounts.google.test/auth?state=z" }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("Acceso revocado", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/Google revocó el acceso a la cuenta/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sincronizar ahora" })).toBeNull();
    // sin cuenta utilizable, no se piden calendarios
    expect(screen.queryByRole("button", { name: "Cargar mis calendarios" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://accounts.google.test/auth?state=z"));
  }, 30_000);

  it("con error: muestra el texto del servidor, y en inglés lo traduce", async () => {
    status = connected({ status: "error", lastError: "No se pudo leer la conexión guardada: vuelve a conectar la cuenta" });
    api({}, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByRole("heading", { name: "Integrations", level: 1 }, SLOW)).toBeTruthy();
    expect(await screen.findByText("The saved connection couldn't be read: reconnect the account.")).toBeTruthy();
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  }, 30_000);

  it("desconectar pide confirmación y avisa que los eventos copiados se quedan", async () => {
    api({ [`POST ${BASE}/disconnect`]: () => new Response(null, { status: 204 }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    fireEvent.click(await screen.findByRole("button", { name: "Desconectar" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/se quedan en tu calendario de Google/)).toBeTruthy();
    expect(sent("POST", `${BASE}/disconnect`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Desconectar" }));
    await waitFor(() => expect(sent("POST", `${BASE}/disconnect`)).toHaveLength(1));
  }, 30_000);

  it("sincronizar ahora; con 429 explica que espere", async () => {
    let n = 0;
    api({
      [`POST ${BASE}/sync`]: () => {
        n += 1;
        return n === 1
          ? { links: 1, synced: 1, failed: 0 }
          : json({ error: "too_many_requests", reason: "google_sync_rate_limited", message: "Ya se sincronizó hace poco: espera un minuto" }, 429);
      },
    });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    fireEvent.click(await screen.findByRole("button", { name: "Sincronizar ahora" }, SLOW));
    expect(await screen.findByText("Sincronizados 1 vínculo.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sincronizar ahora" }));
    expect(await screen.findByText(/Espera un minuto antes de volver a intentarlo/)).toBeTruthy();
  }, 30_000);
});

describe("integraciones: regreso de Google", () => {
  it("ok: avisa y pide el estado", async () => {
    api();
    renderAt("/integraciones?google=ok");
    await openSection("Google Calendar");
    expect(await screen.findByText(/Cuenta de Google conectada/, {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(sent("GET", `${BASE}/status`).length).toBeGreaterThanOrEqual(1), SLOW);
    // el aviso queda aunque la dirección se limpie (se guarda en la página)
    expect(screen.getByText(/Cuenta de Google conectada/)).toBeTruthy();
  }, 30_000);

  it.each([
    ["denied", /cancelaste el permiso/],
    ["missing_scopes", /deja marcados los dos/],
    ["no_refresh_token", /Quita el acceso de HablaHora/],
    ["expired_state", /venció/],
    ["algo_raro", /No se pudo conectar la cuenta de Google/],
    // propiedades heredadas del objeto no son motivos: caen al texto genérico
    ["constructor", /No se pudo conectar la cuenta de Google/],
    ["toString", /No se pudo conectar la cuenta de Google/],
  ])("error %s: muestra su explicación", async (reason, text) => {
    status = NOT_CONNECTED;
    api();
    renderAt(`/integraciones?google=error&reason=${reason}`);
    await openSection("Google Calendar");
    const alert = await screen.findByRole("alert", {}, SLOW);
    expect(within(alert).getByText(text)).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Cerrar aviso" }));
    expect(screen.queryByRole("alert")).toBeNull();
  }, 30_000);
});

describe("integraciones: recursos y vínculos", () => {
  it("lista los profesionales con su vínculo; los calendarios se piden solo al cargarlos", async () => {
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("Profesionales", {}, SLOW)).toBeTruthy();
    expect(await screen.findByText("Diego")).toBeTruthy();
    expect(screen.getByText("Agenda Camila")).toBeTruthy();
    expect(screen.getByText("Al día")).toBeTruthy();
    expect(sent("GET", `${BASE}/calendars`)).toHaveLength(0);
    await loadCalendars();
    expect(sent("GET", `${BASE}/calendars`)).toHaveLength(1);
    const select = screen.getByLabelText("Calendario de Camila") as HTMLSelectElement;
    expect(select.value).toBe("cal-camila");
    expect(within(select).getByText("Feriados (solo lectura)")).toBeTruthy();
    expect(within(select).getByText("valeria@gmail.com (principal)")).toBeTruthy();
  }, 30_000);

  it("vincular un recurso sin calendario hace PUT con las dos opciones", async () => {
    api({ [`PUT ${BASE}/links/${R2}`]: (b) => ({ ...link({ resourceId: R2, resourceName: "Diego" }), ...b }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    await loadCalendars();
    fireEvent.change(screen.getByLabelText("Calendario de Diego"), { target: { value: "cal-main" } });
    await waitFor(() => expect(sent("PUT", `${BASE}/links/${R2}`)[0]?.body).toEqual({ calendarId: "cal-main", mirror: true, import: true }));
  }, 30_000);

  it("un calendario de solo lectura se vincula sin copiar reservas y no deja marcar la copia", async () => {
    api({ [`PUT ${BASE}/links/${R2}`]: (b) => b });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    await loadCalendars();
    fireEvent.change(screen.getByLabelText("Calendario de Diego"), { target: { value: "cal-feriados" } });
    await waitFor(() => expect(sent("PUT", `${BASE}/links/${R2}`)[0]?.body).toEqual({ calendarId: "cal-feriados", mirror: false, import: true }));
  }, 30_000);

  it("si el vínculo ya es de un calendario de solo lectura, la copia queda desactivada con su explicación", async () => {
    status = connected({ links: [link({ calendarId: "cal-feriados", calendarName: "Feriados", mirror: false })] });
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    await loadCalendars();
    expect(await screen.findByText(/Este calendario es de solo lectura/)).toBeTruthy();
    const mirror = screen.getByLabelText("Copiar las reservas a este calendario") as HTMLInputElement;
    expect(mirror.disabled).toBe(true);
    expect(mirror.checked).toBe(false);
  }, 30_000);

  it("las dos opciones cambian con PATCH", async () => {
    api({ [`PATCH ${BASE}/links/${R1}`]: (b) => ({ ...link(), ...b }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    const mirror = (await screen.findByLabelText("Copiar las reservas a este calendario", {}, SLOW)) as HTMLInputElement;
    expect(mirror.checked).toBe(true);
    fireEvent.click(mirror);
    await waitFor(() => expect(sent("PATCH", `${BASE}/links/${R1}`)[0]?.body).toEqual({ mirror: false }));
    fireEvent.click(screen.getByLabelText("Bloquear en HablaHora las horas ocupadas de este calendario"));
    await waitFor(() => expect(sent("PATCH", `${BASE}/links/${R1}`)[1]?.body).toEqual({ import: false }));
  }, 30_000);

  it("quitar el vínculo pide confirmación y hace DELETE", async () => {
    api({ [`DELETE ${BASE}/links/${R1}`]: () => new Response(null, { status: 204 }) });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    fireEvent.click(await screen.findByRole("button", { name: "Quitar vínculo" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/se quedan en Google/)).toBeTruthy();
    expect(sent("DELETE", `${BASE}/links/${R1}`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Quitar vínculo" }));
    await waitFor(() => expect(sent("DELETE", `${BASE}/links/${R1}`)).toHaveLength(1));
  }, 30_000);

  it("avisa cuando un mismo calendario sirve a varios recursos", async () => {
    status = connected({ links: [link(), link({ resourceId: R2, resourceName: "Diego" })] });
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    const notes = await screen.findAllByText(/vinculado a 2 elementos/, {}, SLOW);
    expect(notes).toHaveLength(2);
  }, 30_000);

  it("un vínculo con error muestra el texto del servidor", async () => {
    status = connected({ links: [link({ status: "error", lastError: "Google rechazó el calendario" })] });
    api();
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("Google rechazó el calendario", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Con error")).toBeTruthy();
  }, 30_000);

  it("el nombre de los recursos sigue el modelo: mesas y habitaciones", async () => {
    status = connected({ links: [] });
    api({}, { model: "table" });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByRole("heading", { name: "Mesas", level: 2 }, SLOW)).toBeTruthy();
    expect(await screen.findByText("Mesa 1")).toBeTruthy();
    cleanup();
    api({}, { model: "stay" });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByRole("heading", { name: "Habitaciones", level: 2 }, SLOW)).toBeTruthy();
    expect(await screen.findByText("Habitación 101")).toBeTruthy();
  }, 30_000);
});

describe("integraciones: staff e inglés", () => {
  it("el staff solo lee: sin botones ni selectores, y no pide calendarios", async () => {
    api({}, { me: ME_STAFF });
    renderAt("/integraciones");
    await openSection("Google Calendar");
    expect(await screen.findByText("valeria@gmail.com", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Agenda Camila")).toBeTruthy();
    for (const name of ["Sincronizar ahora", "Desconectar", "Quitar vínculo", "Cargar mis calendarios", "Conectar con Google"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect((screen.getByLabelText("Copiar las reservas a este calendario") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/Tu rol es staff/)).toBeTruthy();
    expect(sent("GET", `${BASE}/calendars`)).toHaveLength(0);
  }, 30_000);

  it("en inglés", async () => {
    api({}, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt("/integraciones?google=error&reason=missing_scopes");
    await openSection("Google Calendar");
    expect(await screen.findByRole("heading", { name: "Integrations", level: 1 }, SLOW)).toBeTruthy();
    expect(await screen.findByText(/leave both ticked/)).toBeTruthy();
    expect(await screen.findByText("Team members")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText(/Copying is one-way/)).toBeTruthy();
    const nav = await navLinks();
    expect(nav).toContain("Integrations");
  }, 30_000);
});
