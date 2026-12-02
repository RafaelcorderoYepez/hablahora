// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME_ADMIN, mockApi, renderAt, setupBrowser } from "./test-api.js";

const SLOW = { timeout: 8000 };
const M = "/api/merchant/integrations";
const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000a2";

const google = (over: Record<string, unknown> = {}) => ({ configured: true, connected: true, accountEmail: "valeria@gmail.com", status: "ok", lastError: null, links: [], ...over });
const ig = (locationId: string, name: string, over: Record<string, unknown> = {}) => ({ locationId, locationName: name, connected: false, status: null, username: null, lastError: null, ...over });
const msgr = (locationId: string, name: string, over: Record<string, unknown> = {}) => ({ locationId, locationName: name, connected: false, status: null, pageName: null, lastError: null, ...over });
const wa = (locationId: string, name: string, connection: object | null) => ({ locationId, locationName: name, connection, templates: [] });
const waConn = (over: Record<string, unknown> = {}) => ({ mode: "own", status: "ok", displayNumber: "+56 9 1111 2222", verifiedName: null, lastError: null, ...over });

let s: Record<"google" | "instagram" | "messenger" | "whatsapp", object>;

function api(locale?: "en") {
  mockApi({
    "GET /api/me": () => (locale ? { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale } } : ME_ADMIN),
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/staff": () => [],
    "GET /api/auth/organization/list": () => [],
    [`GET ${M}/google/status`]: () => s.google,
    [`GET ${M}/instagram/status`]: () => s.instagram,
    [`GET ${M}/messenger/status`]: () => s.messenger,
    [`GET ${M}/whatsapp/status`]: () => s.whatsapp,
    [`GET ${M}/whatsapp/reminders`]: () => [],
    [`GET ${M}/instagram/selection/abcdefghijklmnop1234`]: () => ({ locationName: "Aurora Centro", accounts: [{ id: "1", name: "aurora" }, { id: "2", name: "norte" }] }),
  });
}

beforeEach(() => {
  setupBrowser();
  s = {
    google: google(),
    instagram: { configured: true, sites: [ig(A, "Aurora Centro", { connected: true, status: "ok", username: "aurora" }), ig(B, "Aurora Norte")] },
    messenger: { configured: true, sites: [msgr(A, "Aurora Centro"), msgr(B, "Aurora Norte")] },
    whatsapp: { configured: true, sites: [wa(A, "Aurora Centro", waConn()), wa(B, "Aurora Norte", waConn())] },
  };
  vi.stubGlobal("location", { ...window.location, assign: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const header = (name: RegExp) => screen.findByRole("button", { name }, SLOW);

describe("Integraciones: acordeón", () => {
  it("todo cerrado por defecto, con un resumen de estado en cada encabezado", async () => {
    api();
    renderAt("/integraciones");
    const google = await header(/^Google Calendar · Conectado \(valeria@gmail.com\)$/);
    const instagram = await header(/^Instagram · 1 de 2 sitios conectados$/);
    const messenger = await header(/^Messenger/);
    const whatsapp = await header(/^WhatsApp · 2 sitios conectados$/);
    expect(messenger.textContent).toContain("Messenger · Sin conectar");
    for (const b of [google, instagram, messenger, whatsapp]) {
      expect(b.tagName).toBe("BUTTON");
      expect(b.getAttribute("aria-expanded")).toBe("false");
      expect(b.getAttribute("aria-controls")).toBeTruthy();
    }
    // nada del detalle está disponible mientras todo está cerrado
    expect(screen.queryAllByRole("region", { name: /^(Google Calendar|Instagram|Messenger|WhatsApp)/ })).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Sincronizar ahora" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Desconectar" })).toBeNull();
    // la introducción sigue arriba
    expect(screen.getByText("Conecta tus herramientas con HablaHora.")).toBeTruthy();
  }, 30_000);

  it("sin nada conectado: 'Sin conectar'", async () => {
    s.google = google({ connected: false, accountEmail: null, status: null });
    s.instagram = { configured: true, sites: [ig(A, "Aurora Centro")] };
    s.whatsapp = { configured: true, sites: [wa(A, "Aurora Centro", null)] };
    api();
    renderAt("/integraciones");
    await header(/^Google Calendar · Sin conectar$/);
    await header(/^Instagram · Sin conectar$/);
    await header(/^WhatsApp · Sin conectar$/);
  }, 30_000);

  it("un sitio con la conexión vencida se resume con su aviso y la sección se abre sola", async () => {
    s.instagram = { configured: true, sites: [ig(A, "Aurora Centro", { connected: true, status: "ok", username: "aurora" }), ig(B, "Aurora Norte", { connected: true, status: "expired", username: "norte" })] };
    s.messenger = { configured: true, sites: [msgr(A, "Aurora Centro", { connected: true, status: "error", pageName: "Aurora" })] };
    s.whatsapp = { configured: true, sites: [wa(A, "Aurora Centro", waConn({ status: "expired" }))] };
    s.google = google({ status: "revoked" });
    api();
    renderAt("/integraciones");
    const instagram = await header(/^Instagram · 1 de 2 sitios conectados · 1 requiere reconectar$/);
    expect(instagram.getAttribute("aria-expanded")).toBe("true");
    const messenger = await header(/^Messenger · Requiere reconectar$/);
    expect(messenger.getAttribute("aria-expanded")).toBe("true");
    expect((await header(/^WhatsApp · Requiere reconectar$/)).getAttribute("aria-expanded")).toBe("true");
    expect((await header(/^Google Calendar · Acceso revocado · requiere reconectar$/)).getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByText("El acceso a Instagram venció. Vuelve a conectar la cuenta para que el agente siga respondiendo.")).toBeTruthy();
  }, 30_000);

  it("se abre y se cierra con el teclado (botón nativo), varias a la vez, y el panel es una región etiquetada", async () => {
    api();
    renderAt("/integraciones");
    const instagram = await header(/^Instagram/);
    const whatsapp = await header(/^WhatsApp/);
    instagram.focus();
    expect(document.activeElement).toBe(instagram);
    // Enter y Espacio sobre un botón nativo activan el clic
    fireEvent.click(instagram);
    expect(instagram.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(whatsapp);
    expect(whatsapp.getAttribute("aria-expanded")).toBe("true");
    expect(instagram.getAttribute("aria-expanded")).toBe("true");
    const region = screen.getAllByRole("region", { name: /^Instagram/ })[0]!;
    expect(region.id).toBe(instagram.getAttribute("aria-controls"));
    expect(region.getAttribute("aria-labelledby")).toBe(instagram.id);
    expect(await screen.findByText("@aurora")).toBeTruthy();
    fireEvent.click(instagram);
    expect(instagram.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: /^Instagram/ })).toBeNull();
    expect(whatsapp.getAttribute("aria-expanded")).toBe("true");
  }, 30_000);

  it.each([
    ["google=ok", /^Google Calendar/],
    ["instagram=ok", /^Instagram/],
    ["instagram=error&reason=generic", /^Instagram/],
    ["messenger=ok", /^Messenger/],
    ["messenger=error&reason=generic", /^Messenger/],
  ])("al volver con ?%s la sección correspondiente queda abierta y las demás cerradas", async (query, name) => {
    s.messenger = { configured: true, sites: [msgr(A, "Aurora Centro")] };
    api();
    renderAt(`/integraciones?${query}`);
    const b = await header(name);
    await waitFor(() => expect(b.getAttribute("aria-expanded")).toBe("true"), SLOW);
    const others = screen.getAllByRole("button", { expanded: true });
    expect(others).toHaveLength(1);
  }, 30_000);

  it("al volver para elegir una cuenta de Instagram, el panel de selección está y la sección abierta", async () => {
    api();
    renderAt("/integraciones?instagram=select&selection=abcdefghijklmnop1234");
    const b = await header(/^Instagram/);
    await waitFor(() => expect(b.getAttribute("aria-expanded")).toBe("true"), SLOW);
    expect(await screen.findByRole("button", { name: "Cancelar" }, SLOW)).toBeTruthy();
  }, 30_000);

  it("en inglés: encabezados y resúmenes", async () => {
    s.instagram = { configured: true, sites: [ig(A, "Aurora Centro", { connected: true, status: "ok", username: "aurora" }), ig(B, "Aurora Norte", { connected: true, status: "error", username: "n" })] };
    s.messenger = { configured: true, sites: [msgr(A, "Aurora Centro"), msgr(B, "Aurora Norte")] };
    api("en");
    renderAt("/integraciones");
    await header(/^Google Calendar · Connected \(valeria@gmail.com\)$/);
    await header(/^Instagram · 1 of 2 sites connected · 1 needs reconnecting$/);
    await header(/^Messenger · Not connected$/);
    await header(/^WhatsApp · 2 sites connected$/);
  }, 30_000);
});
