import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OrderStatusChangeInput, QuoteInput, ORDER_TRANSITIONS, type OrderStatus, type OrderTargetStatus } from "@hablahora/contracts";
import {
  createBusinessRecords,
  MerchantError,
  OrderService,
  platform,
  withPlatformWrite,
  type ConversationContext,
  type OrderChange,
  type StaffContext,
} from "../../src/index.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Pedidos contra Postgres real con el rol sin BYPASSRLS. Los otros tests comparten la base: todo se filtra
 * por negocio o por id (nada de conteos absolutos).
 */

let admin: pg.Pool;
let app: pg.Pool;
let now = new Date("2026-11-26T15:00:00Z");
const changes: OrderChange[] = [];
let svc: OrderService;

interface Biz {
  tenantId: string;
  locationId: string;
  location2: string;
  categoryId: string;
  margarita: string; // 9000, grupo Tamaño (1..1) y Extras (0..2)
  mediana: string;
  grande: string; // +3000
  queso: string; // +1000
  tocino: string; // +1500
  aceituna: string; // +500
  tamanoGroup: string;
  extrasGroup: string;
  bebida: string; // 2500
  agotado: string;
  mesa1: string;
}
let A: Biz;
let B: Biz;
const tenants: string[] = [];
const typeKeys: string[] = [];

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

async function addLocation(tenantId: string) {
  const { rows } = await admin.query(
    "INSERT INTO locations (tenant_id, name, timezone, web_chat_slug) VALUES ($1, 'Segundo', 'America/Santiago', $2) RETURNING id",
    [tenantId, `seg-${randomUUID().slice(0, 8)}`],
  );
  return rows[0].id as string;
}

async function newBusiness(typeKey = "restaurante"): Promise<Biz> {
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = $1", [typeKey]);
  const r = await createBusinessRecords(admin, {
    name: "Pedidos",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `pedidos-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  tenants.push(r.tenantId);
  const scope = { tenantId: r.tenantId, locationId: r.locationId };
  const cat = await svc.createCategory(scope, { name: "Pizzas", nameEn: "Pizzas", sortOrder: 1, isActive: true });
  const mk = async (name: string, price: number, extra: object = {}) =>
    (await svc.createItem(scope, { categoryId: cat.id, name, nameEn: null, description: null, descriptionEn: null, price, isActive: true, soldOut: false, sortOrder: 0, ...extra })).id;
  const margarita = await mk("Margarita", 9000);
  const bebida = await mk("Bebida", 2500);
  const agotado = await mk("Lasaña", 8000, { soldOut: true });
  const tam = await svc.createOptionGroup(scope, { itemId: margarita, name: "Tamaño", nameEn: "Size", minSelect: 1, maxSelect: 1, sortOrder: 0 });
  const ext = await svc.createOptionGroup(scope, { itemId: margarita, name: "Extras", nameEn: null, minSelect: 0, maxSelect: 2, sortOrder: 1 });
  let order = 0;
  const opt = async (groupId: string, name: string, priceDelta: number) => (await svc.createOption(scope, { groupId, name, nameEn: null, priceDelta, isActive: true, sortOrder: order++ })).id;
  const [mesa] = await q("SELECT id FROM resources WHERE tenant_id = $1 AND name = 'Mesa 1'", [r.tenantId]);
  // un rubro sin el módulo (salón) no puede encender los pedidos
  if (typeKey === "restaurante") {
    await svc.updateSettings(scope, { enabled: true, accepting: true, allowedTypes: ["pickup", "dine_in", "delivery"], prepMinutes: 25, deliveryFee: 2000, deliveryMinOrder: 10000 });
  }
  return {
    ...r,
    location2: await addLocation(r.tenantId),
    categoryId: cat.id,
    margarita,
    bebida,
    agotado,
    tamanoGroup: tam.id,
    extrasGroup: ext.id,
    mediana: await opt(tam.id, "Mediana", 0),
    grande: await opt(tam.id, "Grande", 3000),
    queso: await opt(ext.id, "Queso", 1000),
    tocino: await opt(ext.id, "Tocino", 1500),
    aceituna: await opt(ext.id, "Aceituna", 500),
    mesa1: mesa?.id,
  };
}

let phoneCounter = 0;
/** Una conversación web; con `contact` ya dejó nombre, teléfono y correo (como tras save_customer_contact). */
async function conv(b: Biz, contact: boolean | { name?: string | null; phone?: string | null } = true, locationId = b.locationId): Promise<ConversationContext> {
  const [c] = await q(
    "INSERT INTO conversations (tenant_id, location_id, channel, external_id) VALUES ($1, $2, 'web', $3) RETURNING id",
    [b.tenantId, locationId, randomUUID()],
  );
  let customerId: string | null = null;
  if (contact) {
    const k = typeof contact === "object" ? contact : {};
    const n = ++phoneCounter;
    const phone = "phone" in k ? k.phone : `+5691${String(1000000 + n + (Date.now() % 1000) * 1000).slice(-7)}`;
    const name = "name" in k ? k.name : "Ana Pérez";
    const [cu] = await q("INSERT INTO customers (tenant_id, phone_e164, email, name) VALUES ($1, $2, $3, $4) RETURNING id", [
      b.tenantId,
      phone,
      `cliente${n}-${randomUUID().slice(0, 6)}@x.test`,
      name,
    ]);
    customerId = cu.id;
    await q("UPDATE conversations SET customer_id = $2 WHERE id = $1", [c.id, customerId]);
  }
  return { tenantId: b.tenantId, locationId, conversationId: c.id, channel: "web", customerId };
}

const staff = (b: Biz, locationId = b.locationId): StaffContext => ({ tenantId: b.tenantId, locationId, userId: randomUUID() });
const scopeOf = (b: Biz, locationId = b.locationId) => ({ tenantId: b.tenantId, locationId });
const line = (itemId: string, quantity = 1, optionIds: string[] = []) => ({ itemId, quantity, optionIds });
const pickup = (b: Biz, extra: object = {}) => ({ type: "pickup", items: [line(b.margarita, 1, [b.mediana])], ...extra });

async function quoteOk(ctx: ConversationContext, input: unknown) {
  const r = await svc.quote(ctx, input);
  if (!r.ok) throw new Error(`quote falló: ${r.reason} ${JSON.stringify(r.details)}`);
  return r;
}
async function placed(b: Biz, ctx?: ConversationContext, input?: unknown) {
  const c = ctx ?? (await conv(b));
  const qr = await quoteOk(c, input ?? pickup(b));
  const r = await svc.confirm(c, qr.order.id);
  if (!r.ok) throw new Error(`confirm falló: ${r.reason}`);
  return { ctx: c, order: r.order };
}
const reasonOf = (r: { ok: boolean } & Record<string, any>) => (r.ok ? "ok" : r.reason);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  svc = new OrderService({ db: app, clock: () => now, onChange: (c) => void changes.push(c) });
  A = await newBusiness();
  B = await newBusiness();
});

afterAll(async () => {
  for (const id of tenants) {
    for (const t of ["order_events", "order_items", "orders", "order_counters", "order_settings", "menu_options", "menu_option_groups", "menu_items", "menu_categories", "conversations", "customers", "service_resources", "services", "booking_policies", "availability_rules", "resources"]) {
      await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM locations WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  for (const key of typeKeys) await admin.query("DELETE FROM business_types WHERE key = $1", [key]);
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  now = new Date("2026-11-26T15:00:00Z");
  changes.length = 0;
  for (const b of [A, B]) {
    await admin.query("DELETE FROM orders WHERE tenant_id = $1", [b.tenantId]);
    await admin.query("DELETE FROM order_counters WHERE tenant_id = $1", [b.tenantId]);
    await svc.updateSettings(scopeOf(b), { enabled: true, accepting: true, allowedTypes: ["pickup", "dine_in", "delivery"], deliveryFee: 2000, deliveryMinOrder: 10000, maxOrderTotal: null, prepMinutes: 25 });
  }
});

describe("módulos del rubro y del negocio", () => {
  it("el negocio nuevo copia los módulos de su rubro", async () => {
    expect((await q("SELECT modules FROM tenants WHERE id = $1", [A.tenantId]))[0].modules).toEqual(["booking", "orders"]);
    const salon = await newBusiness("salon");
    expect((await q("SELECT modules FROM tenants WHERE id = $1", [salon.tenantId]))[0].modules).toEqual(["booking"]);
  });

  it("el rubro restaurante trae pedidos y el resto solo reservas", async () => {
    const rows = await q("SELECT key, modules FROM business_types WHERE key IN ('restaurante', 'salon', 'hotel')");
    expect(Object.fromEntries(rows.map((r) => [r.key, r.modules]))).toMatchObject({ restaurante: ["booking", "orders"], salon: ["booking"] });
  });

  it("la plataforma guarda y valida los módulos de un rubro", async () => {
    const base = (await platform.listBusinessTypes(admin)).find((t) => t.key === "restaurante")!;
    const key = `ped-${randomUUID().slice(0, 8)}`;
    typeKeys.push(key);
    const { BusinessTypeInput } = await import("@hablahora/contracts");
    const { id: _id, businesses: _n, ...editable } = base;
    const input = BusinessTypeInput.parse({ ...editable, key, modules: ["booking", "orders"] });
    const saved = await platform.saveBusinessType(app, null, input);
    expect(saved.modules).toEqual(["booking", "orders"]);
    const updated = await platform.saveBusinessType(app, saved.id, BusinessTypeInput.parse({ ...editable, key, modules: ["booking"] }));
    expect(updated.modules).toEqual(["booking"]);
    // sin módulos indicados: solo reservas
    const { modules: _m, ...withoutModules } = editable;
    expect(BusinessTypeInput.parse({ ...withoutModules, key }).modules).toEqual(["booking"]);
    for (const bad of [[], ["pedidos"], ["orders", "orders"]]) {
      expect(BusinessTypeInput.safeParse({ ...editable, key, modules: bad }).success).toBe(false);
    }
    // la base también lo impide
    await expect(
      withPlatformWrite(app, (tx) => tx.query("UPDATE business_types SET modules = '{pedidos}' WHERE key = $1", [key])),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      withPlatformWrite(app, (tx) => tx.query("UPDATE business_types SET modules = '{}' WHERE key = $1", [key])),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("aislamiento (RLS)", () => {
  it("otro negocio no ve ni toca la carta ni los pedidos", async () => {
    const { order } = await placed(A);
    expect((await svc.getMenu(scopeOf(B))).categories.flatMap((c) => c.items).map((i) => i.id)).not.toContain(A.margarita);
    expect(await svc.listOrders(scopeOf(B))).toEqual([]);
    expect(await svc.getOrder({ tenantId: B.tenantId }, order.id)).toBeNull();
    const r = await svc.changeStatus(staff(B), order.id, "preparing");
    expect(reasonOf(r)).toBe("order_not_found");
    await expect(svc.updateItem(scopeOf(B), A.margarita, { price: 1 })).rejects.toMatchObject({ code: "not_found" });
    await expect(svc.deleteCategory(scopeOf(B), A.categoryId)).rejects.toMatchObject({ code: "not_found" });
    // con el tenant de B, ni siquiera por SQL directo
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [B.tenantId]);
      for (const t of ["orders", "order_items", "order_events", "menu_items", "menu_options", "order_settings", "order_counters"]) {
        expect((await c.query(`SELECT 1 FROM ${t} WHERE tenant_id = $1`, [A.tenantId])).rowCount, t).toBe(0);
      }
      await expect(c.query("INSERT INTO menu_categories (tenant_id, location_id, name) VALUES ($1, $2, 'x')", [A.tenantId, A.locationId])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });

  it("otro sitio del mismo negocio no ve ni modifica los pedidos ni la carta", async () => {
    const { order } = await placed(A);
    expect(await svc.listOrders(scopeOf(A, A.location2))).toEqual([]);
    expect(await svc.getOrder(scopeOf(A, A.location2), order.id)).toBeNull();
    expect(await svc.newCount(scopeOf(A, A.location2))).toBe(0);
    expect(reasonOf(await svc.changeStatus(staff(A, A.location2), order.id, "preparing"))).toBe("order_not_found");
    expect((await svc.getMenu(scopeOf(A, A.location2))).categories).toEqual([]);
    await expect(svc.updateItem(scopeOf(A, A.location2), A.margarita, { price: 1 })).rejects.toMatchObject({ code: "not_found" });
    // el cliente de otro sitio tampoco confirma ni consulta
    const other = await conv(A, true, A.location2);
    expect(reasonOf(await svc.status(other, order.id))).toBe("order_not_found");
    // y el original sigue intacto
    expect((await svc.getOrder(scopeOf(A), order.id))?.status).toBe("new");
  });
});

describe("módulo y ajustes", () => {
  it("sin el módulo no se cotiza ni se enciende", async () => {
    const salon = await newBusiness("salon");
    await expect(svc.updateSettings(scopeOf(salon), { enabled: true })).rejects.toMatchObject({ reason: "orders_disabled" });
    expect(reasonOf((await svc.setAccepting(staff(salon), true)) as any)).toBe("orders_disabled");
    // aunque alguien lo habilite a la fuerza en la base, el motor lo exige
    await admin.query("INSERT INTO order_settings (location_id, tenant_id, enabled, accepting) VALUES ($1, $2, true, true)", [salon.locationId, salon.tenantId]);
    const c = await conv(salon);
    expect(reasonOf(await svc.quote(c, pickup(salon)))).toBe("orders_disabled");
    expect((await svc.agentMenu(c)).categories).toEqual([]);
    expect((await svc.availability(c)).available).toBe(false);
  });

  it("sitio sin habilitar: nada, y la carta del agente sale vacía", async () => {
    await svc.updateSettings(scopeOf(A), { enabled: false });
    const c = await conv(A);
    expect(reasonOf(await svc.quote(c, pickup(A)))).toBe("orders_disabled");
    expect((await svc.agentMenu(c)).categories).toEqual([]);
    expect((await svc.availability(c)).available).toBe(false);
    expect(reasonOf((await svc.setAccepting(staff(A), true)) as any)).toBe("orders_disabled");
  });

  it("sin 'recibiendo pedidos': cotizar y confirmar fallan", async () => {
    const c = await conv(A);
    const draft = await quoteOk(c, pickup(A));
    expect(await svc.setAccepting(staff(A), false)).toMatchObject({ ok: true, settings: { accepting: false } });
    expect(reasonOf(await svc.quote(await conv(A), pickup(A)))).toBe("orders_not_accepting");
    expect(reasonOf(await svc.confirm(c, draft.order.id))).toBe("orders_not_accepting");
    await svc.setAccepting(staff(A), true);
    expect(reasonOf(await svc.confirm(c, draft.order.id))).toBe("ok");
  });

  it("los ajustes sin fila son los de fábrica y el patch es parcial y validado", async () => {
    const fresh = await newBusiness();
    const before = await svc.getSettings(scopeOf(fresh));
    expect(before.moduleEnabled).toBe(true);
    expect(before.currency).toBe("CLP");
    const defaultsOnly = await svc.getSettings({ tenantId: fresh.tenantId, locationId: fresh.location2 });
    expect(defaultsOnly.settings).toEqual({ enabled: false, accepting: false, allowedTypes: ["pickup"], prepMinutes: 20, deliveryFee: 0, deliveryMinOrder: 0, deliveryAreas: null, maxOrderTotal: null });
    const next = await svc.updateSettings({ tenantId: fresh.tenantId, locationId: fresh.location2 }, { enabled: true, deliveryAreas: "  Providencia  " });
    expect(next).toMatchObject({ enabled: true, accepting: false, deliveryAreas: "Providencia", allowedTypes: ["pickup"] });
    await expect(svc.updateSettings(scopeOf(fresh), { allowedTypes: [] })).rejects.toThrow();
    await expect(svc.updateSettings(scopeOf(fresh), { prepMinutes: -1 })).rejects.toThrow();
    // apagar el sitio apaga también "recibiendo"
    await svc.updateSettings(scopeOf(fresh), { enabled: true, accepting: true });
    expect(await svc.updateSettings(scopeOf(fresh), { enabled: false })).toMatchObject({ enabled: false, accepting: false });
  });
});

describe("carta", () => {
  it("el agente ve solo lo disponible, en su idioma, y compacto", async () => {
    const c = await conv(A);
    const m = await svc.agentMenu(c, "es");
    expect(m.currency).toBe("CLP");
    const items = m.categories.flatMap((x) => x.items);
    expect(items.map((i) => i.name).sort()).toEqual(["Bebida", "Margarita"]); // sin la lasaña agotada
    const marg = items.find((i) => i.name === "Margarita")!;
    expect(marg.optionGroups.map((g) => [g.name, g.min, g.max, g.options.length])).toEqual([["Tamaño", 1, 1, 2], ["Extras", 0, 2, 3]]);
    expect(JSON.stringify(m)).not.toContain(A.tenantId);
    expect((await svc.agentMenu(c, "en")).categories[0]!.items.find((i) => i.id === A.margarita)!.optionGroups[0]!.name).toBe("Size");
  });

  it("agotado, inactivo, categoría inactiva y opciones inactivas se ocultan", async () => {
    const c = await conv(A);
    await svc.setSoldOut(scopeOf(A), A.bebida, true);
    let names = (await svc.agentMenu(c)).categories.flatMap((x) => x.items.map((i) => i.name));
    expect(names).toEqual(["Margarita"]);
    await svc.setSoldOut(scopeOf(A), A.bebida, false);
    await svc.updateOption(scopeOf(A), A.tocino, { isActive: false });
    const marg = (await svc.agentMenu(c)).categories[0]!.items.find((i) => i.id === A.margarita)!;
    expect(marg.optionGroups[1]!.options.map((o) => o.name)).toEqual(["Queso", "Aceituna"]);
    await svc.updateOption(scopeOf(A), A.tocino, { isActive: true });
    // un grupo obligatorio sin opciones activas deja el producto fuera
    await svc.updateOption(scopeOf(A), A.mediana, { isActive: false });
    await svc.updateOption(scopeOf(A), A.grande, { isActive: false });
    names = (await svc.agentMenu(c)).categories.flatMap((x) => x.items.map((i) => i.name));
    expect(names).toEqual(["Bebida"]);
    await svc.updateOption(scopeOf(A), A.mediana, { isActive: true });
    await svc.updateOption(scopeOf(A), A.grande, { isActive: true });
    await svc.updateCategory(scopeOf(A), A.categoryId, { isActive: false });
    expect((await svc.agentMenu(c)).categories).toEqual([]);
    await svc.updateCategory(scopeOf(A), A.categoryId, { isActive: true });
  });

  it("CRUD de la consola: límites, validaciones y cascada", async () => {
    const b = await newBusiness();
    const scope = scopeOf(b);
    const tree = await svc.getMenu(scope);
    expect(tree.categories).toHaveLength(1);
    expect(tree.categories[0]!.items.find((i) => i.id === b.margarita)!.optionGroups).toHaveLength(2);
    // un producto en una categoría de otro sitio
    await expect(svc.createItem(scope, { categoryId: A.categoryId, name: "x", nameEn: null, description: null, descriptionEn: null, price: 1, isActive: true, soldOut: false, sortOrder: 0 })).rejects.toMatchObject({ code: "not_found" });
    // máximo menor que el mínimo al cambiar
    await expect(svc.updateOptionGroup(scope, b.tamanoGroup, { minSelect: 2 })).rejects.toMatchObject({ reason: "invalid_order" });
    expect(await svc.updateOptionGroup(scope, b.extrasGroup, { maxSelect: 3 })).toMatchObject({ maxSelect: 3 });
    // borrar un producto no rompe los pedidos hechos: conservan su copia
    const { order } = await placed(b);
    await svc.deleteItem(scope, b.margarita);
    const kept = await svc.getOrder(scope, order.id);
    expect(kept!.items[0]).toMatchObject({ itemId: null, name: "Margarita", unitPrice: 9000 });
    await svc.deleteCategory(scope, b.categoryId);
    expect((await svc.getMenu(scope)).categories).toEqual([]);
  });
});

describe("cotizar", () => {
  it("calcula subtotal, envío y total en enteros (precio + opciones) × cantidad", async () => {
    const c = await conv(A);
    const r = await quoteOk(c, {
      type: "delivery",
      deliveryAddress: "  Av. Siempre Viva 742, Providencia ",
      items: [line(A.margarita, 2, [A.grande, A.queso, A.tocino]), line(A.bebida, 3)],
    });
    // margarita: 9000 + 3000 + 1000 + 1500 = 14500 × 2 = 29000; bebidas: 2500 × 3 = 7500
    expect(r.order.items.map((i) => [i.unitPrice, i.quantity, i.lineTotal])).toEqual([[14500, 2, 29000], [2500, 3, 7500]]);
    expect(r.order).toMatchObject({ status: "draft", number: null, subtotal: 36500, deliveryFee: 2000, total: 38500, currency: "CLP", deliveryAddress: "Av. Siempre Viva 742, Providencia" });
    expect(Number.isInteger(r.order.total)).toBe(true);
    expect(r.order.expiresAt).toBe(new Date(now.getTime() + 15 * 60_000).toISOString());
    expect(r.order.items[0]!.options.map((o) => o.name)).toEqual(["Grande", "Queso", "Tocino"]);
    // retiro y mesa no cobran envío
    const p = await quoteOk(await conv(A), pickup(A));
    expect(p.order).toMatchObject({ deliveryFee: 0, subtotal: 9000, total: 9000, deliveryAddress: null });
  });

  it("los precios los pone el motor: lo que mande el modelo se rechaza o se ignora", async () => {
    const c = await conv(A);
    expect(reasonOf(await svc.quote(c, { ...pickup(A), items: [{ itemId: A.bebida, quantity: 1, optionIds: [], price: 1 }] }))).toBe("invalid_order");
    expect(reasonOf(await svc.quote(c, { ...pickup(A), total: 1 }))).toBe("invalid_order");
    expect(reasonOf(await svc.quote(c, "hola"))).toBe("invalid_order");
  });

  it("tipos no permitidos", async () => {
    await svc.updateSettings(scopeOf(A), { allowedTypes: ["pickup"] });
    const c = await conv(A);
    expect(await svc.quote(c, { type: "delivery", deliveryAddress: "x", items: [line(A.bebida)] })).toMatchObject({ ok: false, reason: "order_type_not_allowed" });
    expect(reasonOf(await svc.quote(c, { type: "dine_in", tableName: "Mesa 1", items: [line(A.bebida)] }))).toBe("order_type_not_allowed");
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [line(A.bebida)] }))).toBe("ok");
  });

  it("producto inexistente, de otro negocio, inactivo, agotado o con categoría inactiva", async () => {
    const c = await conv(A);
    const go = (itemId: string) => svc.quote(c, { type: "pickup", items: [line(itemId)] });
    expect(reasonOf(await go(randomUUID()))).toBe("menu_item_unavailable");
    expect(reasonOf(await go(B.bebida))).toBe("menu_item_unavailable");
    expect(await go(A.agotado)).toMatchObject({ ok: false, reason: "menu_item_unavailable", details: { itemId: A.agotado } });
    await svc.updateItem(scopeOf(A), A.bebida, { isActive: false });
    expect(reasonOf(await go(A.bebida))).toBe("menu_item_unavailable");
    await svc.updateItem(scopeOf(A), A.bebida, { isActive: true });
    await svc.updateCategory(scopeOf(A), A.categoryId, { isActive: false });
    expect(reasonOf(await go(A.bebida))).toBe("menu_item_unavailable");
    await svc.updateCategory(scopeOf(A), A.categoryId, { isActive: true });
    expect(reasonOf(await go(A.bebida))).toBe("ok");
  });

  it("grupos de opciones: mínimo, máximo, repetidas, ajenas e inactivas", async () => {
    const c = await conv(A);
    const go = (optionIds: string[]) => svc.quote(c, { type: "pickup", items: [line(A.margarita, 1, optionIds)] });
    expect(reasonOf(await go([]))).toBe("option_invalid"); // Tamaño es obligatorio
    expect(reasonOf(await go([A.mediana, A.grande]))).toBe("option_invalid"); // máximo 1
    expect(reasonOf(await go([A.mediana, A.queso, A.tocino, A.aceituna]))).toBe("option_invalid"); // extras máx 2
    expect(reasonOf(await go([A.mediana, A.queso, A.queso]))).toBe("option_invalid"); // repetida
    expect(reasonOf(await go([A.mediana, randomUUID()]))).toBe("option_invalid");
    expect(reasonOf(await go([A.mediana, B.queso]))).toBe("option_invalid"); // de otro negocio
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [line(A.bebida, 1, [A.queso])] }))).toBe("option_invalid"); // de otro producto
    await svc.updateOption(scopeOf(A), A.queso, { isActive: false });
    expect(reasonOf(await go([A.mediana, A.queso]))).toBe("option_invalid");
    await svc.updateOption(scopeOf(A), A.queso, { isActive: true });
    expect(reasonOf(await go([A.mediana, A.queso, A.tocino]))).toBe("ok");
  });

  it("cantidades y número de líneas", async () => {
    const c = await conv(A);
    for (const quantity of [0, 21, -1, 1.5]) {
      expect(reasonOf(await svc.quote(c, { type: "pickup", items: [line(A.bebida, quantity)] })), String(quantity)).toBe("invalid_order");
    }
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [] }))).toBe("invalid_order");
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: Array.from({ length: 31 }, () => line(A.bebida)) }))).toBe("invalid_order");
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: Array.from({ length: 30 }, () => line(A.bebida, 20)) }))).toBe("ok");
    // notas largas
    expect(reasonOf(await svc.quote(c, { ...pickup(A), notes: "x".repeat(301) }))).toBe("invalid_order");
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [{ ...line(A.bebida), notes: "x".repeat(301) }] }))).toBe("invalid_order");
    expect(QuoteInput.safeParse({ type: "pickup", items: [line(A.bebida)], deliveryAddress: "x".repeat(301) }).success).toBe(false);
  });

  it("a la mesa: exige una mesa activa del sitio (por id o por nombre)", async () => {
    const c = await conv(A);
    const dine = (extra: object) => svc.quote(c, { type: "dine_in", items: [line(A.bebida)], ...extra });
    expect(reasonOf(await dine({}))).toBe("table_required");
    expect(reasonOf(await dine({ tableName: "Mesa 99" }))).toBe("table_not_found");
    expect(reasonOf(await dine({ tableId: randomUUID() }))).toBe("table_not_found");
    expect(reasonOf(await dine({ tableId: B.mesa1 }))).toBe("table_not_found"); // mesa de otro negocio
    const r = await dine({ tableName: "  mesa   1 " });
    expect(r).toMatchObject({ ok: true, order: { type: "dine_in", tableName: "Mesa 1", tableId: A.mesa1, deliveryFee: 0 } });
    const [{ id: m2 }] = await q("SELECT id FROM resources WHERE tenant_id = $1 AND name = 'Mesa 2'", [A.tenantId]);
    await admin.query("UPDATE resources SET is_active = false WHERE id = $1", [m2]);
    expect(reasonOf(await dine({ tableId: m2 }))).toBe("table_not_found");
    await admin.query("UPDATE resources SET is_active = true WHERE id = $1", [m2]);
    // una mesa de otro sitio del mismo negocio tampoco vale
    const [{ id: foreign }] = await q("INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'table', 'Mesa X') RETURNING id", [A.tenantId, A.location2]);
    expect(reasonOf(await dine({ tableId: foreign }))).toBe("table_not_found");
    // una mesa en un pedido de retiro se ignora
    const p = await quoteOk(await conv(A), { ...pickup(A), tableId: A.mesa1 });
    expect(p.order.tableId).toBeNull();
  });

  it("delivery: dirección obligatoria, mínimo y costo de envío", async () => {
    const c = await conv(A);
    const dlv = (items: object[], extra: object = {}) => svc.quote(c, { type: "delivery", items, ...extra });
    expect(reasonOf(await dlv([line(A.margarita, 1, [A.mediana])]))).toBe("address_required");
    expect(reasonOf(await dlv([line(A.margarita, 1, [A.mediana])], { deliveryAddress: "   " }))).toBe("address_required");
    expect(await dlv([line(A.bebida, 2)], { deliveryAddress: "Calle 1" })).toMatchObject({ ok: false, reason: "order_minimum_not_met", details: { minimum: 10000, subtotal: 5000 } });
    // el mínimo es sobre el subtotal (sin envío)
    expect(reasonOf(await dlv([line(A.bebida, 4)], { deliveryAddress: "Calle 1" }))).toBe("ok");
    expect(reasonOf(await dlv([line(A.bebida, 1)]))).toBe("address_required");
    const r = await quoteOk(c, { type: "delivery", items: [line(A.margarita, 1, [A.mediana]), line(A.bebida)], deliveryAddress: "Calle 1", deliveryNotes: "Timbre roto" });
    expect(r.order).toMatchObject({ subtotal: 11500, deliveryFee: 2000, total: 13500, deliveryNotes: "Timbre roto" });
  });

  it("tope del total por pedido", async () => {
    await svc.updateSettings(scopeOf(A), { maxOrderTotal: 20000 });
    const c = await conv(A);
    expect(await svc.quote(c, { type: "pickup", items: [line(A.bebida, 9)] })).toMatchObject({ ok: false, reason: "order_total_too_high", details: { maximum: 20000 } });
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [line(A.bebida, 8)] }))).toBe("ok"); // 20000 exacto
    // el envío cuenta en el total
    await svc.updateSettings(scopeOf(A), { maxOrderTotal: 11999 });
    expect(reasonOf(await svc.quote(c, { type: "delivery", deliveryAddress: "x", items: [line(A.margarita, 1, [A.mediana]), line(A.bebida)] }))).toBe("order_total_too_high");
    await svc.updateSettings(scopeOf(A), { maxOrderTotal: null });
  });

  it("hora pedida: futura y cercana", async () => {
    const c = await conv(A);
    const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
    expect(reasonOf(await svc.quote(c, pickup(A, { requestedFor: at(-60_000) })))).toBe("requested_time_invalid");
    expect(reasonOf(await svc.quote(c, pickup(A, { requestedFor: at(8 * 86_400_000) })))).toBe("requested_time_invalid");
    const r = await quoteOk(c, pickup(A, { requestedFor: at(3_600_000) }));
    expect(r.order.requestedFor).toBe(at(3_600_000));
  });

  it("indica el contacto que falta", async () => {
    const empty = await conv(A, false);
    expect(await quoteOk(empty, pickup(A))).toMatchObject({ missingContact: ["name", "phone"] });
    expect(await quoteOk(empty, pickup(A, { contactName: "Luis" }))).toMatchObject({ missingContact: ["phone"], order: { contactName: "Luis" } });
    expect(await quoteOk(await conv(A), pickup(A))).toMatchObject({ missingContact: [] });
  });

  it("un solo borrador vivo por conversación: cotizar de nuevo reemplaza al anterior", async () => {
    const c = await conv(A);
    const first = await quoteOk(c, pickup(A));
    const second = await quoteOk(c, { type: "pickup", items: [line(A.bebida, 2)] });
    expect(second.order.id).not.toBe(first.order.id);
    expect(await q("SELECT id FROM orders WHERE conversation_id = $1", [c.conversationId])).toEqual([{ id: second.order.id }]);
    // el borrador anterior ya no se puede confirmar
    expect(reasonOf(await svc.confirm(c, first.order.id))).toBe("order_not_found");
    expect(await q("SELECT count(*)::int AS n FROM order_items WHERE order_id = $1", [first.order.id])).toEqual([{ n: 0 }]);
    // una cotización inválida deja intacto el borrador vigente
    expect(reasonOf(await svc.quote(c, { type: "pickup", items: [line(randomUUID())] }))).toBe("menu_item_unavailable");
    expect(await q("SELECT id FROM orders WHERE conversation_id = $1", [c.conversationId])).toEqual([{ id: second.order.id }]);
    // el índice único lo impide por construcción
    await expect(
      admin.query(
        `INSERT INTO orders (tenant_id, location_id, type, status, conversation_id, subtotal, total, currency, expires_at)
         VALUES ($1, $2, 'pickup', 'draft', $3, 0, 0, 'CLP', now())`,
        [A.tenantId, A.locationId, c.conversationId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("los borradores no consumen número ni dejan eventos", async () => {
    const c = await conv(A);
    const d = await quoteOk(c, pickup(A));
    expect((await q("SELECT 1 FROM order_events WHERE order_id = $1", [d.order.id])).length).toBe(0);
    expect((await q("SELECT 1 FROM order_counters WHERE location_id = $1", [A.locationId])).length).toBe(0);
    expect(await svc.listOrders(scopeOf(A))).toEqual([]);
    expect(await svc.getOrder(scopeOf(A), d.order.id)).toBeNull();
    expect(reasonOf(await svc.changeStatus(staff(A), d.order.id, "preparing"))).toBe("order_not_found");
    expect(reasonOf(await svc.status(c, d.order.id))).toBe("order_not_found");
  });
});

describe("vencimiento de borradores", () => {
  it("un borrador vencido no se confirma", async () => {
    const c = await conv(A);
    const d = await quoteOk(c, pickup(A));
    now = new Date(now.getTime() + 15 * 60_000 - 1000);
    expect(reasonOf(await svc.confirm(c, d.order.id))).toBe("ok");
    const c2 = await conv(A);
    const d2 = await quoteOk(c2, pickup(A));
    now = new Date(now.getTime() + 15 * 60_000 + 1000);
    expect(reasonOf(await svc.confirm(c2, d2.order.id))).toBe("order_draft_expired");
  });

  it("orders_expire_drafts borra solo borradores vencidos y devuelve solo un conteo", async () => {
    const stale = await quoteOk(await conv(A), pickup(A));
    const staleB = await quoteOk(await conv(B), pickup(B));
    const fresh = await quoteOk(await conv(A), pickup(A));
    const { order: real } = await placed(A);
    await admin.query("UPDATE orders SET expires_at = $2 WHERE id = ANY($1)", [[stale.order.id, staleB.order.id], new Date(now.getTime() - 1000)]);
    // app_user ejecuta la función (SECURITY DEFINER) y solo ve un entero
    const r = await app.query("SELECT orders_expire_drafts($1) AS n", [now]);
    expect(Object.keys(r.rows[0])).toEqual(["n"]);
    expect(r.rows[0].n).toBeGreaterThanOrEqual(2);
    expect(await q("SELECT id FROM orders WHERE id = ANY($1)", [[stale.order.id, staleB.order.id]])).toEqual([]);
    expect(await q("SELECT 1 FROM order_items WHERE order_id = $1", [stale.order.id])).toEqual([]);
    expect((await q("SELECT 1 FROM orders WHERE id = ANY($1)", [[fresh.order.id, real.id]])).length).toBe(2);
    // el servicio la expone
    await admin.query("UPDATE orders SET expires_at = $2 WHERE id = $1", [fresh.order.id, new Date(now.getTime() - 1)]);
    expect(await svc.expireDrafts()).toBeGreaterThanOrEqual(1);
    expect(await svc.expireDrafts()).toBe(0);
    // permisos: app_user sí, PUBLIC no
    const [p] = await q("SELECT has_function_privilege('app_user', 'orders_expire_drafts(timestamptz)', 'EXECUTE') AS app, coalesce(proacl::text, '') AS acl FROM pg_proc WHERE proname = 'orders_expire_drafts'");
    expect(p.app).toBe(true);
    expect(p.acl).not.toMatch(/(^|[{,])=X/);
  });
});

describe("confirmar", () => {
  it("pasa a 'new', asigna número, congela y deja el evento 'placed'", async () => {
    const c = await conv(A);
    const d = await quoteOk(c, pickup(A, { notes: "sin cebolla" }));
    const r = await svc.confirm(c, d.order.id);
    expect(r).toMatchObject({ ok: true, order: { id: d.order.id, status: "new", number: 1, total: 9000, contactName: "Ana Pérez", expiresAt: null, notes: "sin cebolla" } });
    if (!r.ok) return;
    expect(r.order.contactPhone).toMatch(/^\+569\d{8}$/);
    expect(r.order.contactEmail).toMatch(/@x\.test$/);
    expect(r.order.customerId).toBe(c.customerId);
    expect(r.order.placedAt).toBe(now.toISOString());
    const events = (await svc.getOrder(scopeOf(A), d.order.id))!.events;
    expect(events.map((e) => [e.event, e.actor])).toEqual([["placed", "agent"]]);
    expect(changes).toEqual([{ tenantId: A.tenantId, orderId: d.order.id, kind: "placed", from: "draft", to: "new", by: "agent" }]);
    expect(await svc.newCount(scopeOf(A))).toBe(1);
    // confirmar dos veces no vale
    expect(reasonOf(await svc.confirm(c, d.order.id))).toBe("order_invalid_transition");
  });

  it("solo el borrador de la propia conversación", async () => {
    const mine = await conv(A);
    const other = await conv(A);
    const d = await quoteOk(mine, pickup(A));
    expect(reasonOf(await svc.confirm(other, d.order.id))).toBe("order_not_found");
    expect(reasonOf(await svc.confirm(await conv(B), d.order.id))).toBe("order_not_found");
    expect(reasonOf(await svc.confirm(mine, "no-es-un-uuid"))).toBe("order_not_found");
    expect(reasonOf(await svc.confirm({ ...mine, conversationId: undefined }, d.order.id))).toBe("order_not_found");
    expect(reasonOf(await svc.confirm(mine, d.order.id))).toBe("ok");
  });

  it("el precio queda congelado aunque la carta cambie después de cotizar", async () => {
    const c = await conv(A);
    const d = await quoteOk(c, pickup(A));
    await svc.updateItem(scopeOf(A), A.margarita, { price: 15000, name: "Margarita Premium" });
    await svc.updateOption(scopeOf(A), A.mediana, { priceDelta: 999 });
    const r = await svc.confirm(c, d.order.id);
    expect(r).toMatchObject({ ok: true, order: { subtotal: 9000, total: 9000 } });
    if (r.ok) expect(r.order.items[0]).toMatchObject({ name: "Margarita", unitPrice: 9000, lineTotal: 9000 });
    // y una cotización nueva ya usa el precio nuevo
    expect((await quoteOk(await conv(A), pickup(A))).order.total).toBe(15999);
    await svc.updateItem(scopeOf(A), A.margarita, { price: 9000, name: "Margarita" });
    await svc.updateOption(scopeOf(A), A.mediana, { priceDelta: 0 });
  });

  it("si lo cotizado se agotó antes de confirmar, no se confirma", async () => {
    const c = await conv(A);
    const d = await quoteOk(c, { type: "pickup", items: [line(A.bebida)] });
    await svc.setSoldOut(scopeOf(A), A.bebida, true);
    expect(reasonOf(await svc.confirm(c, d.order.id))).toBe("menu_item_unavailable");
    await svc.setSoldOut(scopeOf(A), A.bebida, false);
    const c2 = await conv(A);
    const d2 = await quoteOk(c2, pickup(A, { }));
    await svc.updateOption(scopeOf(A), A.mediana, { isActive: false });
    expect(reasonOf(await svc.confirm(c2, d2.order.id))).toBe("option_invalid");
    await svc.updateOption(scopeOf(A), A.mediana, { isActive: true });
    // la mesa desactivada
    const c3 = await conv(A);
    const d3 = await quoteOk(c3, { type: "dine_in", tableName: "Mesa 1", items: [line(A.bebida)] });
    await admin.query("UPDATE resources SET is_active = false WHERE id = $1", [A.mesa1]);
    expect(reasonOf(await svc.confirm(c3, d3.order.id))).toBe("table_not_found");
    await admin.query("UPDATE resources SET is_active = true WHERE id = $1", [A.mesa1]);
  });

  it("exige contacto completo: nombre y teléfono", async () => {
    const noContact = await conv(A, false);
    const d = await quoteOk(noContact, pickup(A));
    expect(await svc.confirm(noContact, d.order.id)).toMatchObject({ ok: false, reason: "contact_required", details: { missing: ["name", "phone"] } });
    // solo el nombre en la cotización
    const d2 = await quoteOk(noContact, pickup(A, { contactName: "Luis" }));
    expect(await svc.confirm(noContact, d2.order.id)).toMatchObject({ ok: false, reason: "contact_required", details: { missing: ["phone"] } });
    // el cliente deja su teléfono y confirma (el nombre de la cotización se conserva)
    const [cu] = await q("INSERT INTO customers (tenant_id, phone_e164) VALUES ($1, '+56987654321') RETURNING id", [A.tenantId]);
    await q("UPDATE conversations SET customer_id = $2 WHERE id = $1", [noContact.conversationId, cu.id]);
    const ok = await svc.confirm({ ...noContact, customerId: cu.id }, d2.order.id);
    expect(ok).toMatchObject({ ok: true, order: { contactName: "Luis", contactPhone: "+56987654321", customerId: cu.id } });
    // un cliente con teléfono pero sin nombre
    const sinNombre = await conv(A, { name: null });
    const d3 = await quoteOk(sinNombre, pickup(A));
    expect(await svc.confirm(sinNombre, d3.order.id)).toMatchObject({ ok: false, details: { missing: ["name"] } });
    // un teléfono que no es válido para el país no pasa
    const malo = await conv(A, { phone: "123" });
    const d4 = await quoteOk(malo, pickup(A));
    expect(await svc.confirm(malo, d4.order.id)).toMatchObject({ ok: false, reason: "contact_required", details: { missing: ["phone"] } });
  });

  it("WhatsApp: el teléfono verificado del canal identifica al cliente", async () => {
    const b = await conv(A, false);
    const wa: ConversationContext = { ...b, channel: "whatsapp", verifiedPhone: "+56911112222" };
    const d = await quoteOk(wa, pickup(A, { contactName: "Marta" }));
    expect(d.missingContact).toEqual([]);
    const r = await svc.confirm(wa, d.order.id);
    expect(r).toMatchObject({ ok: true, order: { contactName: "Marta", contactPhone: "+56911112222" } });
  });

  it("límite antiabuso: 3 pedidos por hora por conversación, teléfono o correo", async () => {
    const c = await conv(A);
    for (let i = 0; i < 3; i++) await placed(A, c);
    const d = await quoteOk(c, pickup(A));
    expect(reasonOf(await svc.confirm(c, d.order.id))).toBe("too_many_orders");
    // otra conversación con el mismo teléfono
    const [cust] = await q("SELECT phone_e164, email FROM customers WHERE id = $1", [c.customerId]);
    const samePhone = await conv(A, { name: "Otro", phone: cust.phone_e164 });
    const d2 = await quoteOk(samePhone, pickup(A));
    expect(reasonOf(await svc.confirm(samePhone, d2.order.id))).toBe("too_many_orders");
    // otro teléfono pero el mismo correo
    const sameEmail = await conv(A);
    await q("UPDATE customers SET email = upper($2) WHERE id = $1", [sameEmail.customerId, cust.email]);
    const d3 = await quoteOk(sameEmail, pickup(A));
    expect(reasonOf(await svc.confirm(sameEmail, d3.order.id))).toBe("too_many_orders");
    // una persona distinta sigue pudiendo
    expect(reasonOf((await placed(A)).order as any)).not.toBe("too_many_orders");
    // pasada la hora, vuelve a poder
    now = new Date(now.getTime() + 61 * 60_000);
    const d4 = await quoteOk(c, pickup(A));
    expect(reasonOf(await svc.confirm(c, d4.order.id))).toBe("ok");
    // el límite es por negocio: B no se ve afectado por los pedidos de A con el mismo teléfono
    const other = await conv(B, { name: "Ana", phone: cust.phone_e164 });
    expect(reasonOf(await svc.confirm(other, (await quoteOk(other, pickup(B))).order.id))).toBe("ok");
  });

  it("los pedidos cancelados también cuentan para el límite (cancelar y repetir es el abuso)", async () => {
    const c = await conv(A);
    for (let i = 0; i < 3; i++) {
      const { order } = await placed(A, c);
      expect(reasonOf(await svc.cancelByCustomer(c, order.id))).toBe("ok");
    }
    expect(reasonOf(await svc.confirm(c, (await quoteOk(c, pickup(A))).order.id))).toBe("too_many_orders");
  });

  it("número correlativo por sitio, sin huecos, empezando en 1 en cada sitio", async () => {
    const a1 = await placed(A);
    const a2 = await placed(A);
    expect([a1.order.number, a2.order.number]).toEqual([1, 2]);
    // un confirmar fallido no consume número
    const fallido = await conv(A, false);
    await svc.confirm(fallido, (await quoteOk(fallido, pickup(A))).order.id);
    const a3 = await placed(A);
    expect(a3.order.number).toBe(3);
    // otro sitio y otro negocio llevan su propia cuenta
    await svc.updateSettings(scopeOf(A, A.location2), { enabled: true, accepting: true });
    const c2 = await conv(A, true, A.location2);
    await expect(svc.quote(c2, pickup(A))).resolves.toMatchObject({ ok: false, reason: "menu_item_unavailable" }); // la carta es por sitio
    expect((await placed(B)).order.number).toBe(1);
    // el borrado de pedidos no reutiliza ni salta números dentro de la cuenta: sigue el contador
    expect((await placed(A)).order.number).toBe(4);
  });

  it("concurrencia: confirmar a la vez en un sitio da números distintos y consecutivos", async () => {
    const n = 8;
    const ctxs = await Promise.all(Array.from({ length: n }, () => conv(A)));
    const drafts = await Promise.all(ctxs.map((c) => quoteOk(c, pickup(A))));
    const results = await Promise.all(ctxs.map((c, i) => svc.confirm(c, drafts[i]!.order.id)));
    expect(results.every((r) => r.ok)).toBe(true);
    const numbers = results.map((r) => (r.ok ? r.order.number! : 0)).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    // el índice único (location, number) respalda la garantía
    await expect(
      admin.query(
        `UPDATE orders SET number = 1 WHERE id = $1`,
        [(await placed(A)).order.id],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("concurrencia: el límite por hora se respeta aunque lleguen a la vez", async () => {
    const [{ id: customerId }] = await q("INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, '+56955550000', 'Rápido') RETURNING id", [A.tenantId]);
    const ctxs: ConversationContext[] = [];
    for (let i = 0; i < 6; i++) {
      const [c] = await q("INSERT INTO conversations (tenant_id, location_id, channel, external_id, customer_id) VALUES ($1, $2, 'web', $3, $4) RETURNING id", [A.tenantId, A.locationId, randomUUID(), customerId]);
      ctxs.push({ tenantId: A.tenantId, locationId: A.locationId, conversationId: c.id, channel: "web", customerId });
    }
    const drafts = await Promise.all(ctxs.map((c) => quoteOk(c, pickup(A))));
    const results = await Promise.all(ctxs.map((c, i) => svc.confirm(c, drafts[i]!.order.id)));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "too_many_orders")).toBe(true);
  });
});

describe("cliente: estado y cancelación", () => {
  it("ve el estado de sus pedidos y no el de otros", async () => {
    const { ctx, order } = await placed(A);
    expect(await svc.status(ctx, order.id)).toMatchObject({ ok: true, order: { status: "new", number: order.number } });
    expect(reasonOf(await svc.status(await conv(A), order.id))).toBe("order_not_found");
    expect(reasonOf(await svc.status(await conv(B), order.id))).toBe("order_not_found");
    expect((await svc.listOwn(ctx)).map((o) => o.id)).toEqual([order.id]);
    expect(await svc.listOwn(await conv(A))).toEqual([]);
    // el mismo cliente desde otra conversación (cliente verificado) también lo ve
    const [c2] = await q("INSERT INTO conversations (tenant_id, location_id, channel, external_id, customer_id) VALUES ($1, $2, 'web', $3, $4) RETURNING id", [A.tenantId, A.locationId, randomUUID(), ctx.customerId]);
    const again: ConversationContext = { ...ctx, conversationId: c2.id };
    expect(reasonOf(await svc.status(again, order.id))).toBe("ok");
  });

  it("cancela solo un pedido propio y solo mientras está en 'new'", async () => {
    const { ctx, order } = await placed(A);
    expect(reasonOf(await svc.cancelByCustomer(await conv(A), order.id))).toBe("order_not_found");
    const r = await svc.cancelByCustomer(ctx, order.id);
    expect(r).toMatchObject({ ok: true, order: { status: "cancelled", cancelReason: "customer" } });
    expect(changes.at(-1)).toMatchObject({ kind: "status_changed", from: "new", to: "cancelled", by: "customer" });
    expect((await svc.getOrder(scopeOf(A), order.id))!.events.map((e) => [e.event, e.actor])).toEqual([["placed", "agent"], ["cancelled", "customer"]]);
    expect(reasonOf(await svc.cancelByCustomer(ctx, order.id))).toBe("order_invalid_transition");
    for (const to of ["preparing", "ready", "completed"] as const) {
      const p = await placed(A);
      for (const step of ["preparing", "ready", "completed"] as const) {
        if (step === to) break;
        await svc.changeStatus(staff(A), p.order.id, step);
      }
      await svc.changeStatus(staff(A), p.order.id, to);
      expect(reasonOf(await svc.cancelByCustomer(p.ctx, p.order.id)), to).toBe("order_invalid_transition");
    }
    expect(reasonOf(await svc.cancelByCustomer(ctx, "x"))).toBe("order_not_found");
  });

  it("cancelar un pedido sigue permitido con el negocio en pausa (sin 'recibiendo')", async () => {
    const { ctx, order } = await placed(A);
    await svc.setAccepting(staff(A), false);
    expect(reasonOf(await svc.cancelByCustomer(ctx, order.id))).toBe("ok");
    await svc.setAccepting(staff(A), true);
  });
});

describe("máquina de estados (equipo)", () => {
  const ALL: OrderStatus[] = ["new", "preparing", "ready", "completed", "cancelled"];
  const TARGETS: OrderTargetStatus[] = ["preparing", "ready", "completed", "cancelled"];

  /** Lleva un pedido nuevo hasta `status` por el camino válido. */
  async function orderAt(status: OrderStatus) {
    const { order } = await placed(A);
    const path: Record<string, OrderTargetStatus[]> = { new: [], preparing: ["preparing"], ready: ["preparing", "ready"], completed: ["preparing", "ready", "completed"], cancelled: ["cancelled"] };
    for (const step of path[status]!) await svc.changeStatus(staff(A), order.id, step, "prueba");
    return order.id;
  }

  for (const from of ALL) {
    for (const to of TARGETS) {
      const allowed = (ORDER_TRANSITIONS[from] as readonly string[]).includes(to);
      it(`${from} → ${to}: ${allowed ? "permitido" : "rechazado"}`, async () => {
        const id = await orderAt(from);
        const r = await svc.changeStatus(staff(A), id, to, "motivo");
        if (allowed) {
          expect(r).toMatchObject({ ok: true, order: { status: to } });
        } else {
          expect(r).toMatchObject({ ok: false, reason: "order_invalid_transition" });
          expect((await svc.getOrder(scopeOf(A), id))!.status).toBe(from);
        }
      });
    }
  }

  it("la tabla de transiciones es exactamente la del plan", () => {
    expect(ORDER_TRANSITIONS).toEqual({
      draft: [],
      new: ["preparing", "cancelled"],
      preparing: ["ready", "cancelled"],
      ready: ["completed", "cancelled"],
      completed: [],
      cancelled: [],
    });
  });

  it("no hay vuelta a 'new' ni a 'draft', ni estados inventados", async () => {
    const id = await orderAt("preparing");
    for (const to of ["new", "draft", "inventado"]) {
      const r = await svc.changeStatus(staff(A), id, to as OrderTargetStatus, "x");
      expect(reasonOf(r), to).toBe("order_invalid_transition");
    }
    expect((await svc.getOrder(scopeOf(A), id))!.status).toBe("preparing");
  });

  it("cancelar exige motivo, que se guarda; los eventos llevan el actor del equipo", async () => {
    const { order } = await placed(A);
    const s = staff(A);
    expect(reasonOf(await svc.changeStatus(s, order.id, "cancelled"))).toBe("cancel_reason_required");
    expect(reasonOf(await svc.changeStatus(s, order.id, "cancelled", "   "))).toBe("cancel_reason_required");
    expect(OrderStatusChangeInput.safeParse({ status: "cancelled" }).success).toBe(false);
    expect(OrderStatusChangeInput.safeParse({ status: "cancelled", reason: "Sin stock" }).success).toBe(true);
    expect(OrderStatusChangeInput.safeParse({ status: "new" }).success).toBe(false);
    expect(await svc.changeStatus(s, order.id, "preparing")).toMatchObject({ ok: true });
    expect(await svc.changeStatus(s, order.id, "cancelled", "  Se acabó la masa ")).toMatchObject({ ok: true, order: { status: "cancelled", cancelReason: "Se acabó la masa" } });
    const events = (await svc.getOrder(scopeOf(A), order.id))!.events;
    expect(events.map((e) => [e.event, e.actor])).toEqual([["placed", "agent"], ["preparing", `staff:${s.userId}`], ["cancelled", `staff:${s.userId}`]]);
    expect(events[2]!.payload).toEqual({ reason: "Se acabó la masa" });
    expect(changes.filter((c) => c.kind === "status_changed").map((c) => [c.from, c.to, c.by])).toEqual([["new", "preparing", "staff"], ["preparing", "cancelled", "staff"]]);
  });

  it("recorrido completo y contador de nuevos", async () => {
    const { order } = await placed(A);
    expect(await svc.newCount(scopeOf(A))).toBe(1);
    for (const to of ["preparing", "ready", "completed"] as const) expect(await svc.changeStatus(staff(A), order.id, to)).toMatchObject({ ok: true, order: { status: to } });
    expect(await svc.newCount(scopeOf(A))).toBe(0);
    expect(reasonOf(await svc.changeStatus(staff(A), randomUUID(), "preparing"))).toBe("order_not_found");
    expect(reasonOf(await svc.changeStatus(staff(A), "nope", "preparing"))).toBe("order_not_found");
  });

  it("los pedidos recibidos se siguen atendiendo con el módulo apagado", async () => {
    const { order } = await placed(A);
    await admin.query("UPDATE tenants SET modules = '{booking}' WHERE id = $1", [A.tenantId]);
    try {
      expect(await svc.changeStatus(staff(A), order.id, "preparing")).toMatchObject({ ok: true });
      expect(reasonOf(await svc.quote(await conv(A), pickup(A)))).toBe("orders_disabled");
    } finally {
      await admin.query("UPDATE tenants SET modules = '{booking,orders}' WHERE id = $1", [A.tenantId]);
    }
  });

  it("la consola lista por estado y fecha, con detalle", async () => {
    const first = await placed(A);
    now = new Date(now.getTime() + 3_600_000);
    const second = await placed(A, undefined, { type: "dine_in", tableName: "Mesa 1", items: [line(A.bebida, 2)] });
    await svc.changeStatus(staff(A), second.order.id, "preparing");
    const all = await svc.listOrders(scopeOf(A));
    expect(all.map((o) => o.id)).toEqual([second.order.id, first.order.id]); // el más reciente primero
    expect((await svc.listOrders(scopeOf(A), { status: "preparing" })).map((o) => o.id)).toEqual([second.order.id]);
    expect((await svc.listOrders(scopeOf(A), { status: ["new", "preparing"] })).length).toBe(2);
    expect((await svc.listOrders(scopeOf(A), { from: new Date(now.getTime() - 1000) })).map((o) => o.id)).toEqual([second.order.id]);
    expect((await svc.listOrders(scopeOf(A), { to: new Date(now.getTime() - 1000) })).map((o) => o.id)).toEqual([first.order.id]);
    const detail = await svc.getOrder(scopeOf(A), second.order.id);
    expect(detail).toMatchObject({ type: "dine_in", tableName: "Mesa 1", items: [{ name: "Bebida", quantity: 2, lineTotal: 5000 }] });
    expect(detail!.events).toHaveLength(2);
    expect(await svc.getOrder(scopeOf(A), "x")).toBeNull();
  });
});

describe("restricciones de la base", () => {
  it("el total debe ser subtotal + envío; delivery lleva dirección; mesa lleva mesa; borrador lleva conversación", async () => {
    const ins = (cols: string, vals: string) =>
      admin.query(`INSERT INTO orders (tenant_id, location_id, ${cols}) VALUES ('${A.tenantId}', '${A.locationId}', ${vals})`);
    await expect(ins("type, status, subtotal, delivery_fee, total, currency, number, placed_at, contact_name, contact_phone", "'pickup', 'new', 100, 0, 99, 'CLP', 900, now(), 'a', 'b'")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency, number, placed_at, contact_name, contact_phone", "'delivery', 'new', 1, 1, 'CLP', 901, now(), 'a', 'b'")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency, number, placed_at, contact_name, contact_phone", "'dine_in', 'new', 1, 1, 'CLP', 902, now(), 'a', 'b'")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency, expires_at", "'pickup', 'draft', 1, 1, 'CLP', now()")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency, number, placed_at", "'pickup', 'new', 1, 1, 'CLP', 903, now()")).rejects.toMatchObject({ code: "23514" }); // sin contacto
    await expect(ins("type, status, subtotal, total, currency", "'pickup', 'raro', 1, 1, 'CLP'")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency", "'vuelo', 'draft', 1, 1, 'CLP'")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("type, status, subtotal, total, currency, number, placed_at, contact_name, contact_phone", "'pickup', 'cancelled', 1, 1, 'CLP', 904, now(), 'a', 'b'")).rejects.toMatchObject({ code: "23514" }); // sin motivo
  });

  it("el envío solo existe en delivery y tenants.modules solo admite módulos conocidos y sin repetir", async () => {
    await expect(
      admin.query(
        `INSERT INTO orders (tenant_id, location_id, type, status, subtotal, delivery_fee, total, currency, number, placed_at, contact_name, contact_phone)
         VALUES ($1, $2, 'pickup', 'new', 100, 500, 600, 'CLP', 905, now(), 'a', 'b')`,
        [A.tenantId, A.locationId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE tenants SET modules = '{booking,faq}' WHERE id = $1", [A.tenantId])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE tenants SET modules = '{orders,orders}' WHERE id = $1", [A.tenantId])).rejects.toMatchObject({ code: "23514" });
  });

  it("cantidades 1..20, precios no negativos y opciones coherentes", async () => {
    const { order } = await placed(A);
    await expect(admin.query("UPDATE order_items SET quantity = 0 WHERE order_id = $1", [order.id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE order_items SET quantity = 21 WHERE order_id = $1", [order.id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE order_items SET unit_price = -1 WHERE order_id = $1", [order.id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE menu_items SET price = -5 WHERE id = $1", [A.bebida])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE menu_options SET price_delta = -1 WHERE id = $1", [A.queso])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE menu_option_groups SET min_select = 3, max_select = 2 WHERE id = $1", [A.extrasGroup])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE order_settings SET allowed_types = '{vuelo}' WHERE tenant_id = $1", [A.tenantId])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE order_settings SET allowed_types = '{}' WHERE tenant_id = $1", [A.tenantId])).rejects.toMatchObject({ code: "23514" });
  });
});
