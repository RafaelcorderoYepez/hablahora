// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler, ONE_SITE } from "./test-api.js";

// ---------- datos de ejemplo (Salón Aurora) ----------

const BUSINESS = {
  name: "Salón Aurora",
  locationName: "Brickell",
  address: "1250 Brickell Ave",
  timezone: "America/New_York",
  country: "US",
  currency: "USD",
  defaultLocale: "es",
  agentTone: "warm",
  agentInstructions: "Estacionamiento en el edificio.",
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
  { id: "s-valeria", name: "Valeria", active: true, serviceIds: ["svc-corte"], locationIds: [ONE_SITE.items[0].id], schedule: null },
  {
    id: "s-diego",
    name: "Diego",
    active: true,
    serviceIds: ["svc-hombre"],
    locationIds: [ONE_SITE.items[0].id],
    schedule: [4, 5, 6].map((weekday) => ({ weekday, start: "12:00", end: "19:00" })),
  },
];
const SERVICES = [
  {
    id: "svc-corte",
    name: "Corte de mujer",
    description: "Con lavado.",
    nameEn: "Women's haircut",
    descriptionEn: null,
    durationMin: 60,
    bufferAfterMin: 0,
    durationRules: [],
    price: 5500,
    active: true,
    staffIds: ["s-valeria"],
  },
  {
    id: "svc-hombre",
    name: "Corte de hombre",
    description: null,
    nameEn: null,
    descriptionEn: null,
    durationMin: 30,
    bufferAfterMin: 0,
    durationRules: [],
    price: 3000,
    active: true,
    staffIds: [],
  },
];
const HOURS = { schedule: [2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: "09:00", end: "19:00" })) };
const POLICIES = { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 240, autoConfirm: true, maxPartySize: null, pacingMaxCovers: null };
const READY = {
  ready: true,
  checks: ["services", "hours", "web_chat_slug"].map((key) => ({ key, ok: true, required: true })),
};

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => READY,
    "GET /api/merchant/business": () => BUSINESS,
    "GET /api/merchant/services": () => SERVICES,
    "GET /api/merchant/staff": () => STAFF,
    "GET /api/merchant/hours": () => HOURS,
    "GET /api/merchant/closures": () => [],
    "GET /api/merchant/policies": () => POLICIES,
    "GET /api/merchant/web-chat": () => ({
      slug: "salon-aurora",
      enabled: true,
      publicUrl: "http://localhost:5173/salon-aurora",
      embedScriptUrl: "http://localhost:5173/embed.js",
    }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("negocio", () => {
  it("valida la zona horaria y guarda", async () => {
    api({ "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }) });
    renderAt("/negocio");
    const name = (await screen.findByLabelText("Nombre del negocio")) as HTMLInputElement;
    expect(name.value).toBe("Salón Aurora");

    fireEvent.change(screen.getByLabelText("Zona horaria"), { target: { value: "Marte/Olympus" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(/Elige una zona de la lista/)).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/business")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Zona horaria"), { target: { value: "America/Chicago" } });
    fireEvent.change(name, { target: { value: "Aurora Studio" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Guardado.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({
      name: "Aurora Studio",
      locationName: "Brickell",
      address: "1250 Brickell Ave",
      timezone: "America/Chicago",
      defaultLocale: "es",
    });
  });

  it("la ficha del sitio muestra sus valores y guarda solo lo que cambió, con vacío como null", async () => {
    api({
      "GET /api/merchant/business": () => ({ ...BUSINESS, phone: "+1 305 555 0100", parking: "En el edificio", website: "https://aurora.test" }),
      "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }),
    });
    renderAt("/negocio");
    expect(await screen.findByRole("heading", { name: "Ficha del sitio" })).toBeTruthy();
    expect(screen.getByText(/Lo que el agente siempre sabe de este sitio/)).toBeTruthy();
    expect((screen.getByLabelText(/^Teléfono/) as HTMLInputElement).value).toBe("+1 305 555 0100");
    expect((screen.getByLabelText(/^Estacionamiento/) as HTMLTextAreaElement).value).toBe("En el edificio");
    fireEvent.change(screen.getByLabelText(/^Estacionamiento/), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/^Cómo llegar/), { target: { value: "Frente al metro." } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Guardado.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({
      name: "Salón Aurora",
      locationName: "Brickell",
      address: "1250 Brickell Ave",
      timezone: "America/New_York",
      defaultLocale: "es",
      parking: null,
      directions: "Frente al metro.",
    });
  });

  it("no deja guardar un sitio web que no sea http o https", async () => {
    api({ "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }) });
    renderAt("/negocio");
    const site = await screen.findByLabelText(/^Sitio web/);
    for (const bad of ["aurora.test", "ftp://aurora.test", "https://user:pw@aurora.test"]) {
      fireEvent.change(site, { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
      expect(await screen.findByText(/empiece con http:\/\/ o https:\/\//, { exact: false })).toBeTruthy();
    }
    expect(sent("PATCH", "/api/merchant/business")).toHaveLength(0);
    fireEvent.change(site, { target: { value: "https://aurora.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toMatchObject({ website: "https://aurora.test" });
  });

  it("el staff ve todo desactivado y sin botón de guardar", async () => {
    api({}, ME_STAFF);
    renderAt("/negocio");
    // desactivado por el fieldset: la propiedad disabled no lo refleja, :disabled sí
    expect((await screen.findByLabelText("Nombre del negocio")).matches(":disabled")).toBe(true);
    expect(screen.getByLabelText(/^Teléfono/).matches(":disabled")).toBe(true);
    expect(screen.getByText("Tu rol es staff: puedes ver la configuración, pero no cambiarla.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Guardar" })).toBeNull();
  });
});

describe("servicios", () => {
  it("lista con avisos y crea un servicio con su versión en inglés", async () => {
    api({ "POST /api/merchant/services": (b) => ({ id: "svc-nuevo", ...b }) });
    renderAt("/servicios");
    const hombre = (await screen.findByText("Corte de hombre")).closest("li")!;
    expect(within(hombre).getAllByText(/Sin profesionales activos/).length).toBeGreaterThan(0);
    const corte = screen.getByText("Corte de mujer").closest("li")!;
    expect(within(corte).getByText(/60 min · \$55\.00 · Valeria/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Nuevo servicio" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el nombre del servicio.")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Alisado" } });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Inglés" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés"), { target: { value: "Keratin smoothing" } });
    fireEvent.change(within(dialog).getByLabelText("Duración (minutos)"), { target: { value: "90" } });
    fireEvent.change(within(dialog).getByLabelText(/Precio/), { target: { value: "25,50" } });
    fireEvent.click(within(dialog).getByLabelText("Valeria"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Servicio creado.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/services")[0].body).toEqual({
      name: "Alisado",
      description: null,
      nameEn: "Keratin smoothing",
      descriptionEn: null,
      durationMin: 90,
      bufferAfterMin: 0,
      price: 2550,
      staffIds: ["s-valeria"],
      active: true,
    });
  });

  it("negocio de Chile: precios en pesos, sin decimales y con punto de miles", async () => {
    api({
      "GET /api/merchant/business": () => ({ ...BUSINESS, country: "CL", currency: "CLP" }),
      "GET /api/merchant/services": () => SERVICES.map((s) => (s.id === "svc-corte" ? { ...s, price: 18000 } : s)),
      "PATCH /api/merchant/services/svc-corte": (b) => ({ ...SERVICES.find((s) => s.id === "svc-corte"), ...b }),
    });
    renderAt("/servicios");
    const corte = (await screen.findByText("Corte de mujer")).closest("li")!;
    expect(await within(corte).findByText(/60 min · \$18\.000 · Valeria/)).toBeTruthy();

    fireEvent.click(within(corte).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    const price = within(dialog).getByLabelText("Precio (CLP)") as HTMLInputElement;
    expect(price.value).toBe("18.000");
    fireEvent.change(price, { target: { value: "19,5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe un precio válido, por ejemplo 18.000.")).toBeTruthy();
    fireEvent.change(price, { target: { value: "19.500" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/services/svc-corte")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/services/svc-corte")[0].body).toMatchObject({ price: 19500 });
  });

  it("un error de la API se explica en el idioma de la consola", async () => {
    api({
      "PATCH /api/merchant/services/svc-corte": () =>
        json({ error: "unprocessable", reason: "service_needs_staff", message: "Un servicio activo necesita…" }, 422),
    });
    renderAt("/servicios");
    const corte = (await screen.findByText("Corte de mujer")).closest("li")!;
    fireEvent.click(within(corte).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByLabelText("Valeria")); // la quita
    expect(within(dialog).getByText("Sin profesionales activos, este servicio no se puede reservar.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Un servicio disponible necesita al menos un profesional activo.")).toBeTruthy();
  });
});

describe("equipo", () => {
  it("muestra el horario resumido y, al desactivar, avisa lo que quedó", async () => {
    api({
      "PATCH /api/merchant/staff/s-diego": (b) => ({ ...STAFF[1], ...b, futureBookings: 2, servicesWithoutStaff: ["Corte de hombre"] }),
      "PUT /api/merchant/staff/s-diego/schedule": (b) => ({ ...STAFF[1], schedule: b.schedule }),
    });
    renderAt("/equipo");
    const diego = (await screen.findByText("Diego")).closest("li")!;
    expect(within(diego).getByText("jue–sáb 12:00–19:00")).toBeTruthy();
    expect(within(screen.getByText("Valeria").closest("li")!).getByText("El horario del local")).toBeTruthy();

    fireEvent.click(within(diego).getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: "Activo (recibe reservas)" }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "Tiene horario propio" })); // vuelve al del local
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Tiene 2 reservas futuras: siguen en pie.")).toBeTruthy();
    expect(screen.getByText("Estos servicios quedaron sin nadie que los haga: Corte de hombre.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/staff/s-diego")[0].body).toEqual({ name: "Diego", active: false, serviceIds: ["svc-hombre"], capacityMax: 1 });
    expect(sent("PUT", "/api/merchant/staff/s-diego/schedule")[0].body).toEqual({ schedule: null });
  });
});

describe("equipo: personas por cita", () => {
  it("el administrador fija cuántas personas atiende a la vez al editar y al crear; valida 1 a 20", async () => {
    api({
      "PATCH /api/merchant/staff/s-diego": (b) => ({ ...STAFF[1], ...b, futureBookings: 0, servicesWithoutStaff: [] }),
      "PUT /api/merchant/staff/s-diego/schedule": (b) => ({ ...STAFF[1], schedule: b.schedule }),
      "POST /api/merchant/staff": (b) => json({ ...STAFF[0], ...b, id: "s-nuevo" }, 201),
      "PUT /api/merchant/staff/s-nuevo/schedule": (b) => ({ ...STAFF[0], schedule: b.schedule }),
    });
    renderAt("/equipo");
    const diego = (await screen.findByText("Diego")).closest("li")!;
    expect(within(diego).queryByText(/Hasta \d+ personas/)).toBeNull();
    fireEvent.click(within(diego).getByRole("button", { name: "Editar" }));
    let dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Personas que atiende a la vez") as HTMLInputElement;
    expect(field.value).toBe("1");
    fireEvent.change(field, { target: { value: "21" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Entre 1 y 20 personas.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/staff/s-diego")).toHaveLength(0);
    fireEvent.change(field, { target: { value: "4" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/staff/s-diego")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/staff/s-diego")[0].body).toMatchObject({ capacityMax: 4 });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Nuevo profesional" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Rosa" } });
    fireEvent.change(within(dialog).getByLabelText("Personas que atiende a la vez"), { target: { value: "3" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/staff")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/staff")[0].body).toMatchObject({ name: "Rosa", capacityMax: 3 });
  });

  it("el staff ve el campo bloqueado", async () => {
    api({}, ME_STAFF);
    renderAt("/equipo");
    fireEvent.click(within((await screen.findByText("Diego")).closest("li")!).getByRole("button", { name: "Abrir" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Personas que atiende a la vez").matches(":disabled")).toBe(true);
  });
});

describe("horario", () => {
  it("abre un día, avisa si los tramos se pisan y guarda el horario entero", async () => {
    api({ "PUT /api/merchant/hours": (b) => b });
    renderAt("/horario");
    const sunday = (await screen.findByLabelText("Domingo")) as HTMLInputElement;
    expect(sunday.checked).toBe(false);
    fireEvent.click(sunday);
    fireEvent.change(screen.getByLabelText("Domingo Abre"), { target: { value: "10:00" } });
    fireEvent.change(screen.getByLabelText("Domingo Cierra"), { target: { value: "14:00" } });

    // un segundo tramo que se pisa con el primero
    const sundayRow = sunday.closest("div")!.parentElement!;
    fireEvent.click(within(sundayRow).getByRole("button", { name: "Agregar tramo" }));
    fireEvent.change(screen.getByLabelText("Domingo Abre", { selector: "#business-hours-0-1-start" }), { target: { value: "13:00" } });
    expect(await screen.findByText("Los tramos de este día se pisan.")).toBeTruthy();
    expect((screen.getAllByRole("button", { name: "Guardar" })[0] as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(sundayRow).getAllByRole("button", { name: /Quitar tramo/ })[1]);
    fireEvent.click(screen.getAllByRole("button", { name: "Guardar" })[0]);
    await waitFor(() => expect(sent("PUT", "/api/merchant/hours")).toHaveLength(1));
    expect(sent("PUT", "/api/merchant/hours")[0].body.schedule).toContainEqual({ weekday: 0, start: "10:00", end: "14:00" });
    expect(sent("PUT", "/api/merchant/hours")[0].body.schedule).toHaveLength(6);
  });
});

describe("cierres con reservas existentes", () => {
  const CLOSURE = { id: "c1", from: "2030-03-04", to: "2030-03-05", staffId: null, reason: "Fumigación" };

  // el aviso del cierre con reservas se deja para el final: los avisos (toasts) persisten entre pruebas
  it("sin reservas afectadas no hay aviso", async () => {
    api({ "POST /api/merchant/closures": (b) => json({ id: "c2", reason: null, ...b, affectedBookings: 0 }, 201) });
    renderAt("/horario");
    fireEvent.change(await screen.findByLabelText("Desde"), { target: { value: "2030-04-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar cierre" }));
    expect(await screen.findByText("Cierre agregado.")).toBeTruthy();
    expect(screen.queryByText(/reservas en esos días/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Ver reservas" })).toBeNull();
  });

  it("al crear un cierre sobre reservas avisa con un enlace a Reservas, sin bloquear", async () => {
    api({
      "POST /api/merchant/closures": (b) => json({ id: "c2", reason: null, ...b, affectedBookings: 3 }, 201),
    });
    renderAt("/horario");
    fireEvent.change(await screen.findByLabelText("Desde"), { target: { value: "2030-04-01" } });
    fireEvent.change(screen.getByLabelText(/^Hasta/), { target: { value: "2030-04-03" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar cierre" }));
    expect(await screen.findByText("Hay 3 reservas en esos días: revísalas en Reservas.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ver reservas" })).toBeTruthy();
    expect(sent("POST", "/api/merchant/closures")).toHaveLength(1);
  });

  it("en la lista, el cierre con reservas muestra cuántas y enlaza a Reservas de esos días", async () => {
    api({
      "GET /api/merchant/closures": () => [
        { ...CLOSURE, affectedBookings: 2 },
        { id: "c3", from: "2030-05-01", to: "2030-05-01", staffId: null, reason: null, affectedBookings: 0 },
      ],
    });
    renderAt("/horario");
    const link = await screen.findByRole("link", { name: "2 reservas afectadas" }, { timeout: 5000 });
    expect(link.getAttribute("href")).toContain("/reservas");
    expect(link.getAttribute("href")).toContain("from=2030-03-04");
    expect(link.getAttribute("href")).toContain("to=2030-03-05");
    expect(screen.getAllByRole("link", { name: /afectada/ })).toHaveLength(1);
  });
});

describe("políticas", () => {
  it("al apagar la confirmación automática avisa, y guarda", async () => {
    api({ "PUT /api/merchant/policies": (b) => b });
    renderAt("/politicas");
    const toggle = await screen.findByRole("switch", { name: "Confirmar las reservas automáticamente" });
    fireEvent.click(toggle);
    expect(screen.getByText(/Las reservas quedarán pendientes hasta que las confirmes/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Cada cuánto se ofrecen horarios"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PUT", "/api/merchant/policies")).toHaveLength(1));
    expect(sent("PUT", "/api/merchant/policies")[0].body).toEqual({ ...POLICIES, slotIntervalMin: 30, autoConfirm: false });
  });
});

describe("agente", () => {
  it("elige el tono y escribe en los dos idiomas", async () => {
    api({ "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }) });
    renderAt("/agente");
    fireEvent.click(await screen.findByRole("radio", { name: "Breve" }));
    const handoffTabs = screen.getAllByRole("tab", { name: "Inglés" });
    fireEvent.click(handoffTabs[1]);
    fireEvent.change(screen.getByLabelText("Cuándo pasar con una persona (Inglés)"), { target: { value: "- Bridal quotes." } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({
      agentTone: "brief",
      agentInstructions: "Estacionamiento en el edificio.",
      agentInstructionsEn: "",
      agentHandoff: "",
      agentHandoffEn: "- Bridal quotes.",
      companyInstructions: "",
      companyInstructionsEn: "",
    });
  });

  it("las notas de la empresa tienen su propia sección, aclaran que valen para todos los sitios y se guardan", async () => {
    api({
      "GET /api/merchant/business": () => ({ ...BUSINESS, companyInstructions: "Pagos: tarjeta.", companyInstructionsEn: null }),
      "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }),
    });
    renderAt("/agente");
    const company = await screen.findByRole("heading", { name: "Para todos los sitios" });
    const site = screen.getByRole("heading", { name: "Solo para este sitio" });
    // la caja de la empresa va encima de la del sitio
    expect(company.compareDocumentPosition(site) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/no cambia con el sitio elegido/)).toBeTruthy();
    expect(screen.getByText(/las ve el agente de todos los sitios/)).toBeTruthy();
    expect((screen.getByLabelText("Para todos los sitios (Español)") as HTMLTextAreaElement).value).toBe("Pagos: tarjeta.");
    fireEvent.change(screen.getByLabelText("Para todos los sitios (Español)"), { target: { value: "Pagos: tarjeta y efectivo." } });
    fireEvent.click(screen.getAllByRole("tab", { name: "Inglés" })[0]);
    fireEvent.change(screen.getByLabelText("Para todos los sitios (Inglés)"), { target: { value: "Payment: card and cash." } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toMatchObject({
      companyInstructions: "Pagos: tarjeta y efectivo.",
      companyInstructionsEn: "Payment: card and cash.",
      agentInstructions: "Estacionamiento en el edificio.",
    });
  });

  it("en inglés usa los textos en inglés y el staff solo lo ve", async () => {
    api({}, { ...ME_STAFF, user: { ...ME_STAFF.user, locale: "en" } });
    renderAt("/agente");
    expect(await screen.findByRole("heading", { name: "For all locations" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Only for this location" })).toBeTruthy();
    expect(screen.getByLabelText("For all locations (Spanish)").matches(":disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});

describe("chat web", () => {
  it("no deja encender el chat si falta lo mínimo, y dice qué falta", async () => {
    api({
      "GET /api/merchant/business": () => ({ ...BUSINESS, chatEnabled: false }),
      "GET /api/merchant/readiness": () => ({
        ready: false,
        checks: [
          { key: "services", ok: false, required: true },
          { key: "hours", ok: true, required: true },
          { key: "web_chat_slug", ok: true, required: true },
        ],
      }),
    });
    renderAt("/chat-web");
    const toggle = (await screen.findByRole("switch", { name: "Chat activo" })) as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(true));
    expect(screen.getByText("Para activarlo falta:")).toBeTruthy();
    expect(screen.getAllByText("Al menos un servicio activo con un profesional").length).toBeGreaterThan(0);
  });

  it("apaga el chat, muestra el enlace y el código para incrustar", async () => {
    api({ "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }) });
    renderAt("/chat-web");
    expect(await screen.findByText("http://localhost:5173/salon-aurora")).toBeTruthy();
    expect(
      screen.getByText('<script src="http://localhost:5173/embed.js" data-slug="salon-aurora" async></script>'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Chat activo" }));
    expect(await screen.findByText("Chat apagado.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({ chatEnabled: false });
  });

  it("un color propio muy claro no se puede guardar; uno oscuro sí", async () => {
    api({ "PATCH /api/merchant/business": (b) => ({ ...BUSINESS, ...b }) });
    renderAt("/chat-web");
    fireEvent.click(await screen.findByLabelText("Color propio"));
    const input = screen.getByLabelText("Color propio", { selector: "input#chat-custom" });
    fireEvent.change(input, { target: { value: "#F5E0A0" } });
    expect(await screen.findByText(/Ese color es muy claro/)).toBeTruthy();
    const save = screen.getAllByRole("button", { name: "Guardar" }).at(-1) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "#1F5F7A" } });
    fireEvent.click(save);
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toEqual({
      chatSettings: { palette: "custom", accent: "#1F5F7A", appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
    });
  });

  it("el fondo del chat se ve en la vista previa y se guarda", async () => {
    api({});
    renderAt("/chat-web");
    fireEvent.click(await screen.findByRole("switch", { name: "Fondo teñido" }));
    fireEvent.click(screen.getByRole("radio", { name: "Cuadrícula" }));

    const preview = screen.getByLabelText("Vista previa").querySelector<HTMLElement>(".chat-backdrop");
    expect(preview?.dataset).toMatchObject({ tint: "true", texture: "grid" });

    fireEvent.click(screen.getAllByRole("button", { name: "Guardar" }).at(-1) as HTMLButtonElement);
    await waitFor(() => expect(sent("PATCH", "/api/merchant/business")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/business")[0].body).toMatchObject({ chatSettings: { tint: true, texture: "grid" } });
  });

  it("un enlace ocupado se explica junto al campo", async () => {
    api({
      "PATCH /api/merchant/business": () =>
        json({ error: "conflict", reason: "slug_taken", message: "Ese enlace del chat ya lo usa otro negocio" }, 409),
    });
    renderAt("/chat-web");
    const slug = await screen.findByLabelText("Dirección del enlace");
    fireEvent.change(slug, { target: { value: "barberia-norte" } });
    fireEvent.click(within(slug.closest("form")!).getByRole("button", { name: "Guardar" }));
    expect((await screen.findAllByText("Ese enlace ya lo usa otro negocio. Elige otro.")).length).toBeGreaterThan(0);
  });
});
