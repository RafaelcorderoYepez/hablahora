// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MutationCache } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, openSection, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const SLOW = { timeout: 8000 };
const WA = "/api/merchant/integrations/whatsapp";
const SITE_A = "00000000-0000-4000-8000-0000000000a1";
const SITE_B = "00000000-0000-4000-8000-0000000000a2";
const TOKEN = "EAAG" + "x".repeat(40);
const SECRET = "abcdef0123456789abcdef0123456789";

const tpl = (event: string, over: Record<string, unknown> = {}) => ({
  event,
  configured: false,
  templateName: "",
  language: "es",
  enabled: false,
  hoursBefore: 24,
  status: "unchecked",
  statusCheckedAt: null,
  ...over,
});
const templates = (over: Record<string, Record<string, unknown>> = {}) => ["booking_reminder", "booking_confirmed", "booking_cancelled"].map((e) => tpl(e, over[e]));
const site = (over: Record<string, unknown> = {}) => ({ locationId: SITE_A, locationName: "Aurora Centro", connection: null, templates: templates(), ...over });
const conn = (over: Record<string, unknown> = {}) => ({ mode: "own", status: "ok", displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora", lastError: null, ...over });
const live = (over: Record<string, unknown> = {}) => site({ connection: conn(), ...over });
const SETUP = { locationId: SITE_A, displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora", webhookUrl: "https://app.hablahora.cl/api/webhooks/whatsapp/CLAVE-DE-PRUEBA", verifyToken: "TOKEN-DE-VERIFICACION-123" };

let status: object;
let reminders: object[];
const none = { configured: false };

function api(extra: Record<string, Handler> = {}, opts: { me?: object } = {}) {
  mockApi({
    "GET /api/me": () => opts.me ?? ME_ADMIN,
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/staff": () => [],
    "GET /api/auth/organization/list": () => [],
    "GET /api/merchant/integrations/google/status": () => none,
    "GET /api/merchant/integrations/instagram/status": () => none,
    "GET /api/merchant/integrations/messenger/status": () => none,
    [`GET ${WA}/status`]: () => status,
    [`GET ${WA}/reminders`]: () => reminders,
    ...extra,
  });
}
const english = { me: { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } } };

const writeText = vi.fn(async (_: string) => {});
beforeEach(() => {
  setupBrowser();
  status = { configured: true, sites: [site()] };
  reminders = [];
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => cleanup());

const navLinks = async () => within(await screen.findByRole("navigation", { name: /^Men/ })).getAllByRole("link").map((l) => l.textContent);
const fill = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const fillForm = (over: Partial<Record<"id" | "waba" | "token" | "secret", string>> = {}) => {
  fill(/Número de teléfono/, over.id ?? "111111111111");
  fill(/Cuenta de WhatsApp Business/, over.waba ?? "900000000000001");
  fill(/Token de acceso/, over.token ?? TOKEN);
  fill(/App Secret/, over.secret ?? SECRET);
};

describe("WhatsApp: menú y tarjeta", () => {
  it("Integraciones aparece si solo WhatsApp está configurado, y no si no hay nada", async () => {
    api();
    renderAt("/");
    await waitFor(async () => expect(await navLinks()).toContain("Integraciones"), SLOW);
    cleanup();
    status = none;
    api();
    renderAt("/");
    await screen.findByRole("heading", { level: 1 }, SLOW);
    await waitFor(() => expect(sent("GET", `${WA}/status`).length).toBeGreaterThan(0));
    expect(await navLinks()).not.toContain("Integraciones");
  }, 40_000);

  it("sin la función en el servidor, la página lo dice y no hay tarjeta", async () => {
    status = none;
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText(/no está configurada en este servidor/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Conectar WhatsApp" })).toBeNull();
  }, 30_000);

  it("sin conectar: el formulario con sus ayudas y los pasos, sin nombre de sitio si hay uno solo", async () => {
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW)).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.queryByText("Aurora Centro")).toBeNull();
    for (const l of [/Número de teléfono/, /Cuenta de WhatsApp Business/, /Token de acceso/, /App Secret/]) expect(screen.getByLabelText(l)).toBeTruthy();
    expect((screen.getByLabelText(/Token de acceso/) as HTMLInputElement).type).toBe("password");
    expect((screen.getByLabelText(/App Secret/) as HTMLInputElement).type).toBe("password");
    // sin esto el navegador rellena aquí el correo y la contraseña con que se entra a la consola
    for (const l of [/Token de acceso/, /App Secret/]) expect(screen.getByLabelText(l).getAttribute("autocomplete")).toBe("new-password");
    expect(screen.getByText("Cómo conectarlo")).toBeTruthy();
    expect(screen.getByText(/crea una app de tipo Empresa/)).toBeTruthy();
    // todavía no hay plantillas ni avisos: no hay conexión
    expect(screen.queryByText("Plantillas y recordatorios")).toBeNull();
    expect(sent("GET", `${WA}/reminders`)).toHaveLength(0);
  }, 30_000);

  it("con varios sitios, una fila por sitio con su estado", async () => {
    status = { configured: true, sites: [live(), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Aurora Centro", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Aurora Norte")).toBeTruthy();
    expect(screen.getByText("Conectado")).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Conectar WhatsApp" })).toHaveLength(1);
  }, 30_000);
});

describe("WhatsApp: conectar", () => {
  it("no envía nada si los datos no tienen la forma (ids con letras, token corto, secreto con espacios)", async () => {
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW));
    expect((await screen.findAllByText("Solo dígitos (de 5 a 30).")).length).toBe(2);
    expect(screen.getByText(/Pega el token completo/)).toBeTruthy();
    expect(screen.getByText(/Pega el App Secret completo/)).toBeTruthy();
    fillForm({ id: "12ab", token: "corto", secret: "con espacios en el secreto 1234" });
    fireEvent.click(screen.getByRole("button", { name: "Conectar WhatsApp" }));
    expect(screen.getAllByText("Solo dígitos (de 5 a 30).").length).toBeGreaterThan(0);
    expect(sent("PUT", `${WA}/connection/${SITE_A}`)).toHaveLength(0);
  }, 30_000);

  it("envía los datos, vacía los secretos de la pantalla y muestra los datos del webhook", async () => {
    api({
      [`PUT ${WA}/connection/${SITE_A}`]: () => {
        status = { configured: true, sites: [live()] };
        return { locationId: SITE_A, displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora" };
      },
      [`GET ${WA}/connection/${SITE_A}/setup`]: () => SETUP,
    });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW);
    fillForm({ id: " 111111111111 " });
    fireEvent.click(screen.getByRole("button", { name: "Conectar WhatsApp" }));
    await waitFor(() => expect(sent("PUT", `${WA}/connection/${SITE_A}`)).toHaveLength(1), SLOW);
    expect(sent("PUT", `${WA}/connection/${SITE_A}`)[0].body).toEqual({ phoneNumberId: "111111111111", wabaId: "900000000000001", accessToken: TOKEN, appSecret: SECRET });
    expect(await screen.findByText("Conectado", {}, SLOW)).toBeTruthy();
    expect(await screen.findByText(SETUP.webhookUrl, {}, SLOW)).toBeTruthy();
    expect(screen.getByText(SETUP.verifyToken)).toBeTruthy();
    // el formulario ya no está y los secretos que se escribieron no aparecen en ninguna parte
    expect(screen.queryByLabelText(/Token de acceso/)).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(document.body.textContent).not.toContain(SECRET);
  }, 30_000);

  it.each([["éxito", true], ["error", false]])("tras enviar (%s), la caché de mutaciones no retiene el token ni el App Secret", async (_n, ok) => {
    // se captura la caché que crea la aplicación: cada mutación nueva pasa por `build`
    const caches = new Set<MutationCache>();
    const build = MutationCache.prototype.build;
    const spy = vi.spyOn(MutationCache.prototype, "build").mockImplementation(function (this: MutationCache, ...a: Parameters<MutationCache["build"]>) {
      caches.add(this);
      return build.apply(this, a);
    });
    try {
      api({
        [`PUT ${WA}/connection/${SITE_A}`]: () => {
          if (!ok) return json({ error: "x", reason: "whatsapp_invalid_token", message: "x" }, 422);
          status = { configured: true, sites: [live()] };
          return { locationId: SITE_A, displayNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora" };
        },
        [`GET ${WA}/connection/${SITE_A}/setup`]: () => SETUP,
      });
      renderAt("/integraciones");
    await openSection("WhatsApp");
      await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW);
      fillForm();
      fireEvent.click(screen.getByRole("button", { name: "Conectar WhatsApp" }));
      await waitFor(() => expect(sent("PUT", `${WA}/connection/${SITE_A}`)).toHaveLength(1), SLOW);
      if (ok) await screen.findByText("Conectado", {}, SLOW);
      else await screen.findByText(/Meta rechazó el token de acceso/, {}, SLOW);
      await waitFor(() => expect([...caches].flatMap((c) => c.getAll()).filter((m) => m.options.mutationKey === undefined && m.state.status !== "idle").length).toBe(0), SLOW);
      const everything = [...caches].flatMap((c) => c.getAll()).map((m) => JSON.stringify({ v: m.state.variables, d: m.state.data, o: m.options.mutationFn?.toString() }));
      for (const text of everything) {
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(SECRET);
      }
      expect([...caches].flatMap((c) => c.getAll())).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it.each([
    ["whatsapp_invalid_token", 422, /Meta rechazó el token de acceso/],
    ["whatsapp_number_not_found", 422, /no tiene acceso a ese número/],
    ["whatsapp_waba_mismatch", 422, /no pertenece a esa cuenta/],
    ["whatsapp_unavailable", 502, /Meta no responde ahora/],
    ["whatsapp_account_in_use", 409, /ya está conectado/],
    ["whatsapp_encryption_unavailable", 409, /clave de cifrado/],
  ])("el motivo %s se explica con un texto fijo y los datos escritos se conservan para corregir", async (reason, code, text) => {
    api({ [`PUT ${WA}/connection/${SITE_A}`]: () => json({ error: "x", reason, message: "TEXTO-CRUDO-DE-META" }, code as number) });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW);
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Conectar WhatsApp" }));
    const alert = await screen.findByText(text, {}, SLOW);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(screen.queryByText(/TEXTO-CRUDO/)).toBeNull();
    expect((screen.getByLabelText(/Número de teléfono/) as HTMLInputElement).value).toBe("111111111111");
  }, 30_000);
});

describe("WhatsApp: conectado", () => {
  it("muestra el estado, el número y el nombre verificado, sin formulario", async () => {
    status = { configured: true, sites: [live()] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Conectado", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Número: +56 9 1111 2222")).toBeTruthy();
    expect(screen.getByText("Nombre verificado: Salón Aurora")).toBeTruthy();
    expect(screen.queryByLabelText(/Token de acceso/)).toBeNull();
    for (const n of ["Ver datos del webhook", "Regenerar clave del webhook", "Desconectar"]) expect(screen.getByRole("button", { name: n })).toBeTruthy();
    // los datos del webhook no se piden hasta que se abren
    expect(sent("GET", `${WA}/connection/${SITE_A}/setup`)).toHaveLength(0);
  }, 30_000);

  it("'Ver datos del webhook' muestra la URL y el token, con copiar y los pasos para Meta", async () => {
    status = { configured: true, sites: [live()] };
    api({ [`GET ${WA}/connection/${SITE_A}/setup`]: () => SETUP });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Ver datos del webhook" }, SLOW));
    expect(await screen.findByText(SETUP.webhookUrl, {}, SLOW)).toBeTruthy();
    expect(screen.getByText(SETUP.verifyToken)).toBeTruthy();
    expect(screen.getByText("Suscribe el campo messages.")).toBeTruthy();
    expect(screen.getByText(/necesitas un túnel público/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copiar: URL de devolución de llamada" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SETUP.webhookUrl));
    fireEvent.click(screen.getByRole("button", { name: "Copiar: Token de verificación" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SETUP.verifyToken));
    expect(await screen.findAllByText("Copiado.")).toBeTruthy();
    // ocultar los quita de la pantalla
    fireEvent.click(screen.getByRole("button", { name: "Ocultar datos del webhook" }));
    expect(screen.queryByText(SETUP.verifyToken)).toBeNull();
  }, 30_000);

  it("si copiar falla, lo dice", async () => {
    writeText.mockRejectedValueOnce(new Error("denegado"));
    status = { configured: true, sites: [live()] };
    api({ [`GET ${WA}/connection/${SITE_A}/setup`]: () => SETUP });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Ver datos del webhook" }, SLOW));
    await screen.findByText(SETUP.webhookUrl, {}, SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Copiar: URL de devolución de llamada" }));
    expect(await screen.findByText(/No se pudo copiar/)).toBeTruthy();
  }, 30_000);

  it("regenerar la clave pide confirmación, avisa que la URL vieja deja de funcionar y vuelve a cargar los datos", async () => {
    status = { configured: true, sites: [live()] };
    api({
      [`POST ${WA}/connection/${SITE_A}/rotate-webhook`]: () => new Response(null, { status: 204 }),
      // tras regenerar, la pantalla muestra los datos nuevos (la respuesta de regenerar no los trae)
      [`GET ${WA}/connection/${SITE_A}/setup`]: () => ({ ...SETUP, webhookUrl: "https://app.hablahora.cl/api/webhooks/whatsapp/CLAVE-NUEVA" }),
    });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Regenerar clave del webhook" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/dejan de funcionar al instante/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(sent("POST", `${WA}/connection/${SITE_A}/rotate-webhook`)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Regenerar clave del webhook" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Regenerar clave del webhook" }));
    await waitFor(() => expect(sent("POST", `${WA}/connection/${SITE_A}/rotate-webhook`)).toHaveLength(1), SLOW);
    expect(await screen.findByText(/CLAVE-NUEVA/, {}, SLOW)).toBeTruthy();
    expect(sent("GET", `${WA}/connection/${SITE_A}/setup`).length).toBeGreaterThan(0);
  }, 30_000);

  it("desconectar pide confirmación y manda el DELETE", async () => {
    status = { configured: true, sites: [live()] };
    api({
      [`DELETE ${WA}/connection/${SITE_A}`]: () => {
        status = { configured: true, sites: [site()] };
        return new Response(null, { status: 204 });
      },
    });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Desconectar" }, SLOW));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/los recordatorios se apagan/)).toBeTruthy();
    expect(sent("DELETE", `${WA}/connection/${SITE_A}`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Desconectar" }));
    await waitFor(() => expect(sent("DELETE", `${WA}/connection/${SITE_A}`)).toHaveLength(1), SLOW);
    expect(await screen.findByText("WhatsApp desconectado.")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Conectar WhatsApp" }, SLOW)).toBeTruthy();
  }, 30_000);

  it("vencido: texto fijo, y el formulario para volver a conectar", async () => {
    status = { configured: true, sites: [live({ connection: conn({ status: "expired", lastError: "El acceso de WhatsApp venció: vuelve a conectar el número con un token nuevo" }) })] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Vencido", {}, SLOW)).toBeTruthy();
    expect(screen.getByText(/El acceso de WhatsApp venció\. Vuelve a conectar el número/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Volver a conectar" })).toBeTruthy();
    expect(screen.queryByText("Plantillas y recordatorios")).toBeNull();
  }, 30_000);

  it("con error: el texto conocido del servidor y, si no se conoce, uno genérico (nunca texto crudo)", async () => {
    status = { configured: true, sites: [live({ connection: conn({ status: "error", lastError: "WhatsApp rechazó el acceso del número: vuelve a conectar con un token válido" }) })] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("WhatsApp rechazó el acceso del número: vuelve a conectar con un token válido.", {}, SLOW)).toBeTruthy();
    cleanup();
    status = { configured: true, sites: [live({ connection: conn({ status: "error", lastError: "WhatsApp 400 (190): texto-crudo" }) })] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText(/WhatsApp rechazó el acceso del número\. Vuelve a conectarlo/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(/texto-crudo/)).toBeNull();
  }, 30_000);

  it("un sitio con el número de la plataforma solo muestra una nota", async () => {
    status = { configured: true, sites: [live({ connection: conn({ mode: "platform" }) })] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText(/usa el número de la plataforma/, {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ver datos del webhook" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Conectar WhatsApp" })).toBeNull();
    expect(screen.queryByText("Plantillas y recordatorios")).toBeNull();
  }, 30_000);
});

describe("WhatsApp: plantillas y recordatorios", () => {
  const withTemplates = () =>
    live({
      templates: templates({
        booking_reminder: { configured: true, templateName: "recordatorio_cita", language: "es_CL", enabled: true, hoursBefore: 12, status: "approved" },
        booking_confirmed: { configured: true, templateName: "confirmacion", status: "pending" },
        booking_cancelled: { configured: true, templateName: "cancelacion", status: "not_found" },
      }),
    });

  it("tres filas con interruptor, nombre, idioma, horas (solo el recordatorio) y el estado de cada una", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Plantillas y recordatorios", {}, SLOW)).toBeTruthy();
    for (const n of ["Recordatorio de cita", "Confirmación de reserva", "Aviso de cancelación"]) expect(screen.getByText(n)).toBeTruthy();
    expect(screen.getByText("Aprobada")).toBeTruthy();
    expect(screen.getByText("Pendiente")).toBeTruthy();
    expect(screen.getByText("No encontrada")).toBeTruthy();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    expect(screen.getAllByLabelText("Nombre de la plantilla").map((i) => (i as HTMLInputElement).value)).toEqual(["recordatorio_cita", "confirmacion", "cancelacion"]);
    expect(screen.getAllByLabelText("Horas antes")).toHaveLength(1);
    expect((screen.getByLabelText("Horas antes") as HTMLInputElement).value).toBe("12");
    expect((screen.getAllByLabelText("Idioma")[0] as HTMLSelectElement).value).toBe("es_CL");
    expect(screen.getByText(/Meta cobra cada mensaje por plantilla/)).toBeTruthy();
    expect(screen.getByText(/aceptaron recibir mensajes o que ya escribieron/)).toBeTruthy();
    expect(screen.getByText(/BAJA/, { selector: "li" })).toBeTruthy();
    expect(screen.getByText(/entre las 08:00 y las 21:00/)).toBeTruthy();
    expect(screen.getByText(/categoría Utilidad/)).toBeTruthy();
  }, 30_000);

  it("guarda un evento con sus valores (interruptor, nombre, idioma, horas)", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api({ [`PUT ${WA}/templates/${SITE_A}`]: () => templates() });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByText("Plantillas y recordatorios", {}, SLOW);
    const rows = screen.getAllByRole("listitem").filter((li) => within(li).queryByText("Recordatorio de cita"));
    const row = within(rows[rows.length - 1]);
    fireEvent.click(row.getByRole("switch"));
    fireEvent.change(row.getByLabelText("Nombre de la plantilla"), { target: { value: "recordatorio_nuevo" } });
    fireEvent.change(row.getByLabelText("Idioma"), { target: { value: "es_MX" } });
    fireEvent.change(row.getByLabelText("Horas antes"), { target: { value: "48" } });
    fireEvent.click(row.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PUT", `${WA}/templates/${SITE_A}`)).toHaveLength(1), SLOW);
    expect(sent("PUT", `${WA}/templates/${SITE_A}`)[0].body).toEqual({ event: "booking_reminder", templateName: "recordatorio_nuevo", language: "es_MX", enabled: false, hoursBefore: 48 });
    expect(await screen.findByText("Guardado.")).toBeTruthy();
  }, 30_000);

  it("no guarda un nombre inválido, un evento activado sin nombre ni horas fuera de rango", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api({ [`PUT ${WA}/templates/${SITE_A}`]: () => templates() });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByText("Plantillas y recordatorios", {}, SLOW);
    const names = screen.getAllByLabelText("Nombre de la plantilla");
    fireEvent.change(names[1], { target: { value: "Con Mayúsculas" } });
    const saves = screen.getAllByRole("button", { name: "Guardar" });
    fireEvent.click(saves[1]);
    expect(await screen.findByText("Usa solo minúsculas, números y guion bajo.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Horas antes"), { target: { value: "200" } });
    fireEvent.click(saves[0]);
    expect(await screen.findByText("Un número entero de 1 a 168.")).toBeTruthy();
    expect(sent("PUT", `${WA}/templates/${SITE_A}`)).toHaveLength(0);
  }, 30_000);

  it("activar sin conexión o con un motivo de la API se explica con su texto fijo", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api({ [`PUT ${WA}/templates/${SITE_A}`]: () => json({ error: "conflict", reason: "whatsapp_not_connected", message: "x" }, 409) });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByText("Plantillas y recordatorios", {}, SLOW);
    fireEvent.click(screen.getAllByRole("button", { name: "Guardar" })[0]);
    expect(await screen.findByText(/no tiene WhatsApp propio conectado/, {}, SLOW)).toBeTruthy();
  }, 30_000);

  it("'Verificar plantillas ahora' consulta a Meta y refresca los estados; el límite se explica", async () => {
    status = { configured: true, sites: [withTemplates()] };
    let calls = 0;
    api({
      [`POST ${WA}/templates/${SITE_A}/check`]: () => {
        if (calls++ === 0) {
          status = { configured: true, sites: [live({ templates: templates({ booking_confirmed: { configured: true, templateName: "confirmacion", status: "approved" } }) })] };
          return templates();
        }
        return json({ error: "too_many_requests", reason: "whatsapp_check_rate_limited", message: "x" }, 429);
      },
    });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    fireEvent.click(await screen.findByRole("button", { name: "Verificar plantillas ahora" }, SLOW));
    await waitFor(() => expect(sent("POST", `${WA}/templates/${SITE_A}/check`)).toHaveLength(1), SLOW);
    expect(await screen.findByText("Plantillas verificadas.")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("Aprobada")).toHaveLength(1), SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Verificar plantillas ahora" }));
    expect(await screen.findByText(/Espera unos 30 segundos/, {}, SLOW)).toBeTruthy();
  }, 30_000);

  it("el texto sugerido de cada plantilla, con el orden de parámetros y botón de copiar", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    await screen.findByText("Plantillas y recordatorios", {}, SLOW);
    expect(screen.getByText(/Hola \{\{1\}\}, te recordamos tu cita de \{\{2\}\} el \{\{3\}\} a las \{\{4\}\} en \{\{5\}\}/)).toBeTruthy();
    expect(screen.getByText(/tu reserva de \{\{2\}\} quedó confirmada/)).toBeTruthy();
    expect(screen.getByText(/fue cancelada/)).toBeTruthy();
    expect(screen.getAllByText("Parámetros, en este orden: {{1}} cliente, {{2}} servicio, {{3}} fecha, {{4}} hora, {{5}} sitio.")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Copiar: Confirmación de reserva" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("quedó confirmada para el {{3}} a las {{4}} en {{5}}")));
  }, 30_000);

  it("avisos recientes: evento, estado, cita en hora local, fecha y motivo fijo, sin datos del cliente", async () => {
    status = { configured: true, sites: [withTemplates()] };
    reminders = [
      { id: "r1", locationId: SITE_A, event: "booking_reminder", state: "delivered", bookingStart: "2026-10-15T10:30", createdAt: "2026-10-14T12:00:00Z", reason: null },
      { id: "r2", locationId: SITE_A, event: "booking_confirmed", state: "skipped", bookingStart: "2026-10-16T09:00", createdAt: "2026-10-14T13:00:00Z", reason: "no_consent" },
      { id: "r3", locationId: SITE_A, event: "booking_cancelled", state: "failed", bookingStart: null, createdAt: "2026-10-14T14:00:00Z", reason: "algo-raro-de-meta" },
    ];
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    const section = within(await screen.findByRole("region", { name: "Avisos recientes" }, SLOW));
    expect(await section.findByText("Entregado")).toBeTruthy();
    expect(section.getByText("Omitido")).toBeTruthy();
    expect(section.getByText("Falló")).toBeTruthy();
    expect(section.getByText("Cita: 15 oct 10:30")).toBeTruthy();
    expect(section.getByText("Cita: 16 oct 09:00")).toBeTruthy();
    expect(section.getByText("El cliente no aceptó recibir mensajes")).toBeTruthy();
    expect(section.getByText("No se pudo enviar")).toBeTruthy();
    expect(section.queryByText(/algo-raro/)).toBeNull();
    expect(sent("GET", `${WA}/reminders`)[0].url.searchParams.get("limit")).toBe("20");
  }, 30_000);

  it("sin avisos, lo dice", async () => {
    status = { configured: true, sites: [withTemplates()] };
    api();
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Aún no hay avisos.", {}, SLOW)).toBeTruthy();
  }, 30_000);
});

describe("WhatsApp: el equipo solo lee", () => {
  it("staff ve el estado y las plantillas, pero ningún formulario, secreto ni botón que escriba", async () => {
    status = { configured: true, sites: [live({ templates: templates({ booking_reminder: { configured: true, templateName: "recordatorio_cita", enabled: true, status: "approved" } }) }), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    reminders = [{ id: "r1", locationId: SITE_A, event: "booking_reminder", state: "sent", bookingStart: "2026-10-15T10:30", createdAt: "2026-10-14T12:00:00Z", reason: null }];
    api({}, { me: ME_STAFF });
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Conectado", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Sin conectar")).toBeTruthy();
    expect(screen.getByText("Plantillas y recordatorios")).toBeTruthy();
    expect(await screen.findByText("Enviado", {}, SLOW)).toBeTruthy();
    for (const n of [/Conectar WhatsApp/, /Volver a conectar/, /Ver datos del webhook/, /Regenerar clave/, /Desconectar/, /Guardar/, /Verificar plantillas/]) expect(screen.queryByRole("button", { name: n })).toBeNull();
    expect(screen.queryByLabelText(/Token de acceso/)).toBeNull();
    expect(screen.queryByLabelText(/App Secret/)).toBeNull();
    for (const sw of screen.getAllByRole("switch")) expect(sw.hasAttribute("disabled") || sw.getAttribute("data-disabled") !== null).toBe(true);
    expect((screen.getAllByLabelText("Nombre de la plantilla")[0] as HTMLInputElement).disabled).toBe(true);
    expect(sent("GET", `${WA}/connection/${SITE_A}/setup`)).toHaveLength(0);
  }, 30_000);
});

describe("WhatsApp: inglés", () => {
  it("la tarjeta, los estados, los errores y los textos sugeridos salen en inglés", async () => {
    status = { configured: true, sites: [live({ templates: templates({ booking_reminder: { configured: true, templateName: "reminder", status: "approved" } }) }), site({ locationId: SITE_B, locationName: "Aurora Norte" })] };
    reminders = [{ id: "r1", locationId: SITE_A, event: "booking_confirmed", state: "skipped", bookingStart: "2026-10-15T10:30", createdAt: "2026-10-14T12:00:00Z", reason: "no_consent" }];
    api({ [`PUT ${WA}/connection/${SITE_B}`]: () => json({ error: "x", reason: "whatsapp_waba_mismatch", message: "x" }, 422) }, english);
    renderAt("/integraciones");
    await openSection("WhatsApp");
    expect(await screen.findByText("Templates and reminders", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Not connected")).toBeTruthy();
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.getByText("Appointment reminder")).toBeTruthy();
    expect(screen.getByText(/Hi \{\{1\}\}, a reminder of your \{\{2\}\} appointment/)).toBeTruthy();
    expect(screen.getAllByText("Parameters, in this order: {{1}} customer, {{2}} service, {{3}} date, {{4}} time, {{5}} site.")).toHaveLength(3);
    expect(await screen.findByText("The customer didn't agree to receive messages", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Appointment: Oct 15 10:30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    expect((await screen.findAllByText("Digits only (5 to 30).")).length).toBe(2);
    fireEvent.change(screen.getByLabelText(/Phone number/), { target: { value: "111111111111" } });
    fireEvent.change(screen.getByLabelText(/WhatsApp Business account/), { target: { value: "900000000000001" } });
    fireEvent.change(screen.getByLabelText(/Access token/), { target: { value: TOKEN } });
    fireEvent.change(screen.getByLabelText(/App Secret/), { target: { value: SECRET } });
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    expect(await screen.findByText(/doesn't belong to that WhatsApp Business account/, {}, SLOW)).toBeTruthy();
  }, 30_000);
});
