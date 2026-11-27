import type pg from "pg";
import type { OrderService } from "@hablahora/core";

/** Una carta de prueba (pizzas y bebida) con el módulo de pedidos encendido, para los tests del agente. */
export interface TestMenu {
  categoryId: string;
  margarita: string; // 9000 (x scale), grupo Tamaño (1..1: Mediana +0, Grande +3000) y Extras (0..2: Queso +1000)
  bebida: string; // 2500
  lasana: string; // agotada
  mediana: string;
  grande: string;
  queso: string;
}

export interface EnableOrdersOptions {
  /** los precios se multiplican por esto (0.1 para USD: 9000 → 900 centavos) */
  scale?: number;
  accepting?: boolean;
  types?: ("pickup" | "dine_in" | "delivery")[];
  /** mesas del sitio (resources kind 'table'), por nombre */
  tables?: string[];
  items?: { name: string; description?: string | null }[];
}

/**
 * Enciende pedidos en un sitio: módulo del negocio, ajustes, mesas y carta. Con `admin` (superusuario) solo toca
 * `tenants.modules` y las mesas; lo demás pasa por OrderService, como lo haría la consola.
 */
export async function enableOrders(
  admin: pg.Pool,
  svc: OrderService,
  scope: { tenantId: string; locationId: string },
  o: EnableOrdersOptions = {},
): Promise<TestMenu> {
  const k = o.scale ?? 1;
  await admin.query("UPDATE tenants SET modules = '{booking,orders}' WHERE id = $1", [scope.tenantId]);
  for (const [i, name] of (o.tables ?? []).entries()) {
    await admin.query(
      "INSERT INTO resources (tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order) VALUES ($1, $2, 'table', $3, 1, 4, $4)",
      [scope.tenantId, scope.locationId, name, i],
    );
  }
  await svc.updateSettings(scope, {
    enabled: true,
    accepting: o.accepting ?? true,
    allowedTypes: o.types ?? ["pickup", "dine_in", "delivery"],
    prepMinutes: 25,
    deliveryFee: 2000 * k,
    deliveryMinOrder: 10000 * k,
    deliveryAreas: "Providencia y Ñuñoa",
    maxOrderTotal: null,
  });
  const cat = await svc.createCategory(scope, { name: "Pizzas", nameEn: "Pizzas", sortOrder: 1, isActive: true });
  const mk = async (name: string, price: number, extra: object = {}) =>
    (await svc.createItem(scope, { categoryId: cat.id, name, nameEn: null, description: null, descriptionEn: null, price: price * k, isActive: true, soldOut: false, sortOrder: 0, ...extra })).id;
  const margarita = await mk(o.items?.[0]?.name ?? "Margarita", 9000, { description: o.items?.[0]?.description ?? "Tomate, mozzarella y albahaca" });
  const bebida = await mk("Bebida", 2500);
  const lasana = await mk("Lasaña", 8000, { soldOut: true });
  const tam = await svc.createOptionGroup(scope, { itemId: margarita, name: "Tamaño", nameEn: "Size", minSelect: 1, maxSelect: 1, sortOrder: 0 });
  const ext = await svc.createOptionGroup(scope, { itemId: margarita, name: "Extras", nameEn: null, minSelect: 0, maxSelect: 2, sortOrder: 1 });
  let order = 0;
  const opt = async (groupId: string, name: string, priceDelta: number) =>
    (await svc.createOption(scope, { groupId, name, nameEn: null, priceDelta: priceDelta * k, isActive: true, sortOrder: order++ })).id;
  return {
    categoryId: cat.id,
    margarita,
    bebida,
    lasana,
    mediana: await opt(tam.id, "Mediana", 0),
    grande: await opt(tam.id, "Grande", 3000),
    queso: await opt(ext.id, "Queso", 1000),
  };
}

/** Tablas de pedidos y de la carta, en el orden en que se pueden borrar (para limpiar un negocio de prueba). */
export const ORDER_TABLES = ["order_events", "order_items", "orders", "order_counters", "order_settings", "menu_options", "menu_option_groups", "menu_items", "menu_categories"];
