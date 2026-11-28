import { z } from "zod";
import { Id } from "./common.js";

// ---------- Pedidos (retiro, mesa y delivery) ----------
// Carta del sitio, ajustes, cotización y pedidos. Sin pago en línea. El dinero va siempre en enteros, en la
// unidad mínima de la moneda del negocio (pesos o centavos); los totales los calcula solo el motor.
// La migración 0025 repite los valores permitidos en sus CHECK.

// ---------- Límites (una sola vez; los usan el motor y las consolas) ----------

export const MAX_ORDER_LINES = 30;
export const MIN_LINE_QUANTITY = 1;
export const MAX_LINE_QUANTITY = 20;
export const MAX_ORDER_NOTES = 300;
export const MAX_DELIVERY_ADDRESS = 300;
export const MAX_DELIVERY_NOTES = 300;
export const MAX_CONTACT_NAME = 120;
export const MAX_CANCEL_REASON = 300;
export const MAX_DELIVERY_AREAS = 1000;
/** precio de un producto o diferencia de una opción, en la unidad mínima */
export const MAX_MENU_PRICE = 10_000_000;
/** el total de un pedido nunca pasa de esto (cabe en integer de Postgres), con o sin tope del negocio */
export const MAX_ORDER_TOTAL_ABSOLUTE = 2_000_000_000;
/** cuánto vive un borrador (cotización) sin confirmarse */
export const ORDER_DRAFT_TTL_MIN = 15;
/** antiabuso: pedidos que puede hacer un teléfono, correo o conversación en una hora */
export const MAX_ORDERS_PER_HOUR = 3;
/** la hora pedida (requestedFor) no puede estar más lejos que esto */
export const MAX_REQUESTED_AHEAD_DAYS = 7;
/** tamaño máximo de la carta de un sitio */
export const MAX_MENU_CATEGORIES = 50;
export const MAX_MENU_ITEMS = 500;
export const MAX_OPTION_GROUPS_PER_ITEM = 10;
export const MAX_OPTIONS_PER_GROUP = 30;

// ---------- Enumeraciones ----------

export const ORDER_TYPES = ["pickup", "dine_in", "delivery"] as const;
export const OrderType = z.enum(ORDER_TYPES);
export type OrderType = z.infer<typeof OrderType>;

export const ORDER_STATUSES = ["draft", "new", "preparing", "ready", "completed", "cancelled"] as const;
export const OrderStatus = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof OrderStatus>;

/** Estados que puede pedir el equipo (no hay vuelta a `new` ni a `draft`). */
export const ORDER_TARGET_STATUSES = ["preparing", "ready", "completed", "cancelled"] as const;
export const OrderTargetStatus = z.enum(ORDER_TARGET_STATUSES);
export type OrderTargetStatus = z.infer<typeof OrderTargetStatus>;

/** Máquina de estados estricta: de cada estado, a cuáles puede pasar el equipo. El cliente solo cancela en `new`. */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderTargetStatus[]> = {
  draft: [],
  new: ["preparing", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

export const ORDER_EVENTS = ["placed", "preparing", "ready", "completed", "cancelled"] as const;
export const OrderEventName = z.enum(ORDER_EVENTS);
export type OrderEventName = z.infer<typeof OrderEventName>;

// ---------- Carta ----------

const Name = (max: number) => z.string().trim().min(1, "Escribe el nombre").max(max);
const OptionalEn = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));
const Description = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? v : null));
const Price = z.number().int().min(0).max(MAX_MENU_PRICE);
const SortOrder = z.number().int().min(0).max(100_000);

export const MenuCategoryInput = z
  .object({
    name: Name(80),
    nameEn: OptionalEn(80).default(null),
    sortOrder: SortOrder.default(0),
    isActive: z.boolean().default(true),
  })
  .strict();
export type MenuCategoryInput = z.infer<typeof MenuCategoryInput>;
export const MenuCategoryPatch = z
  .object({ name: Name(80), nameEn: OptionalEn(80), sortOrder: SortOrder, isActive: z.boolean() })
  .partial()
  .strict();
export type MenuCategoryPatch = z.infer<typeof MenuCategoryPatch>;

export const MenuItemInput = z
  .object({
    categoryId: Id,
    name: Name(120),
    nameEn: OptionalEn(120).default(null),
    description: Description(500).default(null),
    descriptionEn: Description(500).default(null),
    price: Price,
    isActive: z.boolean().default(true),
    soldOut: z.boolean().default(false),
    sortOrder: SortOrder.default(0),
  })
  .strict();
export type MenuItemInput = z.infer<typeof MenuItemInput>;
export const MenuItemPatch = z
  .object({
    categoryId: Id,
    name: Name(120),
    nameEn: OptionalEn(120),
    description: Description(500),
    descriptionEn: Description(500),
    price: Price,
    isActive: z.boolean(),
    soldOut: z.boolean(),
    sortOrder: SortOrder,
  })
  .partial()
  .strict();
export type MenuItemPatch = z.infer<typeof MenuItemPatch>;

const GroupBase = {
  name: Name(80),
  nameEn: OptionalEn(80),
  minSelect: z.number().int().min(0).max(20),
  maxSelect: z.number().int().min(1).max(20),
  sortOrder: SortOrder,
};
export const MenuOptionGroupInput = z
  .object({
    itemId: Id,
    name: GroupBase.name,
    nameEn: GroupBase.nameEn.default(null),
    minSelect: GroupBase.minSelect.default(0),
    maxSelect: GroupBase.maxSelect.default(1),
    sortOrder: GroupBase.sortOrder.default(0),
  })
  .strict()
  .refine((g) => g.maxSelect >= g.minSelect, { message: "El máximo no puede ser menor que el mínimo", path: ["maxSelect"] });
export type MenuOptionGroupInput = z.infer<typeof MenuOptionGroupInput>;
/** En un cambio, el motor revisa mínimo y máximo contra lo guardado. */
export const MenuOptionGroupPatch = z.object(GroupBase).partial().strict();
export type MenuOptionGroupPatch = z.infer<typeof MenuOptionGroupPatch>;

export const MenuOptionInput = z
  .object({
    groupId: Id,
    name: Name(80),
    nameEn: OptionalEn(80).default(null),
    priceDelta: Price.default(0),
    isActive: z.boolean().default(true),
    sortOrder: SortOrder.default(0),
  })
  .strict();
export type MenuOptionInput = z.infer<typeof MenuOptionInput>;
export const MenuOptionPatch = z
  .object({ name: Name(80), nameEn: OptionalEn(80), priceDelta: Price, isActive: z.boolean(), sortOrder: SortOrder })
  .partial()
  .strict();
export type MenuOptionPatch = z.infer<typeof MenuOptionPatch>;

export const MenuCategory = z.object({
  id: Id,
  name: z.string(),
  nameEn: z.string().nullable(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
});
export type MenuCategory = z.infer<typeof MenuCategory>;

export const MenuOption = z.object({
  id: Id,
  groupId: Id,
  name: z.string(),
  nameEn: z.string().nullable(),
  priceDelta: z.number().int(),
  isActive: z.boolean(),
  sortOrder: z.number().int(),
});
export type MenuOption = z.infer<typeof MenuOption>;

export const MenuOptionGroup = z.object({
  id: Id,
  itemId: Id,
  name: z.string(),
  nameEn: z.string().nullable(),
  minSelect: z.number().int(),
  maxSelect: z.number().int(),
  sortOrder: z.number().int(),
  options: z.array(MenuOption),
});
export type MenuOptionGroup = z.infer<typeof MenuOptionGroup>;

export const MenuItem = z.object({
  id: Id,
  categoryId: Id,
  name: z.string(),
  nameEn: z.string().nullable(),
  description: z.string().nullable(),
  descriptionEn: z.string().nullable(),
  price: z.number().int(),
  isActive: z.boolean(),
  soldOut: z.boolean(),
  sortOrder: z.number().int(),
  optionGroups: z.array(MenuOptionGroup),
});
export type MenuItem = z.infer<typeof MenuItem>;

/** La carta completa del sitio, con todo (también lo inactivo), para la consola. */
export const MenuTree = z.object({
  categories: z.array(MenuCategory.extend({ items: z.array(MenuItem) })),
});
export type MenuTree = z.infer<typeof MenuTree>;

/** Lo que ve el agente: solo lo disponible, en un idioma y compacto. */
export const AgentMenu = z.object({
  currency: z.string(),
  categories: z.array(
    z.object({
      name: z.string(),
      items: z.array(
        z.object({
          id: Id,
          name: z.string(),
          description: z.string().nullable(),
          price: z.number().int(),
          optionGroups: z.array(
            z.object({
              name: z.string(),
              min: z.number().int(),
              max: z.number().int(),
              options: z.array(z.object({ id: Id, name: z.string(), priceDelta: z.number().int() })),
            }),
          ),
        }),
      ),
    }),
  ),
});
export type AgentMenu = z.infer<typeof AgentMenu>;

// ---------- Ajustes de pedidos del sitio ----------

export const AllowedTypes = z
  .array(OrderType)
  .min(1, "Elige al menos un tipo de pedido")
  .refine((a) => new Set(a).size === a.length, "Tipos repetidos");

export const OrderSettings = z.object({
  enabled: z.boolean(),
  accepting: z.boolean(),
  allowedTypes: AllowedTypes,
  prepMinutes: z.number().int(),
  deliveryFee: z.number().int(),
  deliveryMinOrder: z.number().int(),
  deliveryAreas: z.string().nullable(),
  /** null = sin tope */
  maxOrderTotal: z.number().int().nullable(),
});
export type OrderSettings = z.infer<typeof OrderSettings>;

export const OrderSettingsPatch = z
  .object({
    enabled: z.boolean(),
    accepting: z.boolean(),
    allowedTypes: AllowedTypes,
    prepMinutes: z.number().int().min(0).max(480),
    deliveryFee: Price,
    deliveryMinOrder: Price,
    deliveryAreas: z
      .string()
      .trim()
      .max(MAX_DELIVERY_AREAS)
      .nullable()
      .transform((v) => (v ? v : null)),
    maxOrderTotal: z.number().int().min(1).max(MAX_ORDER_TOTAL_ABSOLUTE).nullable(),
  })
  .partial()
  .strict();
export type OrderSettingsPatch = z.infer<typeof OrderSettingsPatch>;

/** GET/PUT /orders/settings: los ajustes del sitio y si el negocio tiene el módulo (lo enciende la plataforma). */
export const OrderSettingsInfo = z.object({
  settings: OrderSettings,
  /** `tenants.modules` incluye 'orders'; sin esto, la carta y los ajustes no se pueden cambiar */
  moduleEnabled: z.boolean(),
  currency: z.string(),
});
export type OrderSettingsInfo = z.infer<typeof OrderSettingsInfo>;

/** Interruptor diario "Recibiendo pedidos". */
export const OrderAcceptingInput = z.object({ accepting: z.boolean() }).strict();
export type OrderAcceptingInput = z.infer<typeof OrderAcceptingInput>;

// ---------- Cotización ----------

const Notes = (max: number) => z.string().trim().max(max);

export const QuoteLineInput = z
  .object({
    itemId: Id,
    quantity: z.number().int().min(MIN_LINE_QUANTITY).max(MAX_LINE_QUANTITY),
    optionIds: z.array(Id).max(MAX_OPTIONS_PER_GROUP * MAX_OPTION_GROUPS_PER_ITEM).default([]),
    notes: Notes(MAX_ORDER_NOTES).optional(),
  })
  .strict();
export type QuoteLineInput = z.infer<typeof QuoteLineInput>;

export const QuoteInput = z
  .object({
    type: OrderType,
    items: z.array(QuoteLineInput).min(1, "El pedido está vacío").max(MAX_ORDER_LINES),
    /** pedido a la mesa: la mesa por id o por nombre (una de las dos) */
    tableId: Id.optional(),
    tableName: Notes(120).optional(),
    deliveryAddress: Notes(MAX_DELIVERY_ADDRESS).optional(),
    deliveryNotes: Notes(MAX_DELIVERY_NOTES).optional(),
    contactName: Notes(MAX_CONTACT_NAME).optional(),
    /** hora deseada (instante ISO); debe ser futura y dentro de MAX_REQUESTED_AHEAD_DAYS */
    requestedFor: z.iso.datetime({ offset: true }).optional(),
    notes: Notes(MAX_ORDER_NOTES).optional(),
  })
  .strict();
export type QuoteInput = z.infer<typeof QuoteInput>;

// ---------- Pedidos ----------

export const OrderOption = z.object({
  optionId: Id.nullable(),
  group: z.string(),
  groupEn: z.string().nullable(),
  name: z.string(),
  nameEn: z.string().nullable(),
  priceDelta: z.number().int(),
});
export type OrderOption = z.infer<typeof OrderOption>;

export const OrderItem = z.object({
  id: Id,
  itemId: Id.nullable(),
  name: z.string(),
  nameEn: z.string().nullable(),
  /** una unidad, con las opciones sumadas */
  unitPrice: z.number().int(),
  quantity: z.number().int(),
  lineTotal: z.number().int(),
  options: z.array(OrderOption),
  notes: z.string().nullable(),
});
export type OrderItem = z.infer<typeof OrderItem>;

export const OrderEvent = z.object({
  id: z.number().int(),
  event: OrderEventName,
  /** 'customer', 'agent' o 'staff:<id del usuario>' */
  actor: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export type OrderEvent = z.infer<typeof OrderEvent>;

export const Order = z.object({
  id: Id,
  locationId: Id,
  /** null mientras es borrador */
  number: z.number().int().nullable(),
  type: OrderType,
  status: OrderStatus,
  customerId: Id.nullable(),
  conversationId: Id.nullable(),
  contactName: z.string().nullable(),
  contactPhone: z.string().nullable(),
  contactEmail: z.string().nullable(),
  tableId: Id.nullable(),
  tableName: z.string().nullable(),
  deliveryAddress: z.string().nullable(),
  deliveryNotes: z.string().nullable(),
  requestedFor: z.iso.datetime().nullable(),
  subtotal: z.number().int(),
  deliveryFee: z.number().int(),
  total: z.number().int(),
  currency: z.string(),
  notes: z.string().nullable(),
  /** solo borradores */
  expiresAt: z.iso.datetime().nullable(),
  cancelReason: z.string().nullable(),
  placedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  items: z.array(OrderItem),
});
export type Order = z.infer<typeof Order>;

/** Un pedido con su historial (el detalle de la consola). */
export const OrderDetail = Order.extend({ events: z.array(OrderEvent) });
export type OrderDetail = z.infer<typeof OrderDetail>;

/** El equipo cambia el estado; para cancelar el motivo es obligatorio. */
export const OrderStatusChangeInput = z
  .object({ status: OrderTargetStatus, reason: Notes(MAX_CANCEL_REASON).optional() })
  .strict()
  .refine((v) => v.status !== "cancelled" || !!v.reason, { message: "Indica el motivo de la cancelación", path: ["reason"] });
export type OrderStatusChangeInput = z.infer<typeof OrderStatusChangeInput>;

/** El rango de fechas de la lista de pedidos no pasa de esto. */
export const MAX_ORDER_LIST_RANGE_DAYS = 93;

/** GET /orders?status&from&to: un pedido nunca es borrador aquí. */
export const OrderListQuery = z
  .object({
    status: z
      .union([OrderStatus.exclude(["draft"]), z
          .array(OrderStatus.exclude(["draft"]))
          .max(6)
          .refine((a) => new Set(a).size === a.length, "Estados repetidos"),
      ])
      .optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (!q.from || !q.to) return;
    const span = Date.parse(q.to) - Date.parse(q.from);
    if (span <= 0) ctx.addIssue({ code: "custom", path: ["to"], message: "La fecha final debe ser posterior a la inicial" });
    else if (span > MAX_ORDER_LIST_RANGE_DAYS * 86_400_000) {
      ctx.addIssue({ code: "custom", path: ["to"], message: `El rango puede ser de hasta ${MAX_ORDER_LIST_RANGE_DAYS} días` });
    }
  });
export type OrderListQuery = z.infer<typeof OrderListQuery>;

export const OrderList = z.object({ items: z.array(Order) });
export type OrderList = z.infer<typeof OrderList>;

/** GET /orders/count: pedidos nuevos (sin atender) del sitio, para el contador del menú. */
export const OrderCount = z.object({ count: z.number().int() });
export type OrderCount = z.infer<typeof OrderCount>;
