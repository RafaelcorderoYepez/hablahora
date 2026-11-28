// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// ---------- datos de ejemplo ----------

const ME_PLATFORM = {
  user: { id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", locale: null },
  platformAdmin: true,
  business: null,
};
const INICIAL = "00000000-0000-4000-8000-0000000000a1";
const PRO = "00000000-0000-4000-8000-0000000000a2";
const PLANS = [
  { id: INICIAL, name: "Inicial", maxConversationsPerMonth: 300, maxActiveStaff: 3, maxLocations: 1, maxKnowledgeSources: 5, isDefault: true, businesses: 0 },
  { id: PRO, name: "Profesional", maxConversationsPerMonth: 1500, maxActiveStaff: 10, maxLocations: 1, maxKnowledgeSources: null, isDefault: false, businesses: 1 },
];
/** el formulario de rubros es grande: con la máquina cargada tarda más de 1 s en pintarse */
const SLOW = { timeout: 8000 };
const SALON_T = "00000000-0000-4000-8000-0000000000d1";
const BARBER_T = "00000000-0000-4000-8000-0000000000d2";
const OLD_T = "00000000-0000-4000-8000-0000000000d3";
const DEFAULTS = {
  hours: { weekdays: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" },
  policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true },
  chat: { palette: "pacifico" },
  services: [
    { name: "Corte", nameEn: "Haircut", description: "", descriptionEn: "", durationMin: 30, price: { CLP: 10000, USD: 3000 } },
  ],
};
const LABEL = { es: { one: "Barbero", other: "Barberos" }, en: { one: "Barber", other: "Barbers" } };
const TYPES = [
  { id: SALON_T, key: "salon", nameEs: "Salón de belleza", nameEn: "Hair salon", bookingModel: "staff", staffLabel: LABEL, hiddenPages: [], agentInstructionsEs: null, agentInstructionsEn: null, defaults: DEFAULTS, isActive: true, sortOrder: 10, businesses: 1 },
  { id: BARBER_T, key: "barberia", nameEs: "Barbería", nameEn: "Barbershop", bookingModel: "staff", staffLabel: LABEL, hiddenPages: [], agentInstructionsEs: null, agentInstructionsEn: null, defaults: DEFAULTS, isActive: true, sortOrder: 20, businesses: 0 },
  { id: OLD_T, key: "antiguo", nameEs: "Rubro antiguo", nameEn: "Old type", bookingModel: "staff", staffLabel: LABEL, hiddenPages: [], agentInstructionsEs: null, agentInstructionsEn: null, defaults: DEFAULTS, isActive: false, sortOrder: 30, businesses: 0 },
];
const AURORA_ID = "00000000-0000-4000-8000-0000000000b1";

function business(over: Record<string, unknown> = {}) {
  return {
    id: AURORA_ID,
    name: "Salón Aurora",
    businessType: { id: SALON_T, key: "salon", name: "Salón de belleza", nameEn: "Hair salon" },
    country: "CL",
    currency: "CLP",
    status: "active",
    statusChangedAt: null,
    plan: { id: PRO, name: "Profesional" },
    agentModel: null,
    modules: ["booking"],
    slug: "salon-aurora",
    chatEnabled: true,
    owner: { name: "Valeria", email: "valeria@salon-aurora.test" },
    createdAt: "2026-10-01T12:00:00.000Z",
    usage: { conversationsThisMonth: 42, maxConversationsPerMonth: 1500, activeStaff: 3, maxActiveStaff: 10, locations: 1, maxLocations: 1 },
    ...over,
  };
}

const SETTINGS = { defaultModel: null, serverModel: "claude-sonnet-5-5", models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"] };
const USERS = [{ id: "u-admin", name: "Admin HablaHora", email: "admin@hablahora.test", createdAt: "2026-10-01T12:00:00.000Z" }];

function api(extra: Record<string, Handler> = {}, me: object = ME_PLATFORM) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/platform/businesses": () => [business()],
    "GET /api/platform/overview": () => ({
      from: "2026-09-20",
      to: "2026-10-19",
      businesses: { total: 2, active: 1, suspended: 1, closed: 0 },
      totals: { conversations: 10, bookings: 4, errors: 1 },
      days: [{ date: "2026-10-19", conversations: 10, bookings: 4, errors: 1 }],
    }),
    "GET /api/platform/plans": () => PLANS,
    "GET /api/platform/business-types": () => TYPES,
    "GET /api/platform/settings": () => SETTINGS,
    "GET /api/platform/users": () => USERS,
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("consola de la plataforma", () => {
  it("el administrador sin negocio entra a la plataforma, por el panel", async () => {
    api();
    renderAt("/");
    // el panel se carga diferido (trae los gráficos): la primera vez, con la suite cargada, tarda más de 1 s
    expect(await screen.findByRole("heading", { name: "Panel" }, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByText("Plataforma")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Menú" });
    for (const name of ["Negocios", "Uso y costo", "Salud", "Soporte", "Planes", "Rubros", "Configuración", "Usuarios"]) {
      expect(within(nav).getByRole("link", { name })).toBeTruthy();
    }
    expect(within(nav).queryByRole("link", { name: "Agenda" })).toBeNull();
  });

  it("negocios con estado, plan y uso", async () => {
    api();
    renderAt("/plataforma/negocios");
    expect(await screen.findByRole("heading", { name: "Negocios" })).toBeTruthy();
    expect(await screen.findByText("Salón Aurora")).toBeTruthy();
    expect(screen.getByText("42 de 1500 conversaciones")).toBeTruthy();
    expect(screen.getByText("3 de 10 profesionales")).toBeTruthy();
    expect(screen.getByText("1 de 1 sitio")).toBeTruthy();
  });

  it("un miembro de un negocio no entra a la plataforma", async () => {
    mockApi({
      "GET /api/me": () => ME_ADMIN,
      "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
      "GET /api/merchant/business": () => ({ timezone: "America/New_York" }),
      "GET /api/merchant/handoff/count": () => ({ count: 0 }),
      "GET /api/merchant/bookings": () => ({ items: [] }),
      "GET /api/auth/organization/list": () => [],
    });
    renderAt("/plataforma");
    expect(await screen.findByText(/Hola, Valeria/)).toBeTruthy();
    expect(sent("GET", "/api/platform/businesses")).toHaveLength(0);
  });

  it("alta: valida, manda plantilla, dueño y plan, y avisa a quién se envió el correo", async () => {
    api({
      "POST /api/platform/businesses": (body) =>
        json(business({ id: "00000000-0000-4000-8000-0000000000b2", name: body.name, owner: body.owner }), 201),
    });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo negocio" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Dar de alta" }));
    expect(await within(dialog).findByText("Escribe un correo válido.")).toBeTruthy();
    expect(sent("POST", "/api/platform/businesses")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Nombre del negocio"), { target: { value: "Barbería Norte" } });
    // Chile por defecto; al cambiar de país, la zona y el idioma lo siguen
    expect((within(dialog).getByLabelText("Zona horaria") as HTMLInputElement).value).toBe("America/Santiago");
    fireEvent.change(within(dialog).getByLabelText("País"), { target: { value: "US" } });
    expect((within(dialog).getByLabelText("Zona horaria") as HTMLInputElement).value).toBe("America/New_York");
    fireEvent.change(within(dialog).getByLabelText("País"), { target: { value: "CL" } });
    // solo los rubros activos
    await within(dialog).findByRole("option", { name: "Barbería" });
    expect(within(dialog).queryByRole("option", { name: "Rubro antiguo" })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Rubro"), { target: { value: BARBER_T } });
    fireEvent.change(within(dialog).getByLabelText("Nombre del dueño"), { target: { value: "Marta" } });
    fireEvent.change(within(dialog).getByLabelText("Correo del dueño"), { target: { value: "marta@norte.test" } });
    await within(dialog).findByRole("option", { name: "Profesional" });
    fireEvent.change(within(dialog).getByLabelText("Plan"), { target: { value: PRO } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Dar de alta" }));
    expect(await screen.findByText("Negocio creado. Le enviamos el correo a marta@norte.test.")).toBeTruthy();
    expect(sent("POST", "/api/platform/businesses")[0].body).toEqual({
      name: "Barbería Norte",
      country: "CL",
      businessTypeId: BARBER_T,
      owner: { name: "Marta", email: "marta@norte.test" },
      timezone: "America/Santiago",
      locale: "es",
      planId: PRO,
    });
  });

  it("detalle: cambiar modelo y suspender con confirmación", async () => {
    api({
      [`PATCH /api/platform/businesses/${AURORA_ID}`]: (body) => business(body.status ? { status: body.status } : { agentModel: body.agentModel }),
    });
    renderAt("/plataforma/negocios");
    fireEvent.click(await screen.findByRole("button", { name: /Salón Aurora/ }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("option", { name: "El de la plataforma (claude-sonnet-5-5)" });
    fireEvent.change(within(dialog).getByLabelText("Modelo del agente"), { target: { value: "claude-haiku-5-5" } });
    await waitFor(() => expect(sent("PATCH", `/api/platform/businesses/${AURORA_ID}`)[0]?.body).toEqual({ agentModel: "claude-haiku-5-5" }));

    fireEvent.click(within(dialog).getByRole("button", { name: "Suspender" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("¿Suspender Salón Aurora?")).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Suspender" }));
    expect(await screen.findByText("Negocio suspendido.")).toBeTruthy();
    expect(sent("PATCH", `/api/platform/businesses/${AURORA_ID}`)[1].body).toEqual({ status: "suspended" });
  });

  it("planes: vacío es sin límite; un número inválido se marca; nombre repetido se explica", async () => {
    let attempt = 0;
    api({
      "POST /api/platform/plans": (body) =>
        ++attempt === 1
          ? json({ error: "conflict", reason: "plan_name_taken", message: "x" }, 409)
          : json({ ...body, id: "00000000-0000-4000-8000-0000000000a3", businesses: 0 }, 201),
    });
    renderAt("/plataforma/planes");
    fireEvent.click(await screen.findByRole("button", { name: "Nuevo plan" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Empresa" } });
    fireEvent.change(within(dialog).getByLabelText("Profesionales activos"), { target: { value: "0" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe un número entero mayor que 0.")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText("Profesionales activos"), { target: { value: "50" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Ya hay un plan con ese nombre.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/platform/plans")).toHaveLength(2));
    expect(sent("POST", "/api/platform/plans")[1].body).toEqual({
      name: "Empresa",
      maxConversationsPerMonth: null,
      maxActiveStaff: 50,
      maxLocations: 1,
      maxKnowledgeSources: null,
      isDefault: false,
    });
  });

  it("configuración: el modelo por defecto", async () => {
    api({ "PUT /api/platform/settings": (body) => ({ ...SETTINGS, defaultModel: body.defaultModel }) });
    renderAt("/plataforma/configuracion");
    const select = await screen.findByLabelText("Modelo por defecto del agente");
    fireEvent.change(select, { target: { value: "claude-opus-5-5" } });
    expect((await screen.findAllByText("Guardado.")).length).toBeGreaterThan(0);
    expect(sent("PUT", "/api/platform/settings")).toHaveLength(1);
    expect(sent("PUT", "/api/platform/settings")[0].body).toEqual({ defaultModel: "claude-opus-5-5" });
  });

  it("usuarios: invitar y error de correo repetido", async () => {
    let attempt = 0;
    api({
      "POST /api/platform/users": (body) =>
        ++attempt === 1
          ? json({ error: "conflict", reason: "user_exists", message: "x" }, 409)
          : json([...USERS, { id: "u-sofia", ...body, createdAt: "2026-10-19T12:00:00.000Z" }], 201),
    });
    renderAt("/plataforma/usuarios");
    expect(await screen.findByText("Tú")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Nombre"), { target: { value: "Sofía" } });
    fireEvent.change(screen.getByLabelText("Correo"), { target: { value: "sofia@hablahora.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Invitar administrador" }));
    expect(await screen.findByText("Ya hay una cuenta con ese correo.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Invitar administrador" }));
    expect(await screen.findByText("Invitación enviada a sofia@hablahora.test.")).toBeTruthy();
  });

  it("rubros: lista, alta con un servicio y borrar solo si ningún negocio lo usa", async () => {
    api({
      "POST /api/platform/business-types": (body) => json({ ...TYPES[1], ...body, id: "00000000-0000-4000-8000-0000000000d4", businesses: 0 }, 201),
      [`DELETE /api/platform/business-types/${BARBER_T}`]: () => new Response(null, { status: 204 }),
    });
    renderAt("/plataforma/rubros");
    expect(await screen.findByRole("heading", { name: "Rubros" }, SLOW)).toBeTruthy();
    expect(await screen.findByText("Barbería", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("Desactivado")).toBeTruthy();

    // alta: sin servicios válidos se marca y no se envía
    fireEvent.click(screen.getByRole("button", { name: "Nuevo rubro" }));
    let dialog = await screen.findByRole("dialog", {}, SLOW);
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Revisa los datos:", {}, SLOW)).toBeTruthy();
    expect(sent("POST", "/api/platform/business-types")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Clave"), { target: { value: "spa" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en español"), { target: { value: "Spa" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés"), { target: { value: "Spa" } });
    fireEvent.change(within(dialog).getByLabelText("Singular (es)"), { target: { value: "Terapeuta" } });
    fireEvent.change(within(dialog).getByLabelText("Plural (es)"), { target: { value: "Terapeutas" } });
    fireEvent.change(within(dialog).getByLabelText("Singular (en)"), { target: { value: "Therapist" } });
    fireEvent.change(within(dialog).getByLabelText("Plural (en)"), { target: { value: "Therapists" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar servicio" }));
    fireEvent.change(within(dialog).getByLabelText("Nombre", { selector: "#bt-s0-name" }), { target: { value: "Masaje" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés", { selector: "#bt-s0-name-en" }), { target: { value: "Massage" } });
    fireEvent.change(within(dialog).getByLabelText("Duración (min)"), { target: { value: "60" } });
    fireEvent.change(within(dialog).getByLabelText("Precio en pesos (CLP)"), { target: { value: "30.000" } });
    fireEvent.change(within(dialog).getByLabelText("Precio en dólares (USD)"), { target: { value: "35" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Rubro guardado.", {}, SLOW)).toBeTruthy();
    const body = sent("POST", "/api/platform/business-types")[0].body;
    expect(body).toMatchObject({ key: "spa", bookingModel: "staff", staffLabel: { es: { one: "Terapeuta", other: "Terapeutas" } } });
    expect(body.defaults.services).toEqual([
      { name: "Masaje", nameEn: "Massage", description: "", descriptionEn: "", durationMin: 60, price: { CLP: 30000, USD: 3500 } },
    ]);

    // con un negocio usándolo no hay botón de borrar (solo desactivar); sin negocios, sí
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }, SLOW))[0]);
    dialog = await screen.findByRole("dialog", {}, SLOW);
    expect(within(dialog).queryByRole("button", { name: "Eliminar rubro" })).toBeNull();
    expect(within(dialog).getByLabelText("Clave")).toHaveProperty("disabled", true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getAllByRole("button", { name: "Editar" })[1]);
    dialog = await screen.findByRole("dialog", {}, SLOW);
    fireEvent.click(within(dialog).getByRole("button", { name: "Eliminar rubro" }));
    const confirm = await screen.findByRole("alertdialog", {}, SLOW);
    fireEvent.click(within(confirm).getByRole("button", { name: "Eliminar rubro" }));
    expect(await screen.findByText("Rubro eliminado.", {}, SLOW)).toBeTruthy();
    expect(sent("DELETE", `/api/platform/business-types/${BARBER_T}`)).toHaveLength(1);
  }, 30_000);

  it("en inglés", async () => {
    api({}, { ...ME_PLATFORM, user: { ...ME_PLATFORM.user, locale: "en" } });
    renderAt("/plataforma/negocios");
    expect(await screen.findByRole("heading", { name: "Businesses" })).toBeTruthy();
    expect(await screen.findByText("42 of 1500 conversations")).toBeTruthy();
  });
});

describe("estado del negocio en su consola", () => {
  const merchant = (status: string) =>
    mockApi({
      "GET /api/me": () => ({ ...ME_ADMIN, business: { ...ME_ADMIN.business, status } }),
      "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
      "GET /api/merchant/business": () => ({ timezone: "America/New_York" }),
      "GET /api/merchant/handoff/count": () => ({ count: 0 }),
      "GET /api/merchant/bookings": () => ({ items: [] }),
      "GET /api/auth/organization/list": () => [],
    });

  it("suspendido: aviso de solo lectura", async () => {
    merchant("suspended");
    renderAt("/");
    expect(await screen.findByText(/Tu negocio está suspendido/)).toBeTruthy();
    expect(screen.getByText(/Hola, Valeria/)).toBeTruthy();
  });

  it("dado de baja: no se muestra la consola", async () => {
    merchant("closed");
    renderAt("/");
    expect(await screen.findByText("Este negocio fue dado de baja")).toBeTruthy();
    expect(screen.queryByText(/Hola, Valeria/)).toBeNull();
  });
});
