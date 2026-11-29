// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Inventario de vehículos en la consola: módulo, lista y filtros, formulario, estado, importar y exportar, ajustes.

const SLOW = { timeout: 8000 };
const SITE_A = "00000000-0000-4000-8000-000000000002";
const SITE_B = "00000000-0000-4000-8000-000000000003";
const BUSINESS = {
  name: "Autos del Sur",
  locationName: "Centro",
  address: null,
  timezone: "America/Santiago",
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
  webChatSlug: "autos",
  chatEnabled: true,
  chatSettings: { palette: "pacifico", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
  businessType: { key: "automotora", name: "Automotora", nameEn: "Car dealership", bookingModel: "staff", staffLabel: { es: { one: "Asesor", other: "Asesores" }, en: { one: "Advisor", other: "Advisors" } }, hiddenPages: [] },
  modules: ["booking", "vehicles"],
};
const SETTINGS = {
  settings: { enabled: true, showPrices: true, priceDisclaimerEs: "Precios referenciales", priceDisclaimerEn: null },
  moduleEnabled: true,
  currency: "CLP",
};

let seq = 0;
function vehicle(over: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-0000000a${String(seq).padStart(4, "0")}`,
    stockCode: `A-${100 + seq}`,
    brand: "Toyota",
    model: "Corolla",
    version: "XLi",
    year: 2020,
    condition: "used",
    bodyType: "sedan",
    fuel: "gasoline",
    transmission: "automatic",
    mileageKm: 45000,
    color: "Blanco",
    price: 12_990_000,
    priceNote: null,
    status: "available",
    soldAt: null,
    description: null,
    descriptionEn: null,
    photos: [],
    site: { id: SITE_A, name: "Centro" },
    createdAt: "2026-11-01T12:00:00.000Z",
    updatedAt: "2026-11-01T12:00:00.000Z",
    ...over,
  };
}

let rows: ReturnType<typeof vehicle>[] = [];
const TWO_SITES = {
  items: [
    { id: SITE_A, name: "Centro", address: null, webChatSlug: "autos", chatEnabled: true },
    { id: SITE_B, name: "Norte", address: null, webChatSlug: "autos-norte", chatEnabled: true },
  ],
  maxLocations: 3,
};

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN, business: object = BUSINESS) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => business,
    "GET /api/merchant/conversations/handoff-count": () => ({ count: 0 }),
    "GET /api/merchant/vehicle-settings": () => SETTINGS,
    "GET /api/merchant/vehicles": () => ({ vehicles: rows, total: rows.length }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(() => {
  setupBrowser();
  seq = 0;
  rows = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nav = () => screen.getByRole("navigation", { name: "Menú" });
const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string | RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const open = async () => {
  renderAt("/inventario");
  return screen.findByRole("heading", { level: 1, name: "Inventario" }, SLOW);
};
const isDisabled = (el: HTMLElement) => el.matches(":disabled");
const lastGet = () => sent("GET", "/api/merchant/vehicles").at(-1)!.url.searchParams;

describe("módulo de inventario", () => {
  it("sin el módulo, el menú es el de siempre y /inventario lleva al inicio", async () => {
    api({}, ME_ADMIN, { ...BUSINESS, modules: ["booking"] });
    renderAt("/");
    await screen.findByRole("link", { name: "Reservas" });
    expect(within(nav()).queryByRole("link", { name: "Inventario" })).toBeNull();
    cleanup();
    renderAt("/inventario");
    expect(await screen.findByRole("heading", { level: 1, name: /Hola/ }, SLOW)).toBeTruthy();
    expect(sent("GET", "/api/merchant/vehicles")).toHaveLength(0);
    expect(sent("GET", "/api/merchant/vehicle-settings")).toHaveLength(0);
  });

  it("con el módulo aparece Inventario en el menú", async () => {
    api();
    await open();
    expect(within(nav()).getByRole("link", { name: "Inventario" })).toBeTruthy();
  });

  it("en inglés se llama Inventory", async () => {
    rows = [vehicle()];
    api({}, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt("/inventario");
    expect(await screen.findByRole("heading", { level: 1, name: "Inventory" }, SLOW)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "New vehicle" })).toBeTruthy();
    expect(await screen.findByRole("columnheader", { name: "Price" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Status of A-101" })).toBeTruthy();
    expect(screen.getAllByText("Available").length).toBeGreaterThan(0);
  });
});

describe("lista", () => {
  it("muestra código, vehículo, año, km, precio, estado y sitio, y estados vacíos", async () => {
    rows = [vehicle({ price: null, mileageKm: null, condition: "new", status: "reserved" }), vehicle({ brand: "Kia", model: "Rio", site: { id: SITE_B, name: "Norte" } })];
    api({ "GET /api/merchant/locations": () => TWO_SITES });
    await open();
    const table = await screen.findByRole("table", { name: "Unidades del inventario" });
    const body = within(table).getAllByRole("row").slice(1);
    expect(within(body[0]!).getByText("A-101")).toBeTruthy();
    expect(within(body[0]!).getByText("Consultar")).toBeTruthy();
    expect(within(body[0]!).getAllByText("Apartado").length).toBeGreaterThan(0);
    expect(within(body[1]!).getByText("$12.990.000")).toBeTruthy();
    expect(within(body[1]!).getByText("45.000")).toBeTruthy();
    expect(within(body[1]!).getByText("Norte")).toBeTruthy();
    expect(screen.getByText("Mostrando 2 de 2")).toBeTruthy();
  });

  it("vacío sin y con filtros", async () => {
    api();
    await open();
    expect(await screen.findByText(/Todavía no hay unidades/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "sold" } });
    expect(await screen.findByText("Ninguna unidad coincide con los filtros.")).toBeTruthy();
  });

  it("filtra por estado, texto y sucursal (la sucursal solo con más de un sitio) y vuelve a la primera página", async () => {
    rows = [vehicle()];
    api({ "GET /api/merchant/locations": () => TWO_SITES });
    await open();
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText("Estado"), { target: { value: "reserved" } });
    await waitFor(() => expect(lastGet().get("status")).toBe("reserved"));
    fireEvent.change(screen.getByLabelText("Sucursal"), { target: { value: SITE_B } });
    await waitFor(() => expect(lastGet().get("locationId")).toBe(SITE_B));
    fireEvent.change(screen.getByLabelText("Buscar", { selector: "input" }), { target: { value: "  kia  " } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(lastGet().get("query")).toBe("kia"));
    expect(lastGet().get("status")).toBe("reserved");
    expect(lastGet().get("offset")).toBe("0");
  });

  it("con un solo sitio no hay filtro de sucursal", async () => {
    rows = [vehicle()];
    api();
    await open();
    await screen.findByRole("table");
    expect(screen.queryByLabelText("Sucursal")).toBeNull();
  });

  it("pagina de a 50", async () => {
    rows = [vehicle()];
    api({ "GET /api/merchant/vehicles": () => ({ vehicles: rows, total: 120 }) });
    await open();
    await screen.findByRole("table");
    expect((screen.getByRole("button", { name: "Anteriores" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Siguientes" }));
    await waitFor(() => expect(lastGet().get("offset")).toBe("50"));
  });
});

describe("estado rápido", () => {
  it("el administrador cambia el estado desde la lista", async () => {
    rows = [vehicle()];
    api({ [`POST /api/merchant/vehicles/${vehicle().id}/status`]: () => ({}) });
    seq = 0;
    rows = [vehicle()];
    api({ [`POST /api/merchant/vehicles/${rows[0]!.id}/status`]: (b) => ({ ...rows[0], status: b.status }) });
    await open();
    const select = await screen.findByRole("combobox", { name: "Estado de A-101" });
    // solo las transiciones permitidas desde "disponible"
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Disponible", "Apartado", "Vendido", "Oculto"]);
    fireEvent.change(select, { target: { value: "sold" } });
    await waitFor(() => expect(sent("POST", `/api/merchant/vehicles/${rows[0]!.id}/status`)[0]?.body).toEqual({ status: "sold" }));
    expect(await screen.findByText("Estado actualizado.")).toBeTruthy();
  });

  it("el equipo cambia el estado, pero no crea ni edita", async () => {
    rows = [vehicle()];
    api({ [`POST /api/merchant/vehicles/${rows[0]!.id}/status`]: (b) => ({ ...rows[0], status: b.status }) }, ME_STAFF);
    await open();
    expect(await screen.findByText(/Solo un administrador edita el inventario/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Nueva unidad" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Importar y exportar" })).toBeNull();
    const select = await screen.findByRole("combobox", { name: "Estado de A-101" });
    // sin "Oculto": ocultar es del administrador
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Disponible", "Apartado", "Vendido"]);
    fireEvent.change(select, { target: { value: "sold" } });
    await waitFor(() => expect(sent("POST", `/api/merchant/vehicles/${rows[0]!.id}/status`)).toHaveLength(1));
  });

  it("al equipo una unidad vendida u oculta no le ofrece cambiar de estado", async () => {
    rows = [vehicle({ status: "sold" }), vehicle({ status: "hidden" })];
    api({}, ME_STAFF);
    await open();
    const sold = await screen.findByRole("combobox", { name: `Estado de ${rows[0]!.stockCode}` });
    expect(within(sold).getAllByRole("option").map((o) => o.textContent)).toEqual(["Vendido"]);
    const hid = await screen.findByRole("combobox", { name: `Estado de ${rows[1]!.stockCode}` });
    expect(within(hid).getAllByRole("option").map((o) => o.textContent)).toEqual(["Oculto"]);
  });

  it("el administrador sí ve todas las transiciones permitidas", async () => {
    rows = [vehicle({ status: "sold" })];
    api({}, ME_ADMIN);
    await open();
    const adm = await screen.findByRole("combobox", { name: `Estado de ${rows[0]!.stockCode}` });
    expect(within(adm).getAllByRole("option").map((o) => o.textContent)).toEqual(["Vendido", "Disponible", "Oculto"]);
  });

  it("un rechazo del servidor se explica en el idioma de la consola", async () => {
    rows = [vehicle()];
    api(
      { [`POST /api/merchant/vehicles/${rows[0]!.id}/status`]: () => json({ error: "conflict", reason: "vehicle_invalid_transition", message: "x" }, 409) },
      ME_ADMIN,
    );
    await open();
    fireEvent.change(await screen.findByRole("combobox", { name: "Estado de A-101" }), { target: { value: "sold" } });
    expect(await screen.findByText("La unidad ya cambió de estado. Mira la lista actualizada.")).toBeTruthy();
  });

  it("con el negocio suspendido el estado no se puede cambiar", async () => {
    rows = [vehicle()];
    api({}, { ...ME_ADMIN, business: { ...ME_ADMIN.business, status: "suspended" } });
    await open();
    expect(((await screen.findByRole("combobox", { name: "Estado de A-101" })) as HTMLSelectElement).disabled).toBe(true);
  });
});

describe("formulario de unidad", () => {
  it("valida antes de enviar: obligatorios, año, precio, foto y usado sin kilometraje", async () => {
    api();
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Nueva unidad" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect((await within(dialog).findAllByText("Este dato es obligatorio.")).length).toBeGreaterThanOrEqual(3);
    expect(sent("POST", "/api/merchant/vehicles")).toHaveLength(0);

    type(/Código de stock/, "A 1");
    type("Marca", "Mazda");
    type("Modelo", "CX-5");
    type("Año", "1800");
    type(/^Precio/, "12,5");
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar foto" }));
    type("Foto 1", "http://inseguro.cl/x.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe un año entre 1950 y 2100.")).toBeTruthy();
    expect(within(dialog).getByText(/Escribe un precio válido, por ejemplo 12.990.000/)).toBeTruthy();
    expect(within(dialog).getByText(/Escribe un enlace https:\/\//)).toBeTruthy();
    expect(within(dialog).getByText("Un vehículo usado lleva kilometraje.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/vehicles")).toHaveLength(0);
  });

  it("crea la unidad: precio con parseMoney, números enteros y fotos sin filas vacías", async () => {
    api({ "POST /api/merchant/vehicles": (b) => json(vehicle(b), 201) });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Nueva unidad" }));
    const dialog = await screen.findByRole("dialog");
    type(/Código de stock/, "B-200");
    type("Marca", " Mazda ");
    type("Modelo", "CX-5");
    type("Año", "2022");
    type("Kilometraje", "30000");
    type(/^Precio/, "$14.500.000");
    type("Nota del precio", "precio contado");
    fireEvent.change(within(dialog).getByLabelText("Carrocería"), { target: { value: "suv" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar foto" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar foto" }));
    type("Foto 1", "https://cdn.ejemplo.cl/1.jpg");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/vehicles")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/vehicles")[0]!.body).toEqual({
      stockCode: "B-200",
      brand: "Mazda",
      model: "CX-5",
      version: null,
      year: 2022,
      condition: "used",
      bodyType: "suv",
      fuel: "gasoline",
      transmission: "automatic",
      mileageKm: 30000,
      color: null,
      price: 14_500_000,
      priceNote: "precio contado",
      description: null,
      descriptionEn: null,
      photos: ["https://cdn.ejemplo.cl/1.jpg"],
    });
    expect(await screen.findByText("Unidad creada.")).toBeTruthy();
  });

  it("con más de un sitio pide la sucursal; el precio vacío es 'consultar'", async () => {
    api({ "GET /api/merchant/locations": () => TWO_SITES, "POST /api/merchant/vehicles": (b) => json(vehicle(b), 201) });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Nueva unidad" }));
    const dialog = await screen.findByRole("dialog");
    type(/Código de stock/, "N-1");
    type("Marca", "Kia");
    type("Modelo", "Rio");
    type("Kilometraje", "10");
    fireEvent.change(within(dialog).getByLabelText("Sucursal"), { target: { value: SITE_B } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/vehicles")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/vehicles")[0]!.body).toMatchObject({ locationId: SITE_B, price: null });
  });

  it("edita una unidad (PATCH) y la borra con confirmación", async () => {
    rows = [vehicle({ status: "hidden", photos: ["https://cdn.ejemplo.cl/a.jpg"] })];
    const id = rows[0]!.id;
    api({ [`PATCH /api/merchant/vehicles/${id}`]: (b) => ({ ...rows[0], ...b }), [`DELETE /api/merchant/vehicles/${id}`]: () => undefined });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Editar: A-101" }));
    const dialog = await screen.findByRole("dialog");
    expect(field("Marca").value).toBe("Toyota");
    expect(field("Precio").value).toBe("12.990.000");
    expect(field("Foto 1").value).toBe("https://cdn.ejemplo.cl/a.jpg");
    type(/^Precio/, "11.990.000");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/vehicles/${id}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/vehicles/${id}`)[0]!.body).toMatchObject({ price: 11_990_000, stockCode: "A-101" });

    fireEvent.click(await screen.findByRole("button", { name: "Editar: A-101" }));
    fireEvent.click(await screen.findByRole("button", { name: "Borrar unidad" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("¿Borrar la unidad A-101?")).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Borrar unidad" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/vehicles/${id}`)).toHaveLength(1));
  });

  it("un código repetido se explica", async () => {
    api({ "POST /api/merchant/vehicles": () => json({ error: "conflict", reason: "vehicle_duplicate_stock", message: "x" }, 409) });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Nueva unidad" }));
    const dialog = await screen.findByRole("dialog");
    type(/Código de stock/, "D-1");
    type("Marca", "Kia");
    type("Modelo", "Rio");
    type("Kilometraje", "10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("Ya hay una unidad con ese código de stock.")).toBeTruthy();
  });

  it("para el equipo el detalle es de solo lectura", async () => {
    rows = [vehicle()];
    api({}, ME_STAFF);
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Abrir: A-101" }));
    const dialog = await screen.findByRole("dialog");
    expect(isDisabled(field("Marca"))).toBe(true);
    expect(within(dialog).queryByRole("button", { name: "Guardar" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Borrar unidad" })).toBeNull();
  });
});

describe("importar y exportar CSV", () => {
  const CSV = "codigo;marca;modelo\nA-1;Kia;Rio\nA-2;Kia;Soul\nA-3;;\n";
  const PREVIEW = { total: 3, valid: 2, errors: [{ row: 4, field: "brand", message: "Falta la marca" }], toCreate: 2, toUpdate: 0, ignoredColumns: ["extra"], errorCount: 1 };
  const csvFile = (text = CSV, name = "stock.csv") => new File([text], name, { type: "text/csv" });
  const pick = (file: File) => fireEvent.change(screen.getByLabelText("Archivo CSV"), { target: { files: [file] } });
  const gotoImport = async () => {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "Importar y exportar" }));
  };

  it("previsualiza y aplica: con errores, todo o nada no deja aplicar; solo las válidas sí", async () => {
    api({
      "POST /api/merchant/vehicles/import/preview": () => PREVIEW,
      "POST /api/merchant/vehicles/import/apply": () => ({ ...PREVIEW, applied: true, created: 2, updated: 0 }),
    });
    await gotoImport();
    const apply = () => screen.getByRole("button", { name: "Aplicar importación" }) as HTMLButtonElement;
    expect(apply().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(true);
    pick(csvFile());
    await waitFor(() => expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText("Primero previsualiza el archivo.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previsualizar" }));
    const view = await screen.findByRole("region", { name: "Vista previa" });
    expect(sent("POST", "/api/merchant/vehicles/import/preview")[0]!.body).toEqual({ csv: CSV });
    expect(within(view).getByText("A crear").nextSibling?.textContent).toBe("2");
    expect(within(view).getByText("Columnas ignoradas: extra")).toBeTruthy();
    const errors = within(view).getByRole("table", { name: "Errores de la importación" });
    expect(within(errors).getByText("Falta la marca")).toBeTruthy();
    // todo o nada + errores: no se aplica
    expect(apply().disabled).toBe(true);
    expect(screen.getByText(/elegiste todo o nada/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Solo las válidas/ }));
    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());
    await waitFor(() => expect(sent("POST", "/api/merchant/vehicles/import/apply")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/vehicles/import/apply")[0]!.body).toEqual({ csv: CSV, mode: "valid_only" });
    expect(await screen.findByText("Importación lista: 2 creadas y 0 actualizadas.")).toBeTruthy();
    expect(screen.getByText("1 filas con error no se importaron.")).toBeTruthy();
    // después de aplicar hay que previsualizar de nuevo
    expect(apply().disabled).toBe(true);
  });

  it("todo o nada sin errores aplica con ese modo", async () => {
    api({
      "POST /api/merchant/vehicles/import/preview": () => ({ ...PREVIEW, errors: [], errorCount: 0, valid: 3, toCreate: 3 }),
      "POST /api/merchant/vehicles/import/apply": () => ({ ...PREVIEW, errors: [], errorCount: 0, applied: true, created: 3, updated: 0 }),
    });
    await gotoImport();
    pick(csvFile());
    await waitFor(() => expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Previsualizar" }));
    await screen.findByRole("region", { name: "Vista previa" });
    fireEvent.click(screen.getByRole("button", { name: "Aplicar importación" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/vehicles/import/apply")[0]?.body).toEqual({ csv: CSV, mode: "all_or_nothing" }));
  });

  it("cambiar de archivo descarta la vista previa: no se aplica un contenido que no se previsualizó", async () => {
    api({ "POST /api/merchant/vehicles/import/preview": () => ({ ...PREVIEW, errors: [], errorCount: 0, valid: 3 }) });
    await gotoImport();
    pick(csvFile());
    await waitFor(() => expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Previsualizar" }));
    await screen.findByRole("region", { name: "Vista previa" });
    expect((screen.getByRole("button", { name: "Aplicar importación" }) as HTMLButtonElement).disabled).toBe(false);
    pick(csvFile("codigo\nB-1\n", "otro.csv"));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Vista previa" })).toBeNull());
    expect((screen.getByRole("button", { name: "Aplicar importación" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("rechaza en el navegador un archivo de más de 2 MB, sin enviar nada", async () => {
    api();
    await gotoImport();
    const big = csvFile("codigo\n");
    Object.defineProperty(big, "size", { value: 2 * 1024 * 1024 + 1 });
    pick(big);
    expect(await screen.findByText("El archivo pesa más de 2 MB.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(true);
    expect(sent("POST", "/api/merchant/vehicles/import/preview")).toHaveLength(0);
  });

  it("un archivo ilegible para el servidor se explica", async () => {
    api({ "POST /api/merchant/vehicles/import/preview": () => json({ error: "unprocessable", reason: "csv_invalid", message: "x" }, 422) });
    await gotoImport();
    pick(csvFile());
    await waitFor(() => expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Previsualizar" }));
    expect(await screen.findByText(/No pudimos leer el archivo/)).toBeTruthy();
  });

  it("con muchos errores avisa cuántos se muestran de cuántos", async () => {
    const errors = Array.from({ length: 100 }, (_, i) => ({ row: i + 2, field: "year", message: "Año inválido" }));
    api({ "POST /api/merchant/vehicles/import/preview": () => ({ ...PREVIEW, errors, errorCount: 130 }) });
    await gotoImport();
    pick(csvFile());
    await waitFor(() => expect((screen.getByRole("button", { name: "Previsualizar" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Previsualizar" }));
    expect(await screen.findByText("Se muestran los primeros 100 de 130 errores.")).toBeTruthy();
  });

  it("exporta el CSV del servidor y descarga la plantilla", async () => {
    const created: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => (created.push(b), "blob:x")) as never;
    URL.revokeObjectURL = vi.fn() as never;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    api({ "GET /api/merchant/vehicles/export.csv": () => new Response("﻿codigo;marca\r\nA-1;Kia\r\n", { headers: { "content-type": "text/csv; charset=utf-8" } }) });
    await gotoImport();
    fireEvent.click(screen.getByRole("button", { name: "Exportar CSV" }));
    await waitFor(() => expect(sent("GET", "/api/merchant/vehicles/export.csv")).toHaveLength(1));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(await created[0]!.text()).toContain("A-1;Kia");
    fireEvent.click(screen.getByRole("button", { name: "Descargar plantilla de ejemplo" }));
    await waitFor(() => expect(created).toHaveLength(2));
    const template = await created[1]!.text();
    expect(template).toContain("codigo;marca;modelo");
    expect(template).toContain("12.990.000");
  });
});

describe("ajustes", () => {
  it("el administrador guarda los ajustes", async () => {
    api({ "PATCH /api/merchant/vehicle-settings": (b) => ({ ...SETTINGS, settings: { ...SETTINGS.settings, ...b } }) });
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }));
    expect(field("Aviso de precios (español)").value).toBe("Precios referenciales");
    fireEvent.click(screen.getByRole("switch", { name: /Mostrar precios/ }));
    type("Aviso de precios (inglés)", "Reference prices");
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajustes" }));
    await waitFor(() => expect(sent("PATCH", "/api/merchant/vehicle-settings")).toHaveLength(1));
    expect(sent("PATCH", "/api/merchant/vehicle-settings")[0]!.body).toEqual({
      enabled: true,
      showPrices: false,
      priceDisclaimerEs: "Precios referenciales",
      priceDisclaimerEn: "Reference prices",
    });
  });

  it("valida el largo del aviso", async () => {
    api();
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }));
    type("Aviso de precios (español)", "x".repeat(401));
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajustes" }));
    expect(await screen.findByText("Máximo 400 caracteres.")).toBeTruthy();
    expect(sent("PATCH", "/api/merchant/vehicle-settings")).toHaveLength(0);
  });

  it("el equipo los ve pero no los cambia", async () => {
    api({}, ME_STAFF);
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }));
    expect(isDisabled(field("Aviso de precios (español)"))).toBe(true);
    expect(screen.queryByRole("button", { name: "Guardar ajustes" })).toBeNull();
  });

  it("avisa cuando el agente todavía no ofrece el inventario", async () => {
    api({ "GET /api/merchant/vehicle-settings": () => ({ ...SETTINGS, settings: { ...SETTINGS.settings, enabled: false } }) });
    await open();
    expect(await screen.findByText(/todavía no ofrece tu inventario/)).toBeTruthy();
  });
});
