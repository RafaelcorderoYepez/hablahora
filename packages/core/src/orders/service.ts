import {
  MAX_CANCEL_REASON,
  MAX_ORDERS_PER_HOUR,
  MAX_ORDER_TOTAL_ABSOLUTE,
  MAX_REQUESTED_AHEAD_DAYS,
  ORDER_DRAFT_TTL_MIN,
  ORDER_TRANSITIONS,
  OrderSettingsPatch,
  QuoteInput,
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
  type Order,
  type OrderDetail,
  type OrderEvent,
  type OrderOption,
  type OrderSettings,
  type OrderStatus,
  type OrderTargetStatus,
} from "@hablahora/contracts";
import { capturesContact, normalizePhone, ownedCustomerIds, resolveCustomer, tenantCountry, type ConversationContext, type StaffContext } from "../booking/service.js";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { currentLocation, MerchantError } from "../merchant/common.js";
import * as menu from "./menu.js";

// Pedidos (retiro, mesa y delivery). El agente y la consola pasan por aquí; todo corre dentro de withTenant
// (RLS forzado) y además filtra por sitio. Los precios y totales los calcula solo este código, en enteros
// de la unidad mínima de la moneda (sin decimales, así que no hay redondeo): el modelo nunca suma.

/** Sitio con el que trabaja la consola (como withTenant con `locationId`); sin él, el más antiguo. */
export interface MerchantScope {
  tenantId: string;
  locationId?: string | null;
}

export type OrderFailureReason = Extract<
  ErrorReason,
  | "orders_disabled"
  | "orders_not_accepting"
  | "order_type_not_allowed"
  | "invalid_order"
  | "menu_item_unavailable"
  | "option_invalid"
  | "order_minimum_not_met"
  | "order_total_too_high"
  | "order_not_found"
  | "order_invalid_transition"
  | "order_draft_expired"
  | "too_many_orders"
  | "table_required"
  | "table_not_found"
  | "address_required"
  | "contact_required"
  | "cancel_reason_required"
  | "requested_time_invalid"
>;

export interface OrderFailure {
  ok: false;
  reason: OrderFailureReason;
  /** qué falló (id del producto, datos de contacto que faltan…); solo para que el agente lo explique */
  details?: Record<string, unknown>;
}
export type OrderResult = { ok: true; order: Order } | OrderFailure;
export type ContactField = "name" | "phone";
/** La cotización lista el contacto que aún falta: el agente lo pide antes del resumen. */
export type QuoteResult = { ok: true; order: Order; missingContact: ContactField[] } | OrderFailure;

/** Algo que pasó con un pedido; se avisa después de la transacción (correos, contador, etc.). */
export interface OrderChange {
  tenantId: string;
  orderId: string;
  kind: "placed" | "status_changed";
  /** estado anterior (en `placed`, "draft") y nuevo */
  from: OrderStatus;
  to: OrderStatus;
  by: "agent" | "customer" | "staff";
}

export interface OrderServiceOptions {
  db: Db;
  clock?: () => Date;
  onChange?: (change: OrderChange) => void | Promise<void>;
}

export interface OrderListFilter {
  status?: Exclude<OrderStatus, "draft"> | Exclude<OrderStatus, "draft">[];
  /** placed_at >= from (instante) */
  from?: Date;
  /** placed_at < to (instante) */
  to?: Date;
  limit?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (reason: OrderFailureReason, details?: Record<string, unknown>): OrderFailure => ({ ok: false, reason, details });
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_ORDER_SETTINGS: OrderSettings = {
  enabled: false,
  accepting: false,
  allowedTypes: ["pickup"],
  prepMinutes: 20,
  deliveryFee: 0,
  deliveryMinOrder: 0,
  deliveryAreas: null,
  maxOrderTotal: null,
};

function mapSettings(r: any): OrderSettings {
  return {
    enabled: r.enabled,
    accepting: r.accepting,
    allowedTypes: r.allowed_types,
    prepMinutes: r.prep_minutes,
    deliveryFee: r.delivery_fee,
    deliveryMinOrder: r.delivery_min_order,
    deliveryAreas: r.delivery_areas,
    maxOrderTotal: r.max_order_total,
  };
}

async function loadSettings(tx: Tx, locationId: string): Promise<OrderSettings> {
  const { rows } = await tx.query("SELECT * FROM order_settings WHERE location_id = $1", [locationId]);
  return rows[0] ? mapSettings(rows[0]) : { ...DEFAULT_ORDER_SETTINGS };
}

/** tenants no tiene RLS (es el índice de negocios): módulos, país y moneda del negocio. */
async function tenantInfo(tx: Tx, tenantId: string) {
  const { rows } = await tx.query("SELECT modules, country, currency FROM tenants WHERE id = $1", [tenantId]);
  const r = rows[0];
  return { hasModule: !!r && (r.modules as string[]).includes("orders"), country: r?.country, currency: r?.currency as string };
}

function mapOrderRow(r: any, items: Order["items"]): Order {
  return {
    id: r.id,
    locationId: r.location_id,
    number: r.number,
    type: r.type,
    status: r.status,
    customerId: r.customer_id,
    conversationId: r.conversation_id,
    contactName: r.contact_name,
    contactPhone: r.contact_phone,
    contactEmail: r.contact_email,
    tableId: r.resource_id,
    tableName: r.table_name,
    deliveryAddress: r.delivery_address,
    deliveryNotes: r.delivery_notes,
    requestedFor: iso(r.requested_for),
    subtotal: r.subtotal,
    deliveryFee: r.delivery_fee,
    total: r.total,
    currency: r.currency,
    notes: r.notes,
    expiresAt: iso(r.expires_at),
    cancelReason: r.cancel_reason,
    placedAt: iso(r.placed_at),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    items,
  };
}

/** Pedidos con sus líneas (una consulta para todas). */
async function viewOrders(tx: Tx, rows: any[]): Promise<Order[]> {
  if (!rows.length) return [];
  const { rows: itemRows } = await tx.query("SELECT * FROM order_items WHERE order_id = ANY($1) ORDER BY order_id, position", [rows.map((r) => r.id)]);
  const byOrder = new Map<string, Order["items"]>();
  for (const i of itemRows) {
    const item = {
      id: i.id,
      itemId: i.item_id,
      name: i.name,
      nameEn: i.name_en,
      unitPrice: i.unit_price,
      quantity: i.quantity,
      lineTotal: i.line_total,
      options: i.options as OrderOption[],
      notes: i.notes,
    };
    (byOrder.get(i.order_id) ?? byOrder.set(i.order_id, []).get(i.order_id)!).push(item);
  }
  return rows.map((r) => mapOrderRow(r, byOrder.get(r.id) ?? []));
}

async function viewOrder(tx: Tx, id: string): Promise<Order> {
  const { rows } = await tx.query("SELECT * FROM orders WHERE id = $1", [id]);
  return (await viewOrders(tx, rows))[0]!;
}

async function logEvent(tx: Tx, tenantId: string, orderId: string, event: string, actor: string, payload: Record<string, unknown> = {}) {
  await tx.query("INSERT INTO order_events (tenant_id, order_id, event, actor, payload) VALUES ($1, $2, $3, $4, $5)", [
    tenantId,
    orderId,
    event,
    actor,
    payload,
  ]);
}

/** Cliente de la conversación y su contacto: nombre (el del cliente o el dado en la cotización), teléfono y correo. */
async function contactFor(tx: Tx, ctx: ConversationContext, contactName: string | null, create: boolean) {
  const customerId = await resolveCustomer(tx, ctx, { create });
  let name: string | null = contactName?.trim() || null;
  let phone: string | null = null;
  let email: string | null = null;
  if (customerId) {
    const { rows } = await tx.query("SELECT name, phone_e164, email FROM customers WHERE id = $1", [customerId]);
    name = name ?? rows[0]?.name ?? null;
    phone = rows[0]?.phone_e164 ?? null;
    email = rows[0]?.email ?? null;
  }
  phone = phone ?? ctx.verifiedPhone ?? null;
  return { customerId, name, phone, email };
}

/**
 * Contacto mínimo para un pedido: nombre y teléfono (WhatsApp lo trae probado; la web lo pide). En Instagram y
 * Messenger no hay teléfono: basta el nombre y teléfono o correo (uno de los dos), sin verificar.
 */
const needsPhone = (ctx: ConversationContext) => !capturesContact(ctx.channel) || ctx.channel === "web";

const staffActor = (s: StaffContext) => `staff:${s.userId}`;

export class OrderService {
  private db: Db;
  private clock: () => Date;
  private onChange?: OrderServiceOptions["onChange"];

  constructor(opts: OrderServiceOptions) {
    this.db = opts.db;
    this.clock = opts.clock ?? (() => new Date());
    this.onChange = opts.onChange;
  }

  /** Después de la transacción. Si el aviso falla, el cambio ya quedó hecho. */
  private async changed(change: OrderChange): Promise<void> {
    try {
      await this.onChange?.(change);
    } catch (err) {
      console.warn("[pedidos] no se pudo avisar del cambio", err);
    }
  }

  /** El sitio de la consola dentro de una transacción del negocio. */
  private merchant<T>(scope: MerchantScope, fn: (tx: Tx, locationId: string) => Promise<T>): Promise<T> {
    return withTenant(
      this.db,
      scope.tenantId,
      async (tx) => fn(tx, (await currentLocation(tx)).id),
      { locationId: scope.locationId },
    );
  }

  // ---------------------------------------------------------------------
  // Carta (consola)
  // ---------------------------------------------------------------------

  getMenu(scope: MerchantScope): Promise<MenuTree> {
    return this.merchant(scope, (tx, loc) => menu.menuTree(tx, loc));
  }

  createCategory(scope: MerchantScope, input: MenuCategoryInput): Promise<MenuCategory> {
    return this.merchant(scope, (tx, loc) => menu.createCategory(tx, scope.tenantId, loc, input));
  }
  updateCategory(scope: MerchantScope, id: string, patch: MenuCategoryPatch): Promise<MenuCategory> {
    return this.merchant(scope, (tx, loc) => menu.updateCategory(tx, loc, id, patch));
  }
  deleteCategory(scope: MerchantScope, id: string): Promise<void> {
    return this.merchant(scope, (tx, loc) => menu.deleteCategory(tx, loc, id));
  }

  createItem(scope: MerchantScope, input: MenuItemInput): Promise<MenuItem> {
    return this.merchant(scope, async (tx, loc) => this.itemOf(tx, loc, await menu.createItem(tx, scope.tenantId, loc, input)));
  }
  updateItem(scope: MerchantScope, id: string, patch: MenuItemPatch): Promise<MenuItem> {
    return this.merchant(scope, async (tx, loc) => this.itemOf(tx, loc, await menu.updateItem(tx, loc, id, patch)));
  }
  /** "Agotado hoy" de un toque. */
  setSoldOut(scope: MerchantScope, id: string, soldOut: boolean): Promise<MenuItem> {
    return this.updateItem(scope, id, { soldOut });
  }
  deleteItem(scope: MerchantScope, id: string): Promise<void> {
    return this.merchant(scope, (tx, loc) => menu.deleteItem(tx, loc, id));
  }

  createOptionGroup(scope: MerchantScope, input: MenuOptionGroupInput): Promise<MenuOptionGroup> {
    return this.merchant(scope, async (tx, loc) => this.groupOf(tx, loc, await menu.createGroup(tx, scope.tenantId, loc, input)));
  }
  updateOptionGroup(scope: MerchantScope, id: string, patch: MenuOptionGroupPatch): Promise<MenuOptionGroup> {
    return this.merchant(scope, async (tx, loc) => this.groupOf(tx, loc, await menu.updateGroup(tx, loc, id, patch)));
  }
  deleteOptionGroup(scope: MerchantScope, id: string): Promise<void> {
    return this.merchant(scope, (tx, loc) => menu.deleteGroup(tx, loc, id));
  }

  createOption(scope: MerchantScope, input: MenuOptionInput): Promise<MenuOption> {
    return this.merchant(scope, (tx, loc) => menu.createOption(tx, scope.tenantId, loc, input));
  }
  updateOption(scope: MerchantScope, id: string, patch: MenuOptionPatch): Promise<MenuOption> {
    return this.merchant(scope, (tx, loc) => menu.updateOption(tx, loc, id, patch));
  }
  deleteOption(scope: MerchantScope, id: string): Promise<void> {
    return this.merchant(scope, (tx, loc) => menu.deleteOption(tx, loc, id));
  }

  private async itemOf(tx: Tx, locationId: string, id: string): Promise<MenuItem> {
    const tree = await menu.menuTree(tx, locationId);
    return tree.categories.flatMap((c) => c.items).find((i) => i.id === id)!;
  }
  private async groupOf(tx: Tx, locationId: string, id: string): Promise<MenuOptionGroup> {
    const tree = await menu.menuTree(tx, locationId);
    return tree.categories.flatMap((c) => c.items).flatMap((i) => i.optionGroups).find((g) => g.id === id)!;
  }

  // ---------------------------------------------------------------------
  // Ajustes
  // ---------------------------------------------------------------------

  /** Los ajustes del sitio (sin fila: valores por defecto, todo apagado) y si el negocio tiene el módulo. */
  getSettings(scope: MerchantScope): Promise<{ settings: OrderSettings; moduleEnabled: boolean; currency: string }> {
    return this.merchant(scope, async (tx, loc) => {
      const t = await tenantInfo(tx, scope.tenantId);
      return { settings: await loadSettings(tx, loc), moduleEnabled: t.hasModule, currency: t.currency };
    });
  }

  async updateSettings(scope: MerchantScope, raw: OrderSettingsPatch): Promise<OrderSettings> {
    const patch = OrderSettingsPatch.parse(raw);
    return this.merchant(scope, async (tx, loc) => {
      const t = await tenantInfo(tx, scope.tenantId);
      const next: OrderSettings = { ...(await loadSettings(tx, loc)) };
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (next as any)[k] = v;
      if (!t.hasModule && (next.enabled || next.accepting)) {
        throw new MerchantError("conflict", "El negocio no tiene el módulo de pedidos", "orders_disabled");
      }
      if (next.accepting && !next.enabled) next.accepting = false;
      return this.writeSettings(tx, scope.tenantId, loc, next);
    });
  }

  /** El interruptor diario "Recibiendo pedidos" (lo usa también el equipo, no solo el administrador). */
  async setAccepting(staff: StaffContext, accepting: boolean): Promise<SettingsResult> {
    return withTenant(this.db, staff.tenantId, async (tx) => {
      const t = await tenantInfo(tx, staff.tenantId);
      if (!t.hasModule) return fail("orders_disabled");
      const current = await loadSettings(tx, staff.locationId);
      if (!current.enabled) return fail("orders_disabled");
      const settings = await this.writeSettings(tx, staff.tenantId, staff.locationId, { ...current, accepting });
      return { ok: true as const, settings };
    });
  }

  private async writeSettings(tx: Tx, tenantId: string, locationId: string, s: OrderSettings): Promise<OrderSettings> {
    const { rows } = await tx.query(
      `INSERT INTO order_settings (location_id, tenant_id, enabled, accepting, allowed_types, prep_minutes, delivery_fee,
                                   delivery_min_order, delivery_areas, max_order_total, updated_at)
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11)
       ON CONFLICT (location_id) DO UPDATE
         SET enabled = EXCLUDED.enabled, accepting = EXCLUDED.accepting, allowed_types = EXCLUDED.allowed_types,
             prep_minutes = EXCLUDED.prep_minutes, delivery_fee = EXCLUDED.delivery_fee,
             delivery_min_order = EXCLUDED.delivery_min_order, delivery_areas = EXCLUDED.delivery_areas,
             max_order_total = EXCLUDED.max_order_total, updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [locationId, tenantId, s.enabled, s.accepting, s.allowedTypes, s.prepMinutes, s.deliveryFee, s.deliveryMinOrder, s.deliveryAreas, s.maxOrderTotal, this.clock()],
    );
    return mapSettings(rows[0]);
  }

  // ---------------------------------------------------------------------
  // Agente
  // ---------------------------------------------------------------------

  /** ¿Se puede pedir en este sitio? Módulo + sitio habilitado + algo que ofrecer (lo usa el agente para decidir sus herramientas). */
  async availability(ctx: ConversationContext): Promise<{ available: boolean; settings: OrderSettings; currency: string }> {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const t = await tenantInfo(tx, ctx.tenantId);
      const settings = await loadSettings(tx, ctx.locationId);
      if (!t.hasModule || !settings.enabled) return { available: false, settings, currency: t.currency };
      const m = await menu.agentMenu(tx, ctx.locationId, t.currency, "es");
      return { available: m.categories.length > 0, settings, currency: t.currency };
    });
  }

  /** La carta que ve el agente: solo lo disponible. Vacía si el negocio no tiene el módulo o el sitio no lo habilitó. */
  async agentMenu(ctx: ConversationContext, locale: "es" | "en" = "es"): Promise<AgentMenu> {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const t = await tenantInfo(tx, ctx.tenantId);
      const settings = await loadSettings(tx, ctx.locationId);
      if (!t.hasModule || !settings.enabled) return { currency: t.currency, categories: [] };
      return menu.agentMenu(tx, ctx.locationId, t.currency, locale);
    });
  }

  /**
   * Revisa módulo, sitio habilitado y "recibiendo pedidos". Cotizar y confirmar exigen que se esté recibiendo:
   * si el equipo cierra a media conversación, el cliente no puede confirmar lo que ya cotizó.
   */
  private async gate(tx: Tx, tenantId: string, locationId: string) {
    const t = await tenantInfo(tx, tenantId);
    const settings = await loadSettings(tx, locationId);
    if (!t.hasModule || !settings.enabled) return { failure: fail("orders_disabled") };
    if (!settings.accepting) return { failure: fail("orders_not_accepting") };
    return { failure: null, settings, country: t.country, currency: t.currency };
  }

  /**
   * Valida el pedido contra la carta del sitio, calcula los totales y deja UN borrador vivo en la conversación
   * (si había otro, lo reemplaza). No consume número ni deja eventos: aún no es un pedido.
   */
  async quote(ctx: ConversationContext, raw: unknown): Promise<QuoteResult> {
    const parsed = QuoteInput.safeParse(raw);
    if (!parsed.success || !ctx.conversationId) {
      return fail("invalid_order", { issues: parsed.success ? ["falta la conversación"] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
    }
    const input = parsed.data;
    const conversationId = ctx.conversationId;
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const g = await this.gate(tx, ctx.tenantId, ctx.locationId);
      if (g.failure) return g.failure;
      const { settings, currency } = g;
      if (!settings.allowedTypes.includes(input.type)) return fail("order_type_not_allowed", { allowed: settings.allowedTypes });

      // hora pedida: futura y cercana
      let requestedFor: Date | null = null;
      if (input.requestedFor) {
        requestedFor = new Date(input.requestedFor);
        if (requestedFor.getTime() < now.getTime() || requestedFor.getTime() > now.getTime() + MAX_REQUESTED_AHEAD_DAYS * DAY_MS) {
          return fail("requested_time_invalid");
        }
      }

      // mesa (solo dine_in): del sitio, tipo mesa y activa
      let table: { id: string; name: string } | null = null;
      if (input.type === "dine_in") {
        if (!input.tableId && !input.tableName?.trim()) return fail("table_required");
        const { rows } = input.tableId
          ? await tx.query("SELECT id, name FROM resources WHERE id = $1 AND location_id = $2 AND kind = 'table' AND is_active", [input.tableId, ctx.locationId])
          : await tx.query(
              "SELECT id, name FROM resources WHERE location_id = $1 AND kind = 'table' AND is_active AND lower(btrim(name)) = lower($2)",
              [ctx.locationId, input.tableName!.trim().replace(/\s+/g, " ")],
            );
        if (rows.length !== 1) return fail("table_not_found");
        table = rows[0];
      }

      // dirección (solo delivery)
      const address = input.type === "delivery" ? input.deliveryAddress?.trim() : undefined;
      if (input.type === "delivery" && !address) return fail("address_required");

      // líneas
      const lines = await this.priceLines(tx, ctx.locationId, input.items);
      if (!lines.ok) return lines;
      const subtotal = lines.lines.reduce((n, l) => n + l.lineTotal, 0);
      const deliveryFee = input.type === "delivery" ? settings.deliveryFee : 0;
      const total = subtotal + deliveryFee;
      if (input.type === "delivery" && subtotal < settings.deliveryMinOrder) {
        return fail("order_minimum_not_met", { minimum: settings.deliveryMinOrder, subtotal });
      }
      if (total > MAX_ORDER_TOTAL_ABSOLUTE || (settings.maxOrderTotal !== null && total > settings.maxOrderTotal)) {
        return fail("order_total_too_high", { maximum: settings.maxOrderTotal ?? MAX_ORDER_TOTAL_ABSOLUTE });
      }

      const contact = await contactFor(tx, ctx, input.contactName ?? null, false);

      // un solo borrador vivo por conversación (el índice único lo garantiza)
      await tx.query("DELETE FROM orders WHERE conversation_id = $1 AND status = 'draft'", [conversationId]);
      const { rows } = await tx.query(
        `INSERT INTO orders (tenant_id, location_id, type, status, customer_id, conversation_id, contact_name, resource_id, table_name,
                             delivery_address, delivery_notes, requested_for, subtotal, delivery_fee, total, currency, notes, expires_at,
                             created_at, updated_at)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18) RETURNING id`,
        [
          ctx.tenantId,
          ctx.locationId,
          input.type,
          contact.customerId,
          conversationId,
          input.contactName?.trim() || null,
          table?.id ?? null,
          table?.name ?? null,
          address ?? null,
          input.type === "delivery" ? input.deliveryNotes?.trim() || null : null,
          requestedFor,
          subtotal,
          deliveryFee,
          total,
          currency,
          input.notes?.trim() || null,
          new Date(now.getTime() + ORDER_DRAFT_TTL_MIN * 60_000),
          now,
        ],
      );
      const id: string = rows[0].id;
      let position = 0;
      for (const l of lines.lines) {
        await tx.query(
          `INSERT INTO order_items (tenant_id, order_id, position, item_id, name, name_en, unit_price, quantity, line_total, options, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
          [ctx.tenantId, id, position++, l.itemId, l.name, l.nameEn, l.unitPrice, l.quantity, l.lineTotal, JSON.stringify(l.options), l.notes],
        );
      }
      const missingContact: ContactField[] = [];
      if (!contact.name) missingContact.push("name");
      if (!contact.phone && (needsPhone(ctx) || !contact.email)) missingContact.push("phone");
      return { ok: true as const, order: await viewOrder(tx, id), missingContact };
    });
  }

  /** Valida cada línea contra la carta y calcula precios. Los precios salen de la base, nunca de la entrada. */
  private async priceLines(tx: Tx, locationId: string, input: QuoteInput["items"]) {
    const itemIds = [...new Set(input.map((l) => l.itemId))];
    const { rows: items } = await tx.query(
      `SELECT i.id, i.name, i.name_en, i.price, i.is_active, i.sold_out, c.is_active AS category_active
         FROM menu_items i JOIN menu_categories c ON c.id = i.category_id
        WHERE i.location_id = $1 AND i.id = ANY($2)`,
      [locationId, itemIds],
    );
    const { rows: groups } = await tx.query("SELECT * FROM menu_option_groups WHERE location_id = $1 AND item_id = ANY($2)", [locationId, itemIds]);
    const { rows: options } = await tx.query("SELECT * FROM menu_options WHERE location_id = $1 AND group_id = ANY($2)", [locationId, groups.map((g) => g.id)]);
    const itemById = new Map(items.map((i) => [i.id, i]));
    const groupById = new Map(groups.map((g) => [g.id, g]));
    const optionById = new Map(options.map((o) => [o.id, o]));

    const lines: PricedLine[] = [];
    for (const line of input) {
      const item = itemById.get(line.itemId);
      if (!item || !item.is_active || item.sold_out || !item.category_active) return fail("menu_item_unavailable", { itemId: line.itemId });
      if (new Set(line.optionIds).size !== line.optionIds.length) return fail("option_invalid", { itemId: line.itemId });
      const chosen: any[] = [];
      for (const optionId of line.optionIds) {
        const o = optionById.get(optionId);
        const g = o && groupById.get(o.group_id);
        if (!o || !g || g.item_id !== line.itemId || !o.is_active) return fail("option_invalid", { itemId: line.itemId, optionId });
        chosen.push({ o, g });
      }
      for (const g of groups.filter((x) => x.item_id === line.itemId)) {
        const n = chosen.filter((c) => c.g.id === g.id).length;
        if (n < g.min_select || n > g.max_select) return fail("option_invalid", { itemId: line.itemId, group: g.name, min: g.min_select, max: g.max_select });
      }
      const unitPrice = item.price + chosen.reduce((n, c) => n + c.o.price_delta, 0);
      lines.push({
        itemId: item.id,
        name: item.name,
        nameEn: item.name_en,
        unitPrice,
        quantity: line.quantity,
        lineTotal: unitPrice * line.quantity,
        options: chosen.map(({ o, g }) => ({ optionId: o.id, group: g.name, groupEn: g.name_en, name: o.name, nameEn: o.name_en, priceDelta: o.price_delta })),
        notes: line.notes?.trim() || null,
      });
    }
    return { ok: true as const, lines };
  }

  /**
   * Confirma el borrador de ESTA conversación: pasa a `new`, recibe su número correlativo y queda con los
   * precios congelados que el cliente vio al cotizar. Exige contacto completo (nombre y teléfono) y que se esté
   * recibiendo pedidos; el producto sigue disponible (el precio no se recalcula).
   */
  async confirm(ctx: ConversationContext, orderId: string): Promise<OrderResult> {
    if (!UUID.test(orderId) || !ctx.conversationId) return fail("order_not_found");
    const result = await withTenant(this.db, ctx.tenantId, async (tx): Promise<OrderResult> => {
      const now = this.clock();
      const { rows } = await tx.query("SELECT * FROM orders WHERE id = $1 AND location_id = $2 AND conversation_id = $3 FOR UPDATE", [
        orderId,
        ctx.locationId,
        ctx.conversationId,
      ]);
      const o = rows[0];
      if (!o) return fail("order_not_found");
      if (o.status !== "draft") return fail("order_invalid_transition", { status: o.status });
      if (o.expires_at < now) return fail("order_draft_expired");

      const g = await this.gate(tx, ctx.tenantId, ctx.locationId);
      if (g.failure) return g.failure;
      if (!g.settings.allowedTypes.includes(o.type)) return fail("order_type_not_allowed", { allowed: g.settings.allowedTypes });

      // lo cotizado debe seguir disponible (el precio no cambia: es el que vio el cliente)
      const { rows: lineRows } = await tx.query("SELECT item_id, options FROM order_items WHERE order_id = $1", [orderId]);
      const itemIds = lineRows.map((l) => l.item_id).filter(Boolean);
      const optionIds = lineRows.flatMap((l) => (l.options as OrderOption[]).map((x) => x.optionId)).filter(Boolean);
      const { rows: okItems } = await tx.query(
        `SELECT i.id FROM menu_items i JOIN menu_categories c ON c.id = i.category_id
          WHERE i.id = ANY($1) AND i.is_active AND NOT i.sold_out AND c.is_active`,
        [itemIds],
      );
      if (lineRows.some((l) => !l.item_id) || new Set(itemIds).size !== okItems.length) return fail("menu_item_unavailable");
      const { rows: okOptions } = await tx.query("SELECT id FROM menu_options WHERE id = ANY($1) AND is_active", [optionIds]);
      if (new Set(optionIds).size !== okOptions.length) return fail("option_invalid");
      if (o.type === "dine_in") {
        const t = o.resource_id && (await tx.query("SELECT 1 FROM resources WHERE id = $1 AND kind = 'table' AND is_active", [o.resource_id]));
        if (!t || !t.rowCount) return fail("table_not_found");
      }

      // contacto: nombre y teléfono (el teléfono se normaliza con el país del negocio)
      const contact = await contactFor(tx, ctx, o.contact_name, true);
      const phone = contact.phone ? normalizePhone(contact.phone, await tenantCountry(tx, ctx.tenantId)) : null;
      const missing: ContactField[] = [];
      if (!contact.name) missing.push("name");
      if (!phone && (needsPhone(ctx) || !contact.email)) missing.push("phone");
      if (missing.length) return fail("contact_required", { missing });

      // El contador del sitio serializa a quienes confirman a la vez: la fila queda bloqueada hasta el final
      // de la transacción, así que el límite se revisa sin carreras y el número sale correlativo y sin huecos.
      await tx.query("INSERT INTO order_counters (location_id, tenant_id) VALUES ($1, $2) ON CONFLICT (location_id) DO NOTHING", [
        ctx.locationId,
        ctx.tenantId,
      ]);
      await tx.query("SELECT 1 FROM order_counters WHERE location_id = $1 FOR UPDATE", [ctx.locationId]);

      // antiabuso: pedidos ya confirmados en la última hora por esta conversación, teléfono o correo
      const email = contact.email ? contact.email.toLowerCase() : null;
      const recent = await tx.query(
        `SELECT count(*)::int AS n FROM orders
          WHERE status <> 'draft' AND placed_at >= $1
            AND (conversation_id = $2 OR contact_phone = $3 OR ($4::text IS NOT NULL AND lower(contact_email) = $4))`,
        [new Date(now.getTime() - 60 * 60_000), ctx.conversationId, phone, email],
      );
      if (recent.rows[0].n >= MAX_ORDERS_PER_HOUR) return fail("too_many_orders");

      const { rows: counter } = await tx.query("UPDATE order_counters SET last_number = last_number + 1 WHERE location_id = $1 RETURNING last_number", [
        ctx.locationId,
      ]);
      await tx.query(
        `UPDATE orders SET status = 'new', number = $2, customer_id = $3, contact_name = $4, contact_phone = $5, contact_email = $6,
                           placed_at = $7, expires_at = NULL, updated_at = $7
          WHERE id = $1`,
        [orderId, counter[0].last_number, contact.customerId, contact.name, phone, contact.email, now],
      );
      await logEvent(tx, ctx.tenantId, orderId, "placed", "agent", { channel: ctx.channel });
      return { ok: true, order: await viewOrder(tx, orderId) };
    });
    if (result.ok) await this.changed({ tenantId: ctx.tenantId, orderId, kind: "placed", from: "draft", to: "new", by: "agent" });
    return result;
  }

  /** Pedidos de este cliente (de esta conversación o de su cliente verificado): nunca los borradores. */
  private async ownRows(tx: Tx, ctx: ConversationContext, extra: string, params: unknown[]) {
    const customerIds = await ownedCustomerIds(tx, ctx);
    const { rows } = await tx.query(
      `SELECT * FROM orders
        WHERE location_id = $1 AND status <> 'draft'
          AND (($2::uuid IS NOT NULL AND conversation_id = $2) OR customer_id = ANY($3::uuid[]))
          ${extra}`,
      [ctx.locationId, ctx.conversationId ?? null, customerIds, ...params],
    );
    return rows;
  }

  /** Estado de un pedido propio. */
  async status(ctx: ConversationContext, orderId: string): Promise<OrderResult> {
    if (!UUID.test(orderId)) return fail("order_not_found");
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const rows = await this.ownRows(tx, ctx, "AND id = $4", [orderId]);
      return rows[0] ? { ok: true as const, order: (await viewOrders(tx, rows))[0]! } : fail("order_not_found");
    });
  }

  /** Los pedidos propios más recientes. */
  async listOwn(ctx: ConversationContext, limit = 10): Promise<Order[]> {
    return withTenant(this.db, ctx.tenantId, async (tx) =>
      viewOrders(tx, await this.ownRows(tx, ctx, "ORDER BY placed_at DESC, number DESC LIMIT $4", [Math.max(1, Math.min(limit, 50))])),
    );
  }

  /** El cliente cancela su pedido, solo mientras está en `new` (después ya lo está preparando el negocio). */
  async cancelByCustomer(ctx: ConversationContext, orderId: string): Promise<OrderResult> {
    if (!UUID.test(orderId)) return fail("order_not_found");
    const result = await withTenant(this.db, ctx.tenantId, async (tx): Promise<OrderResult> => {
      const own = await this.ownRows(tx, ctx, "AND id = $4", [orderId]);
      if (!own[0]) return fail("order_not_found");
      const { rows } = await tx.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      if (rows[0].status !== "new") return fail("order_invalid_transition", { status: rows[0].status });
      await tx.query("UPDATE orders SET status = 'cancelled', cancel_reason = 'customer', updated_at = $2 WHERE id = $1", [orderId, this.clock()]);
      await logEvent(tx, ctx.tenantId, orderId, "cancelled", "customer", { channel: ctx.channel });
      return { ok: true, order: await viewOrder(tx, orderId) };
    });
    if (result.ok) await this.changed({ tenantId: ctx.tenantId, orderId, kind: "status_changed", from: "new", to: "cancelled", by: "customer" });
    return result;
  }

  // ---------------------------------------------------------------------
  // Equipo (consola)
  // ---------------------------------------------------------------------

  /** Pedidos del sitio, del más reciente al más antiguo; los borradores no se muestran. */
  async listOrders(scope: MerchantScope, filter: OrderListFilter = {}): Promise<Order[]> {
    return this.merchant(scope, async (tx, loc) => {
      const statuses = filter.status ? (Array.isArray(filter.status) ? filter.status : [filter.status]) : null;
      const { rows } = await tx.query(
        `SELECT * FROM orders
          WHERE location_id = $1 AND status <> 'draft'
            AND ($2::text[] IS NULL OR status = ANY($2))
            AND ($3::timestamptz IS NULL OR placed_at >= $3)
            AND ($4::timestamptz IS NULL OR placed_at < $4)
          ORDER BY placed_at DESC, number DESC
          LIMIT $5`,
        [loc, statuses, filter.from ?? null, filter.to ?? null, Math.max(1, Math.min(filter.limit ?? 100, 200))],
      );
      return viewOrders(tx, rows);
    });
  }

  /** Un pedido con su historial. */
  async getOrder(scope: MerchantScope, orderId: string): Promise<OrderDetail | null> {
    if (!UUID.test(orderId)) return null;
    return this.merchant(scope, async (tx, loc) => {
      const { rows } = await tx.query("SELECT * FROM orders WHERE id = $1 AND location_id = $2 AND status <> 'draft'", [orderId, loc]);
      if (!rows[0]) return null;
      const order = (await viewOrders(tx, rows))[0]!;
      const { rows: events } = await tx.query("SELECT * FROM order_events WHERE order_id = $1 ORDER BY id", [orderId]);
      return {
        ...order,
        events: events.map((e): OrderEvent => ({ id: Number(e.id), event: e.event, actor: e.actor, payload: e.payload, createdAt: e.created_at.toISOString() })),
      };
    });
  }

  /** Pedidos nuevos (sin atender) del sitio, para el contador del menú. */
  async newCount(scope: MerchantScope): Promise<number> {
    return this.merchant(scope, async (tx, loc) => {
      const { rows } = await tx.query("SELECT count(*)::int AS n FROM orders WHERE location_id = $1 AND status = 'new'", [loc]);
      return rows[0].n;
    });
  }

  /**
   * Cambia el estado con la máquina estricta: new → preparing → ready → completed, y cancelar desde
   * new, preparing o ready (con motivo). Sin saltos ni retrocesos. Funciona aunque el módulo se haya apagado:
   * los pedidos ya recibidos se siguen atendiendo.
   */
  async changeStatus(staff: StaffContext, orderId: string, to: OrderTargetStatus, reason?: string | null): Promise<OrderResult> {
    if (!UUID.test(orderId)) return fail("order_not_found");
    const cleanReason = reason?.trim().slice(0, MAX_CANCEL_REASON) || null;
    let from: OrderStatus = "new";
    const result = await withTenant(this.db, staff.tenantId, async (tx): Promise<OrderResult> => {
      const { rows } = await tx.query("SELECT status FROM orders WHERE id = $1 AND location_id = $2 AND status <> 'draft' FOR UPDATE", [orderId, staff.locationId]);
      if (!rows[0]) return fail("order_not_found");
      from = rows[0].status;
      if (!(ORDER_TRANSITIONS[from as OrderStatus] as readonly string[]).includes(to)) return fail("order_invalid_transition", { from, to });
      if (to === "cancelled" && !cleanReason) return fail("cancel_reason_required");
      await tx.query("UPDATE orders SET status = $2, cancel_reason = $3, updated_at = $4 WHERE id = $1", [orderId, to, to === "cancelled" ? cleanReason : null, this.clock()]);
      await logEvent(tx, staff.tenantId, orderId, to, staffActor(staff), to === "cancelled" ? { reason: cleanReason } : {});
      return { ok: true, order: await viewOrder(tx, orderId) };
    });
    if (result.ok) await this.changed({ tenantId: staff.tenantId, orderId, kind: "status_changed", from, to, by: "staff" });
    return result;
  }

  // ---------------------------------------------------------------------
  // Mantenimiento
  // ---------------------------------------------------------------------

  /** Borra los borradores vencidos de todos los negocios (función SECURITY DEFINER: solo devuelve un conteo). */
  async expireDrafts(now: Date = this.clock()): Promise<number> {
    const { rows } = await this.db.query("SELECT orders_expire_drafts($1) AS n", [now]);
    return rows[0].n;
  }
}

export type SettingsResult = { ok: true; settings: OrderSettings } | OrderFailure;

interface PricedLine {
  itemId: string;
  name: string;
  nameEn: string | null;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  options: OrderOption[];
  notes: string | null;
}
