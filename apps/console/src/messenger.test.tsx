// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, openSection, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const SLOW = { timeout: 8000 };
const MSGR = "/api/merchant/integrations/messenger";
const IG = "/api/merchant/integrations/instagram";
const GOOGLE = "/api/merchant/integrations/google";
const SITE_A = "00000000-0000-4000-8000-0000000000a1";
const SITE_B = "00000000-0000-4000-8000-0000000000a2";
const SEL = "abcdefghijklmnopqrstuvwxyz012345";

const site = (over: Record<string, unknown> = {}) => ({ locationId: SITE_A, locationName: "Aurora Centro", connected: false, status: null, pageName: null, lastError: null, ...over });
const live = (over: Record<string, unknown> = {}) => site({ connected: true, status: "ok", pageName: "Salón Aurora", ...over });
const SELECTION = {
  locationId: SITE_A,
  locationName: "Aurora Centro",
  pages: [
    { id: "100000000000001", name: "Salón Aurora" },
    { id: "100000000000002", name: "Aurora Norte" },
  ],
};

let status: object;
let igStatus: object;
let googleStatus: object;

function api(extra: Record<string, Handler> = {}, opts: { me?: object } = {}) {
  mockApi({
    "GET /api/me": () => opts.me ?? ME_ADMIN,
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/staff": () => [],
    "GET /api/auth/organization/list": () => [],
    [`GET ${MSGR}/status`]: () => status,
    [`GET ${IG}/status`]: () => igStatus,
    [`GET ${GOOGLE}/status`]: () => googleStatus,
    ...extra,
  });
}

const assign = vi.fn();
beforeEach(() => {
  setupBrowser();
  status = { configured: true, sites: [site()] };
  igStatus = { configured: false };
  googleStatus = { configured: false };
  assign.mockReset();
  vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const navLinks = async () => within(await screen.findByRole("navigation", { name: /^Men/ })).getAllByRole("link").map((l) => l.textContent);

describe("Messenger: menú y tarjeta", () => {
  it("Integraciones aparece si el servidor tiene Messenger (aunque no tenga Google ni Instagram), y no si no tiene nada", async () => {
    api();
    renderAt("/");
    await waitFor(async () => expect(await navLinks()).toContain("Integraciones"), SLOW);
    cleanup();
    status = { configured: false };
    api();
    renderAt("/");
    await screen.findByRole("heading", { level: 1 }, SLOW);
    await waitFor(() => expect(sent("GET", `${MSGR}/status`).length).toBeGreaterThan(0));
    expect(await navLinks()).not.toContain("Integraciones");
  }, 40_000);

  it("sin nada configurado, la página dice que no está configurada y no hay tarjeta", async () => {
    status = { configured: false };
    api();
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText(/no está configurada en este servidor/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("Messenger")).toBeNull();
  }, 30_000);

  it("si la consulta falla no hay tarjeta, pero Google sigue", async () => {
    googleStatus = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
    api({ [`GET ${MSGR}/status`]: () => json({ error: "boom" }, 500) });
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText("Google Calendar", {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("Antes de conectar")).toBeNull();
  }, 30_000);

  it("un negocio con un solo sitio ve una sola fila, sin nombre de sitio, y las notas de lo que hay que saber", async () => {
    api();
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByRole("button", { name: "Conectar con Facebook" }, SLOW)).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.queryByText("Aurora Centro")).toBeNull();
    expect(screen.getByText(/administrador de una página de Facebook/)).toBeTruthy();
    expect(screen.getByText(/dentro de las 24 horas/)).toBeTruthy();
    expect(screen.getByText(/pide amablemente que escriba/)).toBeTruthy();
    expect(screen.getByText(/eliges cuál conectar/)).toBeTruthy();
  }, 30_000);

  it("con varios sitios, una fila por sitio con su estado y su página", async () => {
    status = { configured: true, sites: [live(), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    api();
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText("Aurora Centro", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Aurora Norte")).toBeTruthy();
    expect(screen.getByText("Página: Salón Aurora")).toBeTruthy();
    expect(screen.getByText("Conectado")).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Conectar con Facebook" })).toHaveLength(1);
    // el sitio conectado ofrece reconectar (cambiar de página) y desconectar
    expect(screen.getAllByRole("button", { name: "Reconectar" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Desconectar" })).toHaveLength(1);
  }, 30_000);
});

describe("Messenger: estados", () => {
  it("vencido: avisa y ofrece Reconectar y Desconectar", async () => {
    status = { configured: true, sites: [live({ status: "expired" })] };
    api({ [`POST ${MSGR}/connect`]: () => ({ url: "https://www.facebook.com/v23.0/dialog/oauth?state=z" }) });
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText("Vencido", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/rechazó el acceso de la página\. Vuelve a conectarla/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://www.facebook.com/v23.0/dialog/oauth?state=z"));
    expect(sent("POST", `${MSGR}/connect`)[0].body).toEqual({ locationId: SITE_A });
    expect(screen.getByRole("button", { name: "Desconectar" })).toBeTruthy();
  }, 30_000);

  it("con error: muestra el texto conocido del servidor, nunca texto crudo", async () => {
    status = { configured: true, sites: [live({ status: "error", lastError: "No se pudo suscribir a los mensajes de la página: vuelve a conectar Messenger" })] };
    api();
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText("Con error", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("No se pudo suscribir a los mensajes de la página: vuelve a conectar Messenger.")).toBeTruthy();
    cleanup();
    status = { configured: true, sites: [live({ status: "error", lastError: "Messenger API 400 (190): texto-crudo" })] };
    api();
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText(/Facebook rechazó el acceso de la página\. Vuelve a conectarla\./, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(/texto-crudo/)).toBeNull();
  }, 30_000);
});

describe("Messenger: conectar y desconectar", () => {
  it("'Conectar con Facebook' pide la dirección con el sitio y navega a ella", async () => {
    status = { configured: true, sites: [site(), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    api({ [`POST ${MSGR}/connect`]: () => ({ url: "https://www.facebook.com/v23.0/dialog/oauth?state=abc" }) });
    renderAt("/integraciones");
    await openSection("Messenger");
    const buttons = await screen.findAllByRole("button", { name: "Conectar con Facebook" }, SLOW);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://www.facebook.com/v23.0/dialog/oauth?state=abc"));
    expect(sent("POST", `${MSGR}/connect`)[0].body).toEqual({ locationId: SITE_B });
  }, 30_000);

  it.each(["javascript:alert(1)", "data:text/html,hola", "no es una url", "http://evil.example/x", "https://evil.com/dialog", "http://www.facebook.com/dialog", "https://www.facebook.com.evil.com/x", "https://user@www.facebook.com/x"])("rechaza una dirección que no es el diálogo de Facebook: %s", async (bad) => {
    api({ [`POST ${MSGR}/connect`]: () => ({ url: bad }) });
    renderAt("/integraciones");
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar con Facebook" }, SLOW));
    await waitFor(() => expect(sent("POST", `${MSGR}/connect`)).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.getByRole("button", { name: "Conectar con Facebook" }).hasAttribute("disabled")).toBe(false), SLOW);
    expect(assign).not.toHaveBeenCalled();
  }, 30_000);

  it("acepta el Facebook falso local (desarrollo y e2e)", async () => {
    api({ [`POST ${MSGR}/connect`]: () => ({ url: "http://127.0.0.1:4325/v23.0/dialog/oauth?state=q" }) });
    renderAt("/integraciones");
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar con Facebook" }, SLOW));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("http://127.0.0.1:4325/v23.0/dialog/oauth?state=q"), SLOW);
  }, 30_000);

  it("desconectar pide confirmación y avisa que los mensajes dejan de responderse", async () => {
    status = { configured: true, sites: [live()] };
    api({ [`POST ${MSGR}/disconnect`]: () => new Response(null, { status: 204 }) });
    renderAt("/integraciones");
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("button", { name: "Desconectar" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/dejarán de ser respondidos por el agente/)).toBeTruthy();
    expect(sent("POST", `${MSGR}/disconnect`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Desconectar" }));
    await waitFor(() => expect(sent("POST", `${MSGR}/disconnect`)).toHaveLength(1), SLOW);
    expect(sent("POST", `${MSGR}/disconnect`)[0].body).toEqual({ locationId: SITE_A });
    expect(await screen.findByText("Messenger desconectado.")).toBeTruthy();
  }, 30_000);

  it("un error de la API se muestra traducido", async () => {
    api({ [`POST ${MSGR}/connect`]: () => json({ error: "conflict", reason: "messenger_not_configured", message: "x" }, 409) });
    renderAt("/integraciones");
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar con Facebook" }, SLOW));
    expect(await screen.findByText(/conexión con Messenger no está activada/, {}, SLOW)).toBeTruthy();
  }, 30_000);
});

describe("Messenger: elegir página", () => {
  it("lista las páginas, conecta la elegida con su id y la selección, y limpia la dirección", async () => {
    api({
      [`GET ${MSGR}/selection/${SEL}`]: () => SELECTION,
      [`POST ${MSGR}/select`]: () => ({ pageName: "Aurora Norte" }),
    });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    expect(await screen.findByRole("heading", { name: "Elige la página de Facebook para Aurora Centro" }, SLOW)).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Conectar esta página" });
    // sin elegir no se puede conectar
    expect(confirm.hasAttribute("disabled")).toBe(true);
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(["100000000000001", "100000000000002"]);
    fireEvent.click(screen.getByRole("radio", { name: "Aurora Norte" }));
    fireEvent.click(confirm);
    await waitFor(() => expect(sent("POST", `${MSGR}/select`)).toHaveLength(1), SLOW);
    expect(sent("POST", `${MSGR}/select`)[0].body).toEqual({ selectionId: SEL, pageId: "100000000000002" });
    expect(await screen.findByText(/Messenger conectado a la página Aurora Norte/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull(), SLOW);
    // vuelve a pedir el estado
    await waitFor(() => expect(sent("GET", `${MSGR}/status`).length).toBeGreaterThanOrEqual(2), SLOW);
  }, 30_000);

  it("cancelar descarta la selección y cierra el panel sin conectar nada", async () => {
    api({ [`GET ${MSGR}/selection/${SEL}`]: () => SELECTION, [`DELETE ${MSGR}/selection/${SEL}`]: () => new Response(null, { status: 204 }) });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar" }, SLOW));
    await waitFor(() => expect(sent("DELETE", `${MSGR}/selection/${SEL}`)).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull(), SLOW);
    expect(sent("POST", `${MSGR}/select`)).toHaveLength(0);
  }, 30_000);

  it("una selección vencida o ajena (404) vuelve a la página con el aviso de que venció", async () => {
    api({ [`GET ${MSGR}/selection/${SEL}`]: () => json({ error: "not_found", reason: "messenger_selection_expired", message: "x" }, 404) });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    expect(await screen.findByText(/La elección de página venció/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull();
  }, 30_000);

  it("si al elegir la página ya está en uso, avisa y cierra el panel", async () => {
    api({
      [`GET ${MSGR}/selection/${SEL}`]: () => SELECTION,
      [`POST ${MSGR}/select`]: () => json({ error: "conflict", reason: "messenger_account_in_use", message: "x" }, 409),
    });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    fireEvent.click(await screen.findByRole("radio", { name: "Salón Aurora" }, SLOW));
    fireEvent.click(screen.getByRole("button", { name: "Conectar esta página" }));
    expect(await screen.findByText(/ya está conectada a otro sitio/, {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull(), SLOW);
  }, 30_000);

  it("el staff no ve el panel ni pide la selección", async () => {
    api({ [`GET ${MSGR}/selection/${SEL}`]: () => SELECTION }, { me: ME_STAFF });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    await screen.findByText("Sin conectar", {}, SLOW);
    expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull();
    expect(sent("GET", `${MSGR}/selection/${SEL}`)).toHaveLength(0);
  }, 30_000);

  it("un id de selección mal formado se descarta: no hay panel ni se pide", async () => {
    api({ [`GET ${MSGR}/selection/corto`]: () => SELECTION });
    renderAt("/integraciones?messenger=select&selection=corto");
    await openSection("Messenger");
    await screen.findByText("Sin conectar", {}, SLOW);
    expect(screen.queryByRole("heading", { name: /Elige la página/ })).toBeNull();
    expect(sent("GET", `${MSGR}/selection/corto`)).toHaveLength(0);
  }, 30_000);
});

describe("Messenger: regreso del consentimiento", () => {
  it("ok: avisa y pide el estado de nuevo", async () => {
    api();
    renderAt("/integraciones?messenger=ok");
    await openSection("Messenger");
    expect(await screen.findByText(/Messenger conectado\. Escríbele/, {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(sent("GET", `${MSGR}/status`).length).toBeGreaterThanOrEqual(1), SLOW);
  }, 30_000);

  it.each([
    ["denied", /cancelaste el permiso en Facebook/],
    ["no_pages", /no autorizaste ninguna página/],
    ["account_in_use", /ya está conectada a otro sitio/],
    ["subscribe_failed", /recepción de mensajes/],
    ["selection_expired", /elección de página venció/],
    ["expired_state", /venció/],
    ["algo_raro", /No se pudo conectar la página de Facebook/],
    // propiedades heredadas del objeto no son motivos: caen al texto genérico
    ["constructor", /No se pudo conectar la página de Facebook/],
    ["toString", /No se pudo conectar la página de Facebook/],
  ])("error %s: muestra su explicación", async (reason, text) => {
    api();
    renderAt(`/integraciones?messenger=error&reason=${reason}`);
    await openSection("Messenger");
    const alert = await screen.findByRole("alert", {}, SLOW);
    expect(within(alert).getByText(text)).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Cerrar aviso" }));
    expect(screen.queryByRole("alert")).toBeNull();
  }, 30_000);

  it("el aviso de Messenger no se mezcla con el de Instagram ni el de Google", async () => {
    igStatus = { configured: true, sites: [] };
    googleStatus = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
    api();
    renderAt("/integraciones?messenger=error&reason=denied");
    await openSection("Messenger");
    expect(await screen.findByText(/cancelaste el permiso en Facebook/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(/permiso en Instagram/)).toBeNull();
    expect(screen.queryByText(/permiso en Google/)).toBeNull();
  }, 30_000);
});

describe("Messenger: staff e inglés", () => {
  it("el staff solo lee: ve el estado pero ningún botón", async () => {
    status = { configured: true, sites: [live({ status: "expired" })] };
    api({}, { me: ME_STAFF });
    renderAt("/integraciones");
    await openSection("Messenger");
    expect(await screen.findByText("Página: Salón Aurora", {}, SLOW)).toBeTruthy();
    for (const name of ["Conectar con Facebook", "Reconectar", "Desconectar", "Conectar esta página"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByText(/Tu rol es staff/)).toBeTruthy();
  }, 30_000);

  it("en inglés", async () => {
    status = { configured: true, sites: [live()] };
    api({ [`GET ${MSGR}/selection/${SEL}`]: () => SELECTION }, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt(`/integraciones?messenger=select&selection=${SEL}`);
    await openSection("Messenger");
    expect(await screen.findByRole("heading", { name: "Choose the Facebook Page for Aurora Centro" }, SLOW)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect this Page" })).toBeTruthy();
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.getByText("Page: Salón Aurora")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.getByText(/within 24 hours/)).toBeTruthy();
    cleanup();
    api({}, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt("/integraciones?messenger=error&reason=no_pages");
    await openSection("Messenger");
    expect(await screen.findByText(/you didn't authorize any Page/, {}, SLOW)).toBeTruthy();
  }, 40_000);
});
