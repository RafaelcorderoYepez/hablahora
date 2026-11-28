// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Menú de pedidos en la consola: categorías, productos, grupos de opciones y "agotado hoy".

const SLOW = { timeout: 8000 };
const BUSINESS = {
  name: "Trattoria",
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
  webChatSlug: "trattoria",
  chatEnabled: true,
  chatSettings: { palette: "pacifico", accent: null, appearance: "auto", tint: false, texture: "none", welcome: { es: null, en: null } },
  businessType: { key: "restaurante", name: "Restaurante", nameEn: "Restaurant", bookingModel: "staff", staffLabel: { es: { one: "Mesero", other: "Meseros" }, en: { one: "Waiter", other: "Waiters" } }, hiddenPages: [] },
  modules: ["booking", "orders"],
};
const C1 = "00000000-0000-4000-8000-0000000000c1";
const C2 = "00000000-0000-4000-8000-0000000000c2";
const I1 = "00000000-0000-4000-8000-0000000000e1";
const I2 = "00000000-0000-4000-8000-0000000000e2";
const I3 = "00000000-0000-4000-8000-0000000000e3";
const G1 = "00000000-0000-4000-8000-0000000000f1";
const O1 = "00000000-0000-4000-8000-0000000000a1";
const O2 = "00000000-0000-4000-8000-0000000000a2";

const item = (over: Record<string, unknown>) => ({
  categoryId: C1,
  nameEn: null,
  description: null,
  descriptionEn: null,
  isActive: true,
  soldOut: false,
  sortOrder: 0,
  optionGroups: [],
  ...over,
});
const tree = () => ({
  categories: [
    {
      id: C1,
      name: "Pizzas",
      nameEn: "Pizzas",
      sortOrder: 0,
      isActive: true,
      items: [
        item({
          id: I1,
          name: "Margarita",
          nameEn: "Margherita",
          description: "Tomate y albahaca",
          price: 9500,
          optionGroups: [
            {
              id: G1,
              itemId: I1,
              name: "Tamaño",
              nameEn: "Size",
              minSelect: 1,
              maxSelect: 1,
              sortOrder: 0,
              options: [
                { id: O1, groupId: G1, name: "Mediana", nameEn: null, priceDelta: 0, isActive: true, sortOrder: 0 },
                { id: O2, groupId: G1, name: "Grande", nameEn: "Large", priceDelta: 2000, isActive: true, sortOrder: 1 },
              ],
            },
          ],
        }),
        item({ id: I2, name: "Pepperoni", price: 11000, soldOut: true }),
      ],
    },
    { id: C2, name: "Bebidas", nameEn: null, sortOrder: 1, isActive: false, items: [item({ id: I3, categoryId: C2, name: "Coca-Cola", price: 2000, isActive: false })] },
  ],
});

let menu = tree();

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN, business: object = BUSINESS) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => business,
    "GET /api/merchant/conversations/handoff-count": () => ({ count: 0 }),
    "GET /api/merchant/orders/count": () => ({ count: 0 }),
    "GET /api/merchant/menu": () => menu,
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

beforeEach(() => {
  setupBrowser();
  menu = tree();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openItem = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^Editar producto: ${name}$`) }, SLOW));
  return screen.findByRole("dialog");
};

describe("menú: lectura", () => {
  it("lista categorías y productos con precio en pesos, estado y grupos de opciones", async () => {
    api();
    renderAt("/menu");
    const pizzas = await screen.findByRole("region", { name: /Pizzas/ }, SLOW);
    expect(within(pizzas).getByText("$9.500")).toBeTruthy();
    expect(within(pizzas).getByText("Tomate y albahaca")).toBeTruthy();
    expect(within(pizzas).getByText(/1 grupo de opciones/)).toBeTruthy();
    expect(within(pizzas).getByText("Agotado")).toBeTruthy();
    expect((within(pizzas).getByLabelText("Agotado hoy: Pepperoni") as HTMLInputElement).checked).toBe(true);
    const bebidas = screen.getByRole("region", { name: /Bebidas/ });
    expect(within(bebidas).getAllByText("Inactivo").length).toBe(2);
  }, 30_000);

  it("en dólares los precios llevan centavos", async () => {
    menu = { categories: [{ ...tree().categories[0]!, items: [item({ id: I1, name: "Burger", price: 1850 })] }] } as never;
    api({}, ME_ADMIN, { ...BUSINESS, country: "US", currency: "USD" });
    renderAt("/menu");
    expect(await screen.findByText("$18.50", {}, SLOW)).toBeTruthy();
  }, 30_000);

  it("sin categorías explica cómo empezar; en inglés todo cambia", async () => {
    menu = { categories: [] };
    api({ "GET /api/me": () => ({ ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } }) });
    renderAt("/menu");
    expect(await screen.findByText("There are no categories yet. Create one to start building the menu.", {}, SLOW)).toBeTruthy();
    expect(screen.getByRole("button", { name: "New category" })).toBeTruthy();
  }, 30_000);
});

describe("menú: categorías", () => {
  it("crear una categoría exige nombre y envía los datos", async () => {
    api({
      "POST /api/merchant/menu/categories": (body) => {
        menu = { categories: [...menu.categories, { id: "c3", sortOrder: 2, items: [], ...body }] } as never;
        return json({ id: "c3", ...body }, 201);
      },
    });
    renderAt("/menu");
    fireEvent.click(await screen.findByRole("button", { name: "Nueva categoría" }, SLOW));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el nombre.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/menu/categories")).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Postres" } });
    fireEvent.change(within(dialog).getByLabelText("Nombre en inglés"), { target: { value: "Desserts" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/menu/categories")[0]?.body).toEqual({ name: "Postres", nameEn: "Desserts", sortOrder: 0, isActive: true }));
    expect(await screen.findByRole("region", { name: /Postres/ })).toBeTruthy();
  }, 30_000);

  it("editar y eliminar (con confirmación)", async () => {
    api({
      [`PATCH /api/merchant/menu/categories/${C1}`]: (body) => ({ ...menu.categories[0], ...body }),
      [`DELETE /api/merchant/menu/categories/${C1}`]: () => new Response(null, { status: 204 }),
    });
    renderAt("/menu");
    fireEvent.click(await screen.findByRole("button", { name: "Editar categoría: Pizzas" }, SLOW));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Pizzas al horno" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/menu/categories/${C1}`)[0]?.body).toMatchObject({ name: "Pizzas al horno" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(await screen.findByRole("button", { name: "Editar categoría: Pizzas" }));
    const again = await screen.findByRole("dialog");
    fireEvent.click(within(again).getByRole("button", { name: "Eliminar categoría" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText('¿Eliminar la categoría "Pizzas"?')).toBeTruthy();
    expect(sent("DELETE", `/api/merchant/menu/categories/${C1}`)).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/menu/categories/${C1}`)).toHaveLength(1));
  }, 30_000);

  it("el límite de la carta se explica con su motivo", async () => {
    api({ "POST /api/merchant/menu/categories": () => json({ error: "conflict", reason: "menu_limit_reached", message: "x" }, 409) });
    renderAt("/menu");
    fireEvent.click(await screen.findByRole("button", { name: "Nueva categoría" }, SLOW));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Otra" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(/Llegaste al límite de la carta/)).toBeTruthy();
  }, 30_000);

  it("orders_disabled (módulo apagado en el servidor) también se explica", async () => {
    api({ "POST /api/merchant/menu/categories": () => json({ error: "conflict", reason: "orders_disabled", message: "x" }, 409) });
    renderAt("/menu");
    fireEvent.click(await screen.findByRole("button", { name: "Nueva categoría" }, SLOW));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre"), { target: { value: "Otra" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(/El módulo de pedidos no está activo/)).toBeTruthy();
  }, 30_000);
});

describe("menú: productos", () => {
  it("crear un producto: valida y parsea el precio en pesos ('9.500' → 9500)", async () => {
    const created = item({ id: "00000000-0000-4000-8000-0000000000e9", name: "Cuatro quesos", price: 12000 });
    api({
      "POST /api/merchant/menu/items": () => {
        menu = { categories: [{ ...menu.categories[0]!, items: [...menu.categories[0]!.items, created] }, menu.categories[1]!] } as never;
        return json(created, 201);
      },
    });
    renderAt("/menu");
    const section = await screen.findByRole("region", { name: /Pizzas/ }, SLOW);
    fireEvent.click(within(section).getByRole("button", { name: "Agregar producto" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Guarda el producto para poder agregarle opciones.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el nombre.")).toBeTruthy();
    expect(within(dialog).getByText("Escribe el precio.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Nombre", { selector: "#item-name" }), { target: { value: "Cuatro quesos" } });
    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "12,50" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText(/Escribe un precio válido, por ejemplo 8.500/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "99.999.999" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText(/El precio máximo es \$10\.000\.000/)).toBeTruthy();
    expect(sent("POST", "/api/merchant/menu/items")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "12.000" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/menu/items")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/menu/items")[0]!.body).toEqual({
      categoryId: C1,
      name: "Cuatro quesos",
      nameEn: null,
      description: null,
      descriptionEn: null,
      price: 12000,
      isActive: true,
      sortOrder: 0,
    });
    // tras crear, el panel pasa a editar el producto: ya se le pueden agregar opciones
    expect(await screen.findByRole("heading", { name: "Grupos de opciones" })).toBeTruthy();
  }, 30_000);

  it("en dólares el precio se escribe con decimales ('8.5' → 850) y 'abc' se rechaza", async () => {
    menu = { categories: [tree().categories[0]!] } as never;
    api({ "POST /api/merchant/menu/items": () => json(item({ id: "x1", name: "Burger", price: 850 }), 201) }, ME_ADMIN, { ...BUSINESS, country: "US", currency: "USD" });
    renderAt("/menu");
    const section = await screen.findByRole("region", { name: /Pizzas/ }, SLOW);
    fireEvent.click(within(section).getByRole("button", { name: "Agregar producto" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Nombre", { selector: "#item-name" }), { target: { value: "Burger" } });
    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText(/por ejemplo 8.50/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "8.5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/menu/items")[0]?.body).toMatchObject({ price: 850 }));
  }, 30_000);

  it("editar un producto trae sus datos (precio con formato) y eliminarlo pide confirmación", async () => {
    api({
      [`PATCH /api/merchant/menu/items/${I1}`]: (body) => ({ ...menu.categories[0]!.items[0], ...body }),
      [`DELETE /api/merchant/menu/items/${I1}`]: () => new Response(null, { status: 204 }),
    });
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    expect((within(dialog).getByLabelText("Precio") as HTMLInputElement).value).toBe("9.500");
    expect((within(dialog).getByLabelText("Descripción") as HTMLTextAreaElement).value).toBe("Tomate y albahaca");
    fireEvent.change(within(dialog).getByLabelText("Precio"), { target: { value: "10.000" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/menu/items/${I1}`)[0]?.body).toMatchObject({ price: 10000, name: "Margarita", nameEn: "Margherita" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const again = await openItem("Margarita");
    fireEvent.click(within(again).getByRole("button", { name: "Eliminar producto" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/menu/items/${I1}`)).toHaveLength(1));
  }, 30_000);

  it("'Agotado hoy' de un toque, también para el staff", async () => {
    api({ [`POST /api/merchant/menu/items/${I1}/sold-out`]: (body) => ({ ...menu.categories[0]!.items[0], soldOut: body.soldOut }) }, ME_STAFF);
    renderAt("/menu");
    const box = (await screen.findByLabelText("Agotado hoy: Margarita", {}, SLOW)) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(sent("POST", `/api/merchant/menu/items/${I1}/sold-out`)[0]?.body).toEqual({ soldOut: true }));
  }, 30_000);
});

describe("menú: solo lectura para el staff", () => {
  it("el staff no ve crear ni editar y los campos del producto quedan bloqueados", async () => {
    api({}, ME_STAFF);
    renderAt("/menu");
    await screen.findByRole("region", { name: /Pizzas/ }, SLOW);
    expect(screen.getByText(/Solo los administradores editan el menú/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Nueva categoría" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Agregar producto" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Editar categoría/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Abrir: Margarita" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Precio").matches(":disabled")).toBe(true);
    expect(within(dialog).queryByRole("button", { name: "Guardar" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Agregar grupo" })).toBeNull();
  }, 30_000);
});

describe("menú: grupos de opciones y opciones", () => {
  it("el producto muestra su grupo con sus opciones y precios adicionales", async () => {
    api();
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    const group = within(dialog).getByRole("form", { name: "Grupo: Tamaño" });
    expect((within(group).getByLabelText("Nombre del grupo") as HTMLInputElement).value).toBe("Tamaño");
    expect((within(group).getByLabelText("Elige como máximo") as HTMLInputElement).value).toBe("1");
    expect((within(dialog).getByLabelText("Precio adicional", { selector: `#o-${O2}-delta` }) as HTMLInputElement).value).toBe("2.000");
    expect(within(dialog).getAllByText(/elige 1/).length).toBeGreaterThan(0);
  }, 30_000);

  it("agregar un grupo: el máximo no puede ser menor que el mínimo", async () => {
    api({ [`POST /api/merchant/menu/items/${I1}/option-groups`]: (body) => json({ id: "g2", itemId: I1, sortOrder: 0, options: [], ...body }, 201) });
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar grupo" }));
    const form = await within(dialog).findByRole("form", { name: "Grupo: Nuevo grupo" });
    fireEvent.change(within(form).getByLabelText("Nombre del grupo"), { target: { value: "Extras" } });
    fireEvent.change(within(form).getByLabelText("Elige al menos"), { target: { value: "3" } });
    fireEvent.change(within(form).getByLabelText("Elige como máximo"), { target: { value: "2" } });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar grupo" }));
    expect(await within(form).findByText("El máximo no puede ser menor que el mínimo.")).toBeTruthy();
    expect(sent("POST", `/api/merchant/menu/items/${I1}/option-groups`)).toHaveLength(0);

    fireEvent.change(within(form).getByLabelText("Elige como máximo"), { target: { value: "25" } });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar grupo" }));
    expect(await within(form).findByText("El mínimo va de 0 a 20 y el máximo de 1 a 20.")).toBeTruthy();

    fireEvent.change(within(form).getByLabelText("Elige como máximo"), { target: { value: "3" } });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar grupo" }));
    await waitFor(() => expect(sent("POST", `/api/merchant/menu/items/${I1}/option-groups`)[0]?.body).toEqual({ name: "Extras", nameEn: null, minSelect: 3, maxSelect: 3 }));
  }, 30_000);

  it("agregar una opción con precio adicional y eliminar otra", async () => {
    api({
      [`POST /api/merchant/menu/option-groups/${G1}/options`]: (body) => json({ id: "o9", groupId: G1, sortOrder: 2, ...body }, 201),
      [`DELETE /api/merchant/menu/options/${O1}`]: () => new Response(null, { status: 204 }),
    });
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar opción" }));
    const form = await within(dialog).findByRole("form", { name: "Opción: Agregar opción" });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar opción" }));
    expect(await within(form).findByText("Escribe el nombre.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Nombre de la opción"), { target: { value: "Familiar" } });
    fireEvent.change(within(form).getByLabelText("Precio adicional"), { target: { value: "4.000" } });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar opción" }));
    await waitFor(() => expect(sent("POST", `/api/merchant/menu/option-groups/${G1}/options`)[0]?.body).toEqual({ name: "Familiar", nameEn: null, priceDelta: 4000, isActive: true }));

    const medium = within(dialog).getByRole("form", { name: "Opción: Mediana" });
    fireEvent.click(within(medium).getByRole("button", { name: "Eliminar" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/menu/options/${O1}`)).toHaveLength(1));
  }, 30_000);

  it("una opción sin precio adicional manda 0", async () => {
    api({ [`POST /api/merchant/menu/option-groups/${G1}/options`]: (body) => json({ id: "o9", groupId: G1, sortOrder: 2, ...body }, 201) });
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    fireEvent.click(within(dialog).getByRole("button", { name: "Agregar opción" }));
    const form = await within(dialog).findByRole("form", { name: "Opción: Agregar opción" });
    fireEvent.change(within(form).getByLabelText("Nombre de la opción"), { target: { value: "Chica" } });
    fireEvent.click(within(form).getByRole("button", { name: "Guardar opción" }));
    await waitFor(() => expect(sent("POST", `/api/merchant/menu/option-groups/${G1}/options`)[0]?.body).toMatchObject({ priceDelta: 0 }));
  }, 30_000);

  it("eliminar un grupo pide confirmación", async () => {
    api({ [`DELETE /api/merchant/menu/option-groups/${G1}`]: () => new Response(null, { status: 204 }) });
    renderAt("/menu");
    const dialog = await openItem("Margarita");
    const group = within(dialog).getByRole("form", { name: "Grupo: Tamaño" });
    fireEvent.click(within(group).getByRole("button", { name: "Eliminar" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText('¿Eliminar el grupo "Tamaño"?')).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/menu/option-groups/${G1}`)).toHaveLength(1));
  }, 30_000);
});
