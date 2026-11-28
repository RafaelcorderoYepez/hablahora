// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseSite, currentSite } from "./site.js";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

// Pedidos en la consola: módulo, tablero en vivo, historial, ajustes y contador del menú.

const SITE = "00000000-0000-4000-8000-000000000002";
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
const SETTINGS = {
  settings: {
    enabled: true,
    accepting: true,
    allowedTypes: ["pickup", "dine_in", "delivery"],
    prepMinutes: 25,
    deliveryFee: 2500,
    deliveryMinOrder: 8000,
    deliveryAreas: "Providencia, Ñuñoa",
    maxOrderTotal: null,
  },
  moduleEnabled: true,
  currency: "CLP",
};

let seq = 0;
function order(over: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-00000000${String(seq).padStart(4, "0")}`,
    locationId: SITE,
    number: 10 + seq,
    type: "pickup",
    status: "new",
    customerId: null,
    conversationId: null,
    contactName: "Rosa Díaz",
    contactPhone: "+56911112222",
    contactEmail: null,
    tableId: null,
    tableName: null,
    deliveryAddress: null,
    deliveryNotes: null,
    requestedFor: null,
    subtotal: 21000,
    deliveryFee: 0,
    total: 21000,
    currency: "CLP",
    notes: null,
    expiresAt: null,
    cancelReason: null,
    placedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    items: [
      {
        id: `i${seq}`,
        itemId: "m1",
        name: "Pizza Margarita",
        nameEn: "Margherita Pizza",
        unitPrice: 10500,
        quantity: 2,
        lineTotal: 21000,
        options: [{ optionId: "o1", group: "Tamaño", groupEn: "Size", name: "Grande", nameEn: "Large", priceDelta: 2000 }],
        notes: null,
      },
    ],
    ...over,
  };
}

let board: ReturnType<typeof order>[] = [];
let history: ReturnType<typeof order>[] = [];
let count = 0;

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN, business: object = BUSINESS) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => business,
    "GET /api/merchant/conversations/handoff-count": () => ({ count: 0 }),
    "GET /api/merchant/orders/settings": () => SETTINGS,
    "GET /api/merchant/orders/count": () => ({ count }),
    "GET /api/merchant/orders": (_b, url) => ({ items: (url.searchParams.get("status") ?? "").includes("completed") ? history : board }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

const detail = (o: ReturnType<typeof order>, extra: unknown[] = []) => ({
  ...o,
  events: [{ id: 1, event: "placed", actor: "agent", payload: {}, createdAt: o.placedAt }, ...extra],
});

beforeEach(() => {
  setupBrowser();
  seq = 0;
  board = [];
  history = [];
  count = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nav = () => screen.getByRole("navigation", { name: "Menú" });
const column = (name: string) => screen.getByRole("region", { name: new RegExp(`^${name}`) });

describe("módulo de pedidos: la consola sin y con el módulo", () => {
  it("sin el módulo, el menú es el de siempre: sin Pedidos ni Menú y sin pedir el contador", async () => {
    api({}, ME_ADMIN, { ...BUSINESS, modules: ["booking"] });
    renderAt("/");
    await screen.findByRole("link", { name: "Reservas" });
    expect(within(nav()).queryByRole("link", { name: /^Pedidos/ })).toBeNull();
    expect(within(nav()).queryByRole("link", { name: "Menú" })).toBeNull();
    expect(sent("GET", "/api/merchant/orders/count")).toHaveLength(0);
  });

  it("sin el módulo, las direcciones /pedidos y /menu llevan al inicio", async () => {
    api({}, ME_ADMIN, { ...BUSINESS, modules: ["booking"] });
    renderAt("/pedidos");
    expect(await screen.findByRole("heading", { level: 1, name: /Hola/ }, SLOW)).toBeTruthy();
    expect(sent("GET", "/api/merchant/orders")).toHaveLength(0);
    cleanup();
    renderAt("/menu");
    expect(await screen.findByRole("heading", { level: 1, name: /Hola/ }, SLOW)).toBeTruthy();
    expect(sent("GET", "/api/merchant/menu")).toHaveLength(0);
  });

  it("con el módulo aparecen Pedidos y Menú en el menú", async () => {
    api();
    renderAt("/pedidos");
    expect(await screen.findByRole("heading", { level: 1, name: "Pedidos" }, SLOW)).toBeTruthy();
    expect(within(nav()).getByRole("link", { name: /^Pedidos/ })).toBeTruthy();
    expect(within(nav()).getByRole("link", { name: "Menú" })).toBeTruthy();
  });
});

describe("tablero de pedidos", () => {
  it("muestra los pedidos en su columna con tipo, destino, contacto, productos, notas y total", async () => {
    board = [
      order({ status: "new", number: 31, notes: "Sin cebolla" }),
      order({ status: "new", number: 30, type: "dine_in", tableName: "Mesa 4" }),
      order({ status: "preparing", number: 28, type: "delivery", deliveryAddress: "Av. Italia 1234, Ñuñoa", deliveryNotes: "Timbre 3", deliveryFee: 2500, total: 23500 }),
      order({ status: "ready", number: 27, requestedFor: "2026-10-14T23:30:00.000Z" }),
    ];
    api();
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    const nuevos = within(column("Nuevos"));
    expect(nuevos.getAllByRole("article")).toHaveLength(2);
    // el más antiguo primero (el 30 llegó antes que el 31 en el mismo minuto: mismo placedAt, queda estable)
    expect(nuevos.getByRole("article", { name: "Pedido #31" })).toBeTruthy();
    expect(nuevos.getByText("Sin cebolla")).toBeTruthy();
    expect(nuevos.getAllByText(/Rosa Díaz/).length).toBe(2);
    expect(nuevos.getByText("Mesa Mesa 4")).toBeTruthy();
    expect(nuevos.getAllByText("hace 5 min").length).toBe(2);
    expect(nuevos.getAllByText(/Pizza Margarita/).length).toBe(2);
    expect(nuevos.getAllByText("Tamaño: Grande (+$2.000)").length).toBe(2);
    expect(nuevos.getAllByText("$21.000").length).toBe(2);

    const prep = within(column("En preparación"));
    expect(prep.getByText("Av. Italia 1234, Ñuñoa")).toBeTruthy();
    expect(prep.getByText("Timbre 3")).toBeTruthy();
    expect(prep.getByText("Delivery")).toBeTruthy();
    expect(prep.getByText("$23.500")).toBeTruthy();

    const listos = within(column("Listos"));
    expect(listos.getByText(/^Para:/)).toBeTruthy();
  }, 30_000);

  it("columnas vacías dicen Sin pedidos y los nombres salen en inglés si la consola está en inglés", async () => {
    board = [order({ status: "new" })];
    api({ "GET /api/me": () => ({ ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } }) });
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /New/ }, SLOW);
    expect(within(column("Preparing")).getByText("No orders")).toBeTruthy();
    expect(within(column("New")).getByText(/Margherita Pizza/)).toBeTruthy();
    expect(within(column("New")).getByText("Size: Large (+$2,000)".replace(",", "."))).toBeTruthy();
    expect(screen.getByRole("tab", { name: "History" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Accepting orders" })).toBeTruthy();
  }, 30_000);

  it("botones del siguiente estado según el estado, para el administrador y para el staff", async () => {
    board = [order({ status: "new", number: 41 }), order({ status: "preparing", number: 42 }), order({ status: "ready", number: 43 })];
    api();
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    const buttons = (n: number) => within(screen.getByRole("article", { name: `Pedido #${n}` })).getAllByRole("button").map((b) => b.textContent);
    expect(buttons(41)).toEqual(["Preparar", "Cancelar pedido", "Ver detalle"]);
    expect(buttons(42)).toEqual(["Marcar listo", "Cancelar pedido", "Ver detalle"]);
    expect(buttons(43)).toEqual(["Completar", "Cancelar pedido", "Ver detalle"]);
    cleanup();

    api({}, ME_STAFF);
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    // el staff también cambia estados
    expect(buttons(41)).toEqual(["Preparar", "Cancelar pedido", "Ver detalle"]);
  }, 30_000);

  it("Preparar llama a la API con el estado y vuelve a pedir el tablero", async () => {
    const o = order({ status: "new", number: 51 });
    board = [o];
    api({
      [`POST /api/merchant/orders/${o.id}/status`]: (body) => {
        board = [{ ...o, status: body.status }];
        return detail(board[0]!);
      },
    });
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    fireEvent.click(within(screen.getByRole("article", { name: "Pedido #51" })).getByRole("button", { name: "Preparar" }));
    await waitFor(() => expect(sent("POST", `/api/merchant/orders/${o.id}/status`)[0]?.body).toEqual({ status: "preparing" }));
    await waitFor(() => expect(within(column("En preparación")).getByRole("article", { name: "Pedido #51" })).toBeTruthy());
    expect(within(column("Nuevos")).queryByRole("article")).toBeNull();
  }, 30_000);

  it("cancelar exige el motivo: sin motivo no se envía; con motivo, sí", async () => {
    const o = order({ status: "preparing", number: 61 });
    board = [o];
    api({
      [`POST /api/merchant/orders/${o.id}/status`]: (body) => {
        board = [];
        return detail({ ...o, status: body.status, cancelReason: body.reason } as never);
      },
    });
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    fireEvent.click(within(screen.getByRole("article", { name: "Pedido #61" })).getByRole("button", { name: "Cancelar pedido" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Cancelar pedido #61" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar el pedido" }));
    expect(await within(dialog).findByText("Indica el motivo de la cancelación.")).toBeTruthy();
    expect(sent("POST", `/api/merchant/orders/${o.id}/status`)).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText("Motivo de la cancelación"), { target: { value: "Se acabó la masa" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancelar el pedido" }));
    await waitFor(() => expect(sent("POST", `/api/merchant/orders/${o.id}/status`)[0]?.body).toEqual({ status: "cancelled", reason: "Se acabó la masa" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pedido #61" })).toBeNull());
  }, 30_000);

  it("un cambio de estado rechazado (otro del equipo ya lo movió) explica y deja ver el estado real", async () => {
    const o = order({ status: "new", number: 71 });
    board = [o];
    api({
      [`POST /api/merchant/orders/${o.id}/status`]: () => {
        board = [{ ...o, status: "preparing" }];
        return json({ error: "conflict", reason: "order_invalid_transition", message: "x" }, 409);
      },
    });
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    fireEvent.click(within(screen.getByRole("article", { name: "Pedido #71" })).getByRole("button", { name: "Preparar" }));
    expect(await screen.findByText("El pedido ya cambió de estado. Mira el tablero actualizado.")).toBeTruthy();
    await waitFor(() => expect(within(column("En preparación")).getByRole("article", { name: "Pedido #71" })).toBeTruthy());
  }, 30_000);

  it("el detalle muestra el historial de eventos con quién lo hizo", async () => {
    const o = order({ status: "preparing", number: 81, contactEmail: "rosa@example.com" });
    board = [o];
    api({
      [`GET /api/merchant/orders/${o.id}`]: () =>
        detail(o, [{ id: 2, event: "preparing", actor: "staff:u-camila", payload: {}, createdAt: new Date().toISOString() }]),
    });
    renderAt("/pedidos");
    await screen.findByRole("heading", { level: 2, name: /Nuevos/ }, SLOW);
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle: Pedido #81" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Historial del pedido")).toBeTruthy();
    expect(within(dialog).getByText(/Agente/)).toBeTruthy();
    expect(within(dialog).getByText(/Equipo/)).toBeTruthy();
    expect(within(dialog).getByText(/rosa@example.com/)).toBeTruthy();
    expect(within(dialog).getByText("Subtotal")).toBeTruthy();
  }, 30_000);
});

describe("interruptor Recibiendo pedidos", () => {
  it("lo cambia el administrador y el staff; cerrado se explica", async () => {
    let accepting = true;
    const post: Handler = (body) => {
      accepting = body.accepting;
      return { ...SETTINGS, settings: { ...SETTINGS.settings, accepting } };
    };
    api({ "POST /api/merchant/orders/accepting": post });
    renderAt("/pedidos");
    const sw = await screen.findByRole("switch", { name: "Recibiendo pedidos" }, SLOW);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Abierto: el agente toma pedidos nuevos.")).toBeTruthy();
    fireEvent.click(sw);
    await waitFor(() => expect(sent("POST", "/api/merchant/orders/accepting")[0]?.body).toEqual({ accepting: false }));
    expect(await screen.findByText("Cerrado: el agente avisa que no se reciben pedidos.")).toBeTruthy();
    cleanup();

    accepting = false;
    api({ "POST /api/merchant/orders/accepting": post, "GET /api/merchant/orders/settings": () => ({ ...SETTINGS, settings: { ...SETTINGS.settings, accepting } }) }, ME_STAFF);
    renderAt("/pedidos");
    const swStaff = await screen.findByRole("switch", { name: "Recibiendo pedidos" }, SLOW);
    expect((swStaff as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(swStaff);
    await waitFor(() => expect(sent("POST", "/api/merchant/orders/accepting").at(-1)?.body).toEqual({ accepting: true }));
  }, 30_000);

  it("con el sitio apagado avisa y lleva a Ajustes", async () => {
    api({ "GET /api/merchant/orders/settings": () => ({ ...SETTINGS, settings: { ...SETTINGS.settings, enabled: false } }) });
    renderAt("/pedidos");
    expect(await screen.findByText(/Los pedidos están apagados en este sitio/, {}, SLOW)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Actívalos en Ajustes" }));
    expect(await screen.findByRole("heading", { name: "Ajustes de pedidos" })).toBeTruthy();
  }, 30_000);
});

describe("en vivo: refresco, contador del menú y sonido", () => {
  let beeps = 0;
  let resumed = 0;
  beforeEach(() => {
    beeps = 0;
    resumed = 0;
    class FakeAudioContext {
      currentTime = 0;
      destination = {};
      resume() {
        resumed += 1;
        return Promise.resolve();
      }
      createOscillator() {
        return { type: "", frequency: { value: 0 }, connect() {}, start: () => void (beeps += 1), stop() {} };
      }
      createGain() {
        return { gain: { value: 0 }, connect() {} };
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  });

  const tick = async (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("cada ~10 s el tablero se actualiza solo y el contador del menú cada ~15 s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    board = [order({ status: "new", number: 91 })];
    count = 1;
    api();
    renderAt("/pedidos");
    await screen.findByRole("article", { name: "Pedido #91" }, SLOW);
    expect(await within(nav()).findByLabelText("1 pedidos nuevos")).toBeTruthy();
    const boardCalls = () => sent("GET", "/api/merchant/orders").length;
    const before = boardCalls();

    board = [order({ status: "new", number: 91 }), order({ status: "new", number: 92 })];
    count = 2;
    await tick(10_500);
    expect(boardCalls()).toBeGreaterThan(before);
    expect(await screen.findByRole("article", { name: "Pedido #92" })).toBeTruthy();
    await tick(5_500);
    expect(await within(nav()).findByLabelText("2 pedidos nuevos")).toBeTruthy();
  }, 30_000);

  it("el sonido está apagado por defecto: llega un pedido y no suena", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    board = [order({ status: "new", number: 101 })];
    api();
    renderAt("/pedidos");
    const sw = await screen.findByRole("switch", { name: "Sonido al llegar un pedido" }, SLOW);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await screen.findByRole("article", { name: "Pedido #101" });
    board = [...board, order({ status: "new", number: 102 })];
    await tick(10_500);
    expect(await screen.findByRole("article", { name: "Pedido #102" })).toBeTruthy();
    expect(beeps).toBe(0);
  }, 30_000);

  it("con el sonido encendido suena solo cuando sube el número de nuevos (no al cargar ni al bajar) y se guarda por usuario", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    board = [order({ status: "new", number: 111 })];
    api();
    renderAt("/pedidos");
    const sw = await screen.findByRole("switch", { name: "Sonido al llegar un pedido" }, SLOW);
    await screen.findByRole("article", { name: "Pedido #111" });
    fireEvent.click(sw);
    expect(resumed).toBeGreaterThan(0);
    expect(localStorage.getItem("hablahora.orders.sound.u-valeria")).toBe("1");
    expect(beeps).toBe(0);

    // otro pedido nuevo: suena (dos tonos)
    board = [...board, order({ status: "new", number: 112 })];
    await tick(10_500);
    await screen.findByRole("article", { name: "Pedido #112" });
    expect(beeps).toBe(2);

    // baja el número: no suena
    board = [board[1]!];
    await tick(10_500);
    await waitFor(() => expect(screen.queryByRole("article", { name: "Pedido #111" })).toBeNull());
    expect(beeps).toBe(2);
  }, 30_000);

  it("al cambiar de sitio no suena aunque el otro sitio tenga más pedidos nuevos", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const OTHER = "00000000-0000-4000-8000-000000000003";
    localStorage.setItem("hablahora.orders.sound.u-valeria", "1");
    const boards: Record<string, ReturnType<typeof order>[]> = {
      [SITE]: [order({ status: "new", number: 121 })],
      [OTHER]: [order({ status: "new", number: 131 }), order({ status: "new", number: 132 }), order({ status: "new", number: 133 })],
    };
    api({
      "GET /api/merchant/locations": () => ({
        items: [
          { id: SITE, name: "Centro", address: null, webChatSlug: "trattoria", chatEnabled: true },
          { id: OTHER, name: "Norte", address: null, webChatSlug: null, chatEnabled: false },
        ],
        maxLocations: 3,
      }),
      "GET /api/merchant/orders": (_b, url) => ({ items: (url.searchParams.get("status") ?? "").includes("completed") ? [] : boards[currentSite() ?? SITE] ?? [] }),
    });
    renderAt("/pedidos");
    await screen.findByRole("article", { name: "Pedido #121" }, SLOW);
    await act(async () => {
      chooseSite("t1", OTHER);
    });
    await screen.findByRole("article", { name: "Pedido #131" }, SLOW);
    await tick(10_500);
    expect(beeps).toBe(0);
  }, 30_000);

  it("la preferencia de sonido guardada se recuerda al volver a abrir la página", async () => {
    localStorage.setItem("hablahora.orders.sound.u-valeria", "1");
    api();
    renderAt("/pedidos");
    const sw = await screen.findByRole("switch", { name: "Sonido al llegar un pedido" }, SLOW);
    expect(sw.getAttribute("aria-checked")).toBe("true");
  }, 30_000);
});

describe("historial", () => {
  it("lista completados y cancelados de hoy, pide el rango acotado y valida las fechas", async () => {
    history = [order({ status: "completed", number: 5 }), order({ status: "cancelled", number: 4, cancelReason: "x" })];
    api();
    renderAt("/pedidos");
    fireEvent.click(await screen.findByRole("tab", { name: "Historial" }, SLOW));
    expect(await screen.findByText("Pedido #5")).toBeTruthy();
    expect(screen.getByText("Pedido #4")).toBeTruthy();
    expect(screen.getByText("Completado")).toBeTruthy();
    expect(screen.getByText("Cancelado")).toBeTruthy();
    const call = sent("GET", "/api/merchant/orders").find((c) => c.url.searchParams.get("status") === "completed,cancelled")!;
    const from = call.url.searchParams.get("from")!;
    const to = call.url.searchParams.get("to")!;
    expect(Date.parse(to) - Date.parse(from)).toBeGreaterThanOrEqual(23 * 3_600_000);
    expect(Date.parse(to) - Date.parse(from)).toBeLessThanOrEqual(25 * 3_600_000);

    const before = sent("GET", "/api/merchant/orders").length;
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2020-01-01" } });
    expect(await screen.findByText("El rango puede ser de hasta 93 días.")).toBeTruthy();
    expect(sent("GET", "/api/merchant/orders")).toHaveLength(before);
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "2019-12-01" } });
    expect(await screen.findByText("La fecha final no puede ser anterior a la inicial.")).toBeTruthy();
  }, 30_000);

  it("un rango sin pedidos lo dice", async () => {
    api();
    renderAt("/pedidos");
    fireEvent.click(await screen.findByRole("tab", { name: "Historial" }, SLOW));
    expect(await screen.findByText("No hay pedidos completados ni cancelados en ese rango.")).toBeTruthy();
  }, 30_000);
});

describe("ajustes de pedidos", () => {
  it("el administrador guarda los ajustes con los montos en pesos y el máximo vacío es sin tope", async () => {
    api({ "PUT /api/merchant/orders/settings": (body) => ({ ...SETTINGS, settings: { ...SETTINGS.settings, ...body } }) });
    renderAt("/pedidos");
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }, SLOW));
    const form = await screen.findByRole("heading", { name: "Ajustes de pedidos" });
    expect(form).toBeTruthy();
    expect((screen.getByLabelText("Costo de envío") as HTMLInputElement).value).toBe("2.500");
    fireEvent.change(screen.getByLabelText("Tiempo de preparación (minutos)"), { target: { value: "40" } });
    fireEvent.change(screen.getByLabelText("Costo de envío"), { target: { value: "3.000" } });
    fireEvent.change(screen.getByLabelText("Tope del total de un pedido"), { target: { value: "150.000" } });
    fireEvent.click(screen.getByLabelText("Mesa"));
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajustes" }));
    await waitFor(() => expect(sent("PUT", "/api/merchant/orders/settings")).toHaveLength(1));
    expect(sent("PUT", "/api/merchant/orders/settings")[0]!.body).toEqual({
      enabled: true,
      allowedTypes: ["pickup", "delivery"],
      prepMinutes: 40,
      deliveryFee: 3000,
      deliveryMinOrder: 8000,
      maxOrderTotal: 150000,
      deliveryAreas: "Providencia, Ñuñoa",
    });
    expect(await screen.findByText("Guardado.")).toBeTruthy();
  }, 30_000);

  it("valida: sin tipos, minutos fuera de rango y montos inválidos no envían nada", async () => {
    api();
    renderAt("/pedidos");
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }, SLOW));
    await screen.findByRole("heading", { name: "Ajustes de pedidos" });
    fireEvent.change(screen.getByLabelText("Tiempo de preparación (minutos)"), { target: { value: "999" } });
    fireEvent.change(screen.getByLabelText("Costo de envío"), { target: { value: "abc" } });
    for (const label of ["Retiro", "Mesa", "Delivery"]) fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(screen.getByRole("button", { name: "Guardar ajustes" }));
    expect(await screen.findByText("Escribe minutos enteros, de 0 a 480.")).toBeTruthy();
    expect(screen.getByText("Elige al menos un tipo de pedido.")).toBeTruthy();
    expect(sent("PUT", "/api/merchant/orders/settings")).toHaveLength(0);
  }, 30_000);

  it("el staff ve los ajustes sin poder cambiarlos; sin el módulo en el negocio se avisa", async () => {
    api({}, ME_STAFF);
    renderAt("/pedidos");
    fireEvent.click(await screen.findByRole("tab", { name: "Ajustes" }, SLOW));
    await screen.findByRole("heading", { name: "Ajustes de pedidos" });
    expect(screen.getByLabelText("Tiempo de preparación (minutos)").matches(":disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Guardar ajustes" })).toBeNull();
    cleanup();

    api({ "GET /api/merchant/orders/settings": () => ({ ...SETTINGS, moduleEnabled: false }) });
    renderAt("/pedidos");
    expect(await screen.findByText("El módulo de pedidos no está activo en este negocio.", {}, SLOW)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Recibiendo pedidos" }) as HTMLButtonElement).disabled).toBe(true);
  }, 30_000);
});
