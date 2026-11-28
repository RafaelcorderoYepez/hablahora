import {
  MAX_MENU_CATEGORIES,
  MAX_MENU_ITEMS,
  MAX_OPTIONS_PER_GROUP,
  MAX_OPTION_GROUPS_PER_ITEM,
  type AgentMenu,
  type ErrorReason,
  type MenuCategory,
  type MenuCategoryInput,
  type MenuCategoryPatch,
  type MenuItem,
  type MenuItemInput,
  type MenuItemPatch,
  type MenuOption,
  type MenuOptionGroup,
  type MenuOptionGroupInput,
  type MenuOptionGroupPatch,
  type MenuOptionInput,
  type MenuOptionPatch,
  type MenuTree,
} from "@hablahora/contracts";
import type { Tx } from "../db/tenant.js";
import { MerchantError } from "../merchant/common.js";

// Carta de un sitio: lectura completa para la consola, lectura compacta para el agente y altas, cambios y
// bajas. Todo corre dentro de withTenant (RLS por negocio) y además filtra por el sitio.

const notFound = (what: string) => new MerchantError("not_found", `${what} no encontrado`, "not_found");
const limit = (message: string) => new MerchantError("conflict", message, "menu_limit_reached");
const invalid = (message: string, reason: ErrorReason = "invalid_order") => new MerchantError("unprocessable", message, reason);

const mapCategory = (r: any): MenuCategory => ({
  id: r.id,
  name: r.name,
  nameEn: r.name_en,
  sortOrder: r.sort_order,
  isActive: r.is_active,
});
const mapOption = (r: any): MenuOption => ({
  id: r.id,
  groupId: r.group_id,
  name: r.name,
  nameEn: r.name_en,
  priceDelta: r.price_delta,
  isActive: r.is_active,
  sortOrder: r.sort_order,
});

/** Una fila de cada tabla de la carta del sitio, en orden de presentación. */
async function loadRows(tx: Tx, locationId: string) {
  const q = (table: string, order: string) =>
    tx.query(`SELECT * FROM ${table} WHERE location_id = $1 ORDER BY ${order}`, [locationId]).then((r) => r.rows);
  // en orden: una conexión no admite consultas en paralelo
  const categories = await q("menu_categories", "sort_order, name, id");
  const items = await q("menu_items", "sort_order, name, id");
  const groups = await q("menu_option_groups", "sort_order, name, id");
  const options = await q("menu_options", "sort_order, name, id");
  return { categories, items, groups, options };
}

/** La carta completa (también lo inactivo y agotado), para la consola. */
export async function menuTree(tx: Tx, locationId: string): Promise<MenuTree> {
  const { categories, items, groups, options } = await loadRows(tx, locationId);
  const optionsByGroup = new Map<string, MenuOption[]>();
  for (const o of options) (optionsByGroup.get(o.group_id) ?? optionsByGroup.set(o.group_id, []).get(o.group_id)!).push(mapOption(o));
  const groupsByItem = new Map<string, MenuOptionGroup[]>();
  for (const g of groups) {
    const mapped: MenuOptionGroup = {
      id: g.id,
      itemId: g.item_id,
      name: g.name,
      nameEn: g.name_en,
      minSelect: g.min_select,
      maxSelect: g.max_select,
      sortOrder: g.sort_order,
      options: optionsByGroup.get(g.id) ?? [],
    };
    (groupsByItem.get(g.item_id) ?? groupsByItem.set(g.item_id, []).get(g.item_id)!).push(mapped);
  }
  const itemsByCategory = new Map<string, MenuItem[]>();
  for (const i of items) {
    const mapped: MenuItem = {
      id: i.id,
      categoryId: i.category_id,
      name: i.name,
      nameEn: i.name_en,
      description: i.description,
      descriptionEn: i.description_en,
      price: i.price,
      isActive: i.is_active,
      soldOut: i.sold_out,
      sortOrder: i.sort_order,
      optionGroups: groupsByItem.get(i.id) ?? [],
    };
    (itemsByCategory.get(i.category_id) ?? itemsByCategory.set(i.category_id, []).get(i.category_id)!).push(mapped);
  }
  return { categories: categories.map((c) => ({ ...mapCategory(c), items: itemsByCategory.get(c.id) ?? [] })) };
}

/**
 * La carta para el agente: solo lo que se puede pedir ahora (categoría activa, producto activo y no
 * agotado, opciones activas), en un idioma (el inglés cae al español si falta) y compacta. Un producto con un
 * grupo obligatorio sin opciones activas no se ofrece: nadie podría pedirlo.
 */
export async function agentMenu(tx: Tx, locationId: string, currency: string, locale: "es" | "en"): Promise<AgentMenu> {
  const tree = await menuTree(tx, locationId);
  const pick = (es: string, en: string | null) => (locale === "en" && en ? en : es);
  const pickNull = (es: string | null, en: string | null) => (locale === "en" && en ? en : es);
  const categories: AgentMenu["categories"] = [];
  for (const c of tree.categories) {
    if (!c.isActive) continue;
    const items: AgentMenu["categories"][number]["items"] = [];
    for (const i of c.items) {
      if (!i.isActive || i.soldOut) continue;
      const optionGroups = i.optionGroups.map((g) => ({
        name: pick(g.name, g.nameEn),
        min: g.minSelect,
        max: g.maxSelect,
        options: g.options.filter((o) => o.isActive).map((o) => ({ id: o.id, name: pick(o.name, o.nameEn), priceDelta: o.priceDelta })),
        required: g.minSelect,
      }));
      if (optionGroups.some((g) => g.options.length < g.required)) continue;
      items.push({
        id: i.id,
        name: pick(i.name, i.nameEn),
        description: pickNull(i.description, i.descriptionEn),
        price: i.price,
        optionGroups: optionGroups.map(({ required: _r, ...g }) => g),
      });
    }
    if (items.length) categories.push({ name: pick(c.name, c.nameEn), items });
  }
  return { currency, categories };
}

// ---------- Escritura ----------

type Cols = Record<string, string>;

const CATEGORY_COLS: Cols = { name: "name", nameEn: "name_en", sortOrder: "sort_order", isActive: "is_active" };
const ITEM_COLS: Cols = {
  categoryId: "category_id",
  name: "name",
  nameEn: "name_en",
  description: "description",
  descriptionEn: "description_en",
  price: "price",
  isActive: "is_active",
  soldOut: "sold_out",
  sortOrder: "sort_order",
};
const GROUP_COLS: Cols = { name: "name", nameEn: "name_en", minSelect: "min_select", maxSelect: "max_select", sortOrder: "sort_order" };
const OPTION_COLS: Cols = { name: "name", nameEn: "name_en", priceDelta: "price_delta", isActive: "is_active", sortOrder: "sort_order" };

/** UPDATE de solo lo que viene en el cambio, limitado al sitio. Devuelve la fila o null si no existe. */
async function patchRow(tx: Tx, table: string, id: string, locationId: string, patch: object, cols: Cols): Promise<any | null> {
  const entries = Object.entries(patch).filter(([k, v]) => k in cols && v !== undefined);
  if (!entries.length) {
    const { rows } = await tx.query(`SELECT * FROM ${table} WHERE id = $1 AND location_id = $2`, [id, locationId]);
    return rows[0] ?? null;
  }
  const sets = entries.map(([k], n) => `${cols[k]} = $${n + 3}`).join(", ");
  const { rows } = await tx.query(`UPDATE ${table} SET ${sets} WHERE id = $1 AND location_id = $2 RETURNING *`, [
    id,
    locationId,
    ...entries.map(([, v]) => v),
  ]);
  return rows[0] ?? null;
}

async function count(tx: Tx, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await tx.query(sql, params);
  return rows[0].n;
}

export async function createCategory(tx: Tx, tenantId: string, locationId: string, input: MenuCategoryInput): Promise<MenuCategory> {
  if ((await count(tx, "SELECT count(*)::int AS n FROM menu_categories WHERE location_id = $1", [locationId])) >= MAX_MENU_CATEGORIES) {
    throw limit(`Máximo ${MAX_MENU_CATEGORIES} categorías`);
  }
  const { rows } = await tx.query(
    `INSERT INTO menu_categories (tenant_id, location_id, name, name_en, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [tenantId, locationId, input.name, input.nameEn, input.sortOrder, input.isActive],
  );
  return mapCategory(rows[0]);
}

export async function updateCategory(tx: Tx, locationId: string, id: string, patch: MenuCategoryPatch): Promise<MenuCategory> {
  const row = await patchRow(tx, "menu_categories", id, locationId, patch, CATEGORY_COLS);
  if (!row) throw notFound("Categoría");
  return mapCategory(row);
}

/** Borra la categoría con sus productos, grupos y opciones (en cascada). Los pedidos ya hechos conservan su copia. */
export async function deleteCategory(tx: Tx, locationId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query("DELETE FROM menu_categories WHERE id = $1 AND location_id = $2", [id, locationId]);
  if (!rowCount) throw notFound("Categoría");
}

async function assertCategory(tx: Tx, locationId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query("SELECT 1 FROM menu_categories WHERE id = $1 AND location_id = $2", [id, locationId]);
  if (!rowCount) throw notFound("Categoría");
}

export async function createItem(tx: Tx, tenantId: string, locationId: string, input: MenuItemInput): Promise<string> {
  await assertCategory(tx, locationId, input.categoryId);
  if ((await count(tx, "SELECT count(*)::int AS n FROM menu_items WHERE location_id = $1", [locationId])) >= MAX_MENU_ITEMS) {
    throw limit(`Máximo ${MAX_MENU_ITEMS} productos`);
  }
  const { rows } = await tx.query(
    `INSERT INTO menu_items (tenant_id, location_id, category_id, name, name_en, description, description_en, price, is_active, sold_out, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [
      tenantId,
      locationId,
      input.categoryId,
      input.name,
      input.nameEn,
      input.description,
      input.descriptionEn,
      input.price,
      input.isActive,
      input.soldOut,
      input.sortOrder,
    ],
  );
  return rows[0].id;
}

export async function updateItem(tx: Tx, locationId: string, id: string, patch: MenuItemPatch): Promise<string> {
  if (patch.categoryId) await assertCategory(tx, locationId, patch.categoryId);
  const row = await patchRow(tx, "menu_items", id, locationId, patch, ITEM_COLS);
  if (!row) throw notFound("Producto");
  return row.id;
}

export async function deleteItem(tx: Tx, locationId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query("DELETE FROM menu_items WHERE id = $1 AND location_id = $2", [id, locationId]);
  if (!rowCount) throw notFound("Producto");
}

export async function createGroup(tx: Tx, tenantId: string, locationId: string, input: MenuOptionGroupInput): Promise<string> {
  const item = await tx.query("SELECT 1 FROM menu_items WHERE id = $1 AND location_id = $2", [input.itemId, locationId]);
  if (!item.rowCount) throw notFound("Producto");
  if ((await count(tx, "SELECT count(*)::int AS n FROM menu_option_groups WHERE item_id = $1", [input.itemId])) >= MAX_OPTION_GROUPS_PER_ITEM) {
    throw limit(`Máximo ${MAX_OPTION_GROUPS_PER_ITEM} grupos de opciones por producto`);
  }
  const { rows } = await tx.query(
    `INSERT INTO menu_option_groups (tenant_id, location_id, item_id, name, name_en, min_select, max_select, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [tenantId, locationId, input.itemId, input.name, input.nameEn, input.minSelect, input.maxSelect, input.sortOrder],
  );
  return rows[0].id;
}

export async function updateGroup(tx: Tx, locationId: string, id: string, patch: MenuOptionGroupPatch): Promise<string> {
  const { rows } = await tx.query("SELECT min_select, max_select FROM menu_option_groups WHERE id = $1 AND location_id = $2 FOR UPDATE", [id, locationId]);
  if (!rows[0]) throw notFound("Grupo de opciones");
  const min = patch.minSelect ?? rows[0].min_select;
  const max = patch.maxSelect ?? rows[0].max_select;
  if (max < min) throw invalid("El máximo no puede ser menor que el mínimo");
  const row = await patchRow(tx, "menu_option_groups", id, locationId, patch, GROUP_COLS);
  return row.id;
}

export async function deleteGroup(tx: Tx, locationId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query("DELETE FROM menu_option_groups WHERE id = $1 AND location_id = $2", [id, locationId]);
  if (!rowCount) throw notFound("Grupo de opciones");
}

export async function createOption(tx: Tx, tenantId: string, locationId: string, input: MenuOptionInput): Promise<MenuOption> {
  const group = await tx.query("SELECT 1 FROM menu_option_groups WHERE id = $1 AND location_id = $2", [input.groupId, locationId]);
  if (!group.rowCount) throw notFound("Grupo de opciones");
  if ((await count(tx, "SELECT count(*)::int AS n FROM menu_options WHERE group_id = $1", [input.groupId])) >= MAX_OPTIONS_PER_GROUP) {
    throw limit(`Máximo ${MAX_OPTIONS_PER_GROUP} opciones por grupo`);
  }
  const { rows } = await tx.query(
    `INSERT INTO menu_options (tenant_id, location_id, group_id, name, name_en, price_delta, is_active, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [tenantId, locationId, input.groupId, input.name, input.nameEn, input.priceDelta, input.isActive, input.sortOrder],
  );
  return mapOption(rows[0]);
}

export async function updateOption(tx: Tx, locationId: string, id: string, patch: MenuOptionPatch): Promise<MenuOption> {
  const row = await patchRow(tx, "menu_options", id, locationId, patch, OPTION_COLS);
  if (!row) throw notFound("Opción");
  return mapOption(row);
}

export async function deleteOption(tx: Tx, locationId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query("DELETE FROM menu_options WHERE id = $1 AND location_id = $2", [id, locationId]);
  if (!rowCount) throw notFound("Opción");
}
