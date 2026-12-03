// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, openSection, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const SLOW = { timeout: 8000 };
const IG = "/api/merchant/integrations/instagram";
const GOOGLE = "/api/merchant/integrations/google";
const SITE_A = "00000000-0000-4000-8000-0000000000a1";
const SITE_B = "00000000-0000-4000-8000-0000000000a2";

const site = (over: Record<string, unknown> = {}) => ({
  locationId: SITE_A,
  locationName: "Aurora Centro",
  connected: false,
  status: null,
  username: null,
  lastError: null,
  ...over,
});
const live = (over: Record<string, unknown> = {}) =>
  site({ connected: true, status: "ok", username: "salon.aurora", ...over });

let status: object;
let googleStatus: object;

function api(extra: Record<string, Handler> = {}, opts: { me?: object; handoff?: string } = {}) {
  mockApi({
    "GET /api/me": () => opts.me ?? ME_ADMIN,
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/staff": () => [],
    "GET /api/auth/organization/list": () => [],
    [`GET ${IG}/status`]: () => status,
    [`GET ${GOOGLE}/status`]: () => googleStatus,
    ...extra,
  });
}

const assign = vi.fn();
beforeEach(() => {
  setupBrowser();
  status = { configured: true, sites: [site()] };
  googleStatus = { configured: false };
  assign.mockReset();
  vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const navLinks = async () => within(await screen.findByRole("navigation", { name: /^Men/ })).getAllByRole("link").map((l) => l.textContent);

describe("Instagram: menú y tarjeta", () => {
  it("Integraciones aparece si el servidor tiene Google O Instagram, y no si no tiene ninguno", async () => {
    // solo Instagram
    api();
    renderAt("/");
    await waitFor(async () => expect(await navLinks()).toContain("Integraciones"), SLOW);
    cleanup();
    // solo Google
    status = { configured: false };
    googleStatus = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
    api();
    renderAt("/");
    await waitFor(async () => expect(await navLinks()).toContain("Integraciones"), SLOW);
    cleanup();
    // ninguno
    googleStatus = { configured: false };
    api();
    renderAt("/");
    await screen.findByRole("heading", { level: 1 }, SLOW);
    await waitFor(() => expect(sent("GET", `${IG}/status`).length).toBeGreaterThan(0));
    expect(await navLinks()).not.toContain("Integraciones");
  }, 40_000);

  it("sin Google ni Instagram, la página dice que no está configurada", async () => {
    status = { configured: false };
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText(/no está configurada en este servidor/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("Instagram")).toBeNull();
  }, 30_000);

  it("sin Instagram en el servidor (o si la consulta falla) no hay tarjeta, pero Google sigue", async () => {
    googleStatus = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
    api({ [`GET ${IG}/status`]: () => json({ error: "boom" }, 500) });
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("Google Calendar", {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("Antes de conectar")).toBeNull();
  }, 30_000);

  it("un negocio con un solo sitio ve una sola fila, sin nombre de sitio, y las notas de lo que hay que saber", async () => {
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByRole("button", { name: "Conectar Instagram" }, SLOW)).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.queryByText("Aurora Centro")).toBeNull();
    expect(screen.getByText(/cuenta profesional de Instagram/)).toBeTruthy();
    expect(screen.getByText(/Requisitos de la cuenta: profesional, vinculada a una página de Facebook/)).toBeTruthy();
    expect(screen.getByText(/dentro de las 24 horas/)).toBeTruthy();
    expect(screen.getByText(/pide amablemente que escriba/)).toBeTruthy();
    expect(screen.getByText(/agente del sitio/)).toBeTruthy();
  }, 30_000);

  it("con varios sitios, una fila por sitio con su estado", async () => {
    status = {
      configured: true,
      sites: [live(), site({ locationId: SITE_B, locationName: "Aurora Norte" })],
    };
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("Aurora Centro", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Aurora Norte")).toBeTruthy();
    expect(screen.getByText("@salon.aurora")).toBeTruthy();
    expect(screen.getByText("Conectado")).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Conectar Instagram" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Renovar ahora" })).toBeNull();
  }, 30_000);
});

describe("Instagram: estados", () => {
  it("conectado: muestra @usuario y el aviso de 'Permitir acceso a los mensajes', sin renovar ni vencimiento", async () => {
    status = { configured: true, sites: [live()] };
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("@salon.aurora", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Conectado")).toBeTruthy();
    expect(screen.getAllByText(/Permitir acceso a los mensajes/).length).toBeGreaterThan(0);
    expect(screen.queryByText("Vence pronto")).toBeNull();
    expect(screen.queryByText(/Acceso válido hasta/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Renovar ahora" })).toBeNull();
    expect(screen.getByRole("button", { name: "Desconectar" })).toBeTruthy();
  }, 30_000);

  it("vencido: avisa y ofrece Reconectar (que usa el mismo camino de conexión) y Desconectar", async () => {
    status = { configured: true, sites: [live({ status: "expired" })] };
    api({ [`POST ${IG}/connect`]: () => ({ url: "https://www.facebook.test/dialog/oauth?state=z" }) });
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("Vencido", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/venció\. Vuelve a conectar/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Renovar ahora" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://www.facebook.test/dialog/oauth?state=z"));
    expect(sent("POST", `${IG}/connect`)[0].body).toEqual({ locationId: SITE_A });
    expect(screen.getByRole("button", { name: "Desconectar" })).toBeTruthy();
  }, 30_000);

  it("con error: muestra el texto conocido del servidor, nunca texto crudo", async () => {
    status = { configured: true, sites: [live({ status: "error", lastError: "No se pudo suscribir a los mensajes de la cuenta: vuelve a conectar Instagram" })] };
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("Con error", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("No se pudo suscribir a los mensajes de la cuenta: vuelve a conectar Instagram.")).toBeTruthy();
    expect(screen.getAllByText(/Permitir acceso a los mensajes/).length).toBeGreaterThan(0);
    cleanup();
    status = { configured: true, sites: [live({ status: "error", lastError: "Instagram API 400 (190): texto-crudo" })] };
    api();
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText(/Instagram rechazó el acceso/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(/texto-crudo/)).toBeNull();
  }, 30_000);
});

describe("Instagram: conectar y desconectar", () => {
  it("'Conectar Instagram' pide la dirección con el sitio y navega a ella", async () => {
    status = { configured: true, sites: [site(), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    api({ [`POST ${IG}/connect`]: () => ({ url: "https://www.facebook.test/dialog/oauth?state=abc" }) });
    renderAt("/integraciones");
    await openSection("Instagram");
    const buttons = await screen.findAllByRole("button", { name: "Conectar Instagram" }, SLOW);
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://www.facebook.test/dialog/oauth?state=abc"));
    expect(sent("POST", `${IG}/connect`)[0].body).toEqual({ locationId: SITE_B });
  }, 30_000);

  it.each(["javascript:alert(1)", "data:text/html,hola", "no es una url"])("rechaza una dirección que no es http(s): %s", async (bad) => {
    api({ [`POST ${IG}/connect`]: () => ({ url: bad }) });
    renderAt("/integraciones");
    await openSection("Instagram");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar Instagram" }, SLOW));
    await waitFor(() => expect(sent("POST", `${IG}/connect`)).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.getByRole("button", { name: "Conectar Instagram" }).hasAttribute("disabled")).toBe(false), SLOW);
    expect(assign).not.toHaveBeenCalled();
  }, 30_000);

  it("desconectar pide confirmación y avisa que los mensajes dejan de responderse", async () => {
    status = { configured: true, sites: [live()] };
    api({ [`POST ${IG}/disconnect`]: () => new Response(null, { status: 204 }) });
    renderAt("/integraciones");
    await openSection("Instagram");
    fireEvent.click(await screen.findByRole("button", { name: "Desconectar" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/dejarán de ser respondidos por el agente/)).toBeTruthy();
    expect(sent("POST", `${IG}/disconnect`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Desconectar" }));
    await waitFor(() => expect(sent("POST", `${IG}/disconnect`)).toHaveLength(1), SLOW);
    expect(sent("POST", `${IG}/disconnect`)[0].body).toEqual({ locationId: SITE_A });
    expect(await screen.findByText("Instagram desconectado.")).toBeTruthy();
  }, 30_000);

  it("un error de la API se muestra traducido", async () => {
    status = { configured: true, sites: [live()] };
    api({ [`POST ${IG}/disconnect`]: () => json({ error: "conflict", reason: "instagram_not_connected", message: "x" }, 409) });
    renderAt("/integraciones");
    await openSection("Instagram");
    fireEvent.click(await screen.findByRole("button", { name: "Desconectar" }, SLOW));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Desconectar" }));
    expect(await screen.findByText(/no tiene Instagram conectado/, {}, SLOW)).toBeTruthy();
  }, 30_000);
});

describe("Instagram: regreso del consentimiento", () => {
  it("ok: avisa y pide el estado de nuevo", async () => {
    api();
    renderAt("/integraciones?instagram=ok");
    await openSection("Instagram");
    expect(await screen.findByText(/^Instagram conectado\./, {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(sent("GET", `${IG}/status`).length).toBeGreaterThanOrEqual(1), SLOW);
    expect(screen.getByText(/^Instagram conectado\./)).toBeTruthy();
  }, 30_000);

  it.each([
    ["denied", /cancelaste el permiso/],
    ["no_accounts", /no compartiste ninguna cuenta/],
    ["selection_expired", /elección de cuenta venció/],
    ["account_in_use", /ya está conectada a otro sitio/],
    ["subscribe_failed", /recepción de mensajes/],
    ["expired_state", /venció/],
    ["algo_raro", /No se pudo conectar la cuenta de Instagram/],
    // propiedades heredadas del objeto no son motivos: caen al texto genérico
    ["constructor", /No se pudo conectar la cuenta de Instagram/],
    ["toString", /No se pudo conectar la cuenta de Instagram/],
  ])("error %s: muestra su explicación", async (reason, text) => {
    api();
    renderAt(`/integraciones?instagram=error&reason=${reason}`);
    await openSection("Instagram");
    const alert = await screen.findByRole("alert", {}, SLOW);
    expect(within(alert).getByText(text)).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Cerrar aviso" }));
    expect(screen.queryByText(text)).toBeNull();
  }, 30_000);

  it("el aviso de Google y el de Instagram no se mezclan", async () => {
    googleStatus = { configured: true, connected: false, accountEmail: null, status: null, lastError: null, links: [] };
    api();
    renderAt("/integraciones?instagram=error&reason=denied");
    await openSection("Instagram");
    expect(await screen.findByText(/cancelaste el permiso en Instagram/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(/permiso en Google/)).toBeNull();
  }, 30_000);
});

describe("Instagram: elegir entre varias cuentas", () => {
  const SEL = "sel_abcdefghijklmnop1234";
  const SELECTION = {
    locationId: SITE_A,
    locationName: "Aurora Centro",
    accounts: [
      { id: "17841000000000001", name: "salon.aurora" },
      { id: "17841000000000002", name: "aurora.norte" },
    ],
  };

  it("lista las cuentas, conecta la elegida y limpia la dirección", async () => {
    api({
      [`GET ${IG}/selection/${SEL}`]: () => SELECTION,
      [`POST ${IG}/select`]: () => ({ username: "aurora.norte" }),
    });
    renderAt(`/integraciones?instagram=select&selection=${SEL}`);
    await openSection("Instagram");
    expect(await screen.findByText("Elige la cuenta de Instagram para Aurora Centro", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("@salon.aurora")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Conectar esta cuenta" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByLabelText("@aurora.norte"));
    fireEvent.click(confirm);
    await waitFor(() => expect(sent("POST", `${IG}/select`)).toHaveLength(1), SLOW);
    expect(sent("POST", `${IG}/select`)[0].body).toEqual({ selectionId: SEL, accountId: "17841000000000002" });
    expect(await screen.findByText(/Instagram conectado a @aurora\.norte/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Elige la cuenta de Instagram para Aurora Centro")).toBeNull(), SLOW);
  }, 30_000);

  it("cancelar descarta la selección", async () => {
    api({ [`GET ${IG}/selection/${SEL}`]: () => SELECTION, [`DELETE ${IG}/selection/${SEL}`]: () => new Response(null, { status: 204 }) });
    renderAt(`/integraciones?instagram=select&selection=${SEL}`);
    await openSection("Instagram");
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar" }, SLOW));
    await waitFor(() => expect(sent("DELETE", `${IG}/selection/${SEL}`)).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.queryByText("Elige la cuenta de Instagram para Aurora Centro")).toBeNull(), SLOW);
  }, 30_000);

  it("una selección vencida vuelve con el aviso", async () => {
    api({ [`GET ${IG}/selection/${SEL}`]: () => json({ error: "not_found", reason: "instagram_selection_expired", message: "x" }, 404) });
    renderAt(`/integraciones?instagram=select&selection=${SEL}`);
    await openSection("Instagram");
    expect(await screen.findByText(/elección de cuenta venció/, {}, SLOW)).toBeTruthy();
  }, 30_000);

  it("una cuenta ya conectada a otro sitio avisa y cierra la selección", async () => {
    api({
      [`GET ${IG}/selection/${SEL}`]: () => SELECTION,
      [`POST ${IG}/select`]: () => json({ error: "conflict", reason: "instagram_account_in_use", message: "x" }, 409),
    });
    renderAt(`/integraciones?instagram=select&selection=${SEL}`);
    await openSection("Instagram");
    fireEvent.click(await screen.findByLabelText("@salon.aurora", {}, SLOW));
    fireEvent.click(screen.getByRole("button", { name: "Conectar esta cuenta" }));
    expect(await screen.findByText(/ya está conectada a otro sitio/, {}, SLOW)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Elige la cuenta de Instagram para Aurora Centro")).toBeNull(), SLOW);
  }, 30_000);

  it("el staff no ve la selección", async () => {
    api({ [`GET ${IG}/selection/${SEL}`]: () => SELECTION }, { me: ME_STAFF });
    renderAt(`/integraciones?instagram=select&selection=${SEL}`);
    await openSection("Instagram");
    expect(await screen.findByText(/Tu rol es staff/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("Elige la cuenta de Instagram para Aurora Centro")).toBeNull();
    expect(sent("GET", `${IG}/selection/${SEL}`)).toHaveLength(0);
  }, 30_000);
});

describe("Instagram: staff e inglés", () => {
  it("el staff solo lee: ve el estado pero ningún botón", async () => {
    status = { configured: true, sites: [live()] };
    api({}, { me: ME_STAFF });
    renderAt("/integraciones");
    await openSection("Instagram");
    expect(await screen.findByText("@salon.aurora", {}, SLOW)).toBeTruthy();
    for (const name of ["Conectar Instagram", "Reconectar", "Desconectar", "Conectar esta cuenta"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.getByText(/Tu rol es staff/)).toBeTruthy();
    expect(screen.queryByText(/Requisitos de la cuenta/)).toBeNull();
  }, 30_000);

  it("en inglés", async () => {
    status = { configured: true, sites: [live()] };
    api({}, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt("/integraciones?instagram=error&reason=no_accounts");
    await openSection("Instagram");
    expect(await screen.findByText(/you didn't share any Instagram account/, {}, SLOW)).toBeTruthy();
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Renew now" })).toBeNull();
    expect(screen.getAllByText(/Allow access to messages/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.getByText(/within 24 hours/)).toBeTruthy();
    expect(screen.getByText(/Account requirements: professional, linked to a Facebook Page/)).toBeTruthy();
  }, 30_000);
});

describe("conversaciones: filtro por canal", () => {
  const CONV = (id: string, channel: string, text: string) => ({
    id,
    channel,
    customer: null,
    verifiedEmail: null,
    handoff: false,
    handoffReason: null,
    lastMessage: text,
    lastCustomerMessageAt: null,
    updatedAt: "2026-10-12T16:00:05.000Z",
    bookingsCount: 0,
    location: { id: SITE_A, name: "Aurora Centro" },
  });
  const ALL = [CONV("c1", "web", "desde la web"), CONV("c2", "instagram", "desde instagram"), CONV("c3", "whatsapp", "desde whatsapp")];
  const convApi = () =>
    api({
      "GET /api/merchant/handoff/count": () => ({ count: 0 }),
      "GET /api/merchant/conversations": (_b, url) => {
        const ch = url.searchParams.get("channel");
        return { items: ALL.filter((c) => !ch || c.channel === ch), nextCursor: null };
      },
    });

  it("ofrece Todos/Web/WhatsApp/Instagram/Messenger, filtra por la API y marca el canal de cada fila", async () => {
    convApi();
    renderAt("/conversaciones");
    expect(await screen.findByText("desde instagram", {}, SLOW)).toBeTruthy();
    const select = screen.getByLabelText("Canal") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Todos los canales", "Chat web", "WhatsApp", "Instagram", "Messenger"]);
    // las filas fuera del chat web llevan su canal; las de la web no
    const row = screen.getByText("desde instagram").closest("a")!;
    expect(within(row).getByText("Instagram")).toBeTruthy();
    expect(within(screen.getByText("desde la web").closest("a")!).queryByText("Chat web")).toBeNull();

    fireEvent.change(select, { target: { value: "instagram" } });
    await waitFor(() => expect(screen.queryByText("desde la web")).toBeNull(), SLOW);
    expect(await screen.findByText("desde instagram")).toBeTruthy();
    const last = sent("GET", "/api/merchant/conversations").at(-1)!;
    expect(last.url.searchParams.get("channel")).toBe("instagram");

    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "" } });
    expect(await screen.findByText("desde la web", {}, SLOW)).toBeTruthy();
  }, 30_000);

  it("el canal viene de la dirección, convive con 'Esperan al equipo' y un canal desconocido se ignora", async () => {
    convApi();
    renderAt("/conversaciones?canal=whatsapp");
    expect(await screen.findByText("desde whatsapp", {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("desde instagram")).toBeNull();
    expect((screen.getByLabelText("Canal") as HTMLSelectElement).value).toBe("whatsapp");
    fireEvent.click(screen.getByRole("tab", { name: /Esperan al equipo/ }));
    await waitFor(() => expect(sent("GET", "/api/merchant/conversations").at(-1)!.url.searchParams.get("handoff")).toBe("true"), SLOW);
    expect(sent("GET", "/api/merchant/conversations").at(-1)!.url.searchParams.get("channel")).toBe("whatsapp");
    cleanup();
    convApi();
    renderAt("/conversaciones?canal=telegram");
    expect(await screen.findByText("desde instagram", {}, SLOW)).toBeTruthy();
    expect((screen.getByLabelText("Canal") as HTMLSelectElement).value).toBe("");
  }, 40_000);

  it("en inglés", async () => {
    convApi();
    api({
      "GET /api/merchant/conversations": () => ({ items: [], nextCursor: null }),
      "GET /api/merchant/handoff/count": () => ({ count: 0 }),
    }, { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } });
    renderAt("/conversaciones?canal=instagram");
    expect(await screen.findByText("There are no conversations on this channel.", {}, SLOW)).toBeTruthy();
    expect(screen.getByLabelText("Channel")).toBeTruthy();
  }, 30_000);
});
