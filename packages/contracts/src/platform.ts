import { z } from "zod";
import { PaletteId } from "./chat.js";
import { BookingModel, HideablePage, HiddenPages, ModuleKey, PlatformModules } from "./common.js";
import { PoliciesBase, StayTime, StaffLabel, stayTimesIssue, stayTimesOk } from "./config.js";
import { Country, Currency, Id, LocalTime, Locale, Slug, TimeZone, Weekday } from "./common.js";

// ---------- Consola del owner (plataforma) ----------

/** Modelos que se pueden elegir: los que tienen precio conocido (core/agent/pricing.ts). */
export const AGENT_MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"] as const;
export const AgentModel = z.enum(AGENT_MODELS);
export type AgentModel = z.infer<typeof AgentModel>;

export const BusinessStatus = z.enum(["active", "suspended", "closed"]);
export type BusinessStatus = z.infer<typeof BusinessStatus>;

// ---------- Planes ----------

/** null = sin límite */
const Limit = z.number().int().min(1).max(1_000_000).nullable();

export const Plan = z.object({
  id: Id,
  name: z.string(),
  maxConversationsPerMonth: Limit,
  maxActiveStaff: Limit,
  maxLocations: z.number().int(),
  /** fuentes de la base de conocimiento; null = sin límite */
  maxKnowledgeSources: Limit,
  isDefault: z.boolean(),
  /** negocios que lo usan */
  businesses: z.number().int(),
});
export type Plan = z.infer<typeof Plan>;

export const PlanInput = z
  .object({
    name: z.string().trim().min(1, "Escribe el nombre").max(60),
    maxConversationsPerMonth: Limit,
    maxActiveStaff: Limit,
    maxLocations: z.number().int().min(1).max(100).default(1),
    /** sin indicar, al editar queda como estaba y al crear no tiene límite */
    maxKnowledgeSources: Limit.optional(),
    /** el de los negocios nuevos (solo puede haber uno) */
    isDefault: z.boolean().default(false),
  })
  .strict();
export type PlanInput = z.infer<typeof PlanInput>;

// ---------- Rubros (tipos de negocio) ----------

const Minutes = z.number().int().min(5).max(720);

/** en la unidad mínima de cada moneda (pesos y centavos) */
const TypePrice = z.object({ CLP: z.number().int().min(0).max(10_000_000), USD: z.number().int().min(0).max(10_000_000) }).strict();

const TypeService = z
  .object({
    name: z.string().trim().min(1, "Escribe el nombre").max(120),
    nameEn: z.string().trim().min(1, "Escribe el nombre").max(120),
    description: z.string().trim().max(1000),
    descriptionEn: z.string().trim().max(1000),
    durationMin: Minutes,
    bufferAfterMin: z.number().int().min(0).max(240).optional(),
    /** en la unidad mínima de cada moneda (pesos y centavos); null = sin precio */
    price: TypePrice.nullable(),
    /** mesas: duración según el tamaño del grupo (de menor a mayor) */
    durationRules: z
      .array(z.object({ partyMax: z.number().int().min(1).max(500), minutes: Minutes }).strict())
      .max(10)
      .refine((r) => r.every((x, i) => i === 0 || x.partyMax > r[i - 1].partyMax), "Los grupos van de menor a mayor")
      .optional(),
  })
  .strict();

const TypeTable = z
  .object({
    name: z.string().trim().min(1, "Escribe el nombre").max(60),
    capacityMin: z.number().int().min(1).max(50),
    capacityMax: z.number().int().min(1).max(50),
    /** cuántas mesas iguales (se numeran "Mesa 1", "Mesa 2"… si son varias) */
    count: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .refine((t) => t.capacityMin <= t.capacityMax, { message: "El mínimo no puede superar al máximo", path: ["capacityMax"] });

/** Alojamiento: un tipo de habitación y cuántas habitaciones iguales se crean ("Doble 1", "Doble 2"…). */
const TypeRoomType = z
  .object({
    name: z.string().trim().min(1, "Escribe el nombre").max(120),
    nameEn: z.string().trim().min(1, "Escribe el nombre").max(120),
    description: z.string().trim().max(1000).optional(),
    descriptionEn: z.string().trim().max(1000).optional(),
    /** huéspedes que caben en cada habitación */
    capacity: z.number().int().min(1).max(20),
    count: z.number().int().min(1).max(50),
    /** las habitaciones se llaman "<prefijo> <n>" (solo el prefijo si es una) */
    roomPrefix: z.string().trim().min(1, "Escribe el nombre").max(40),
    /** por noche; null = sin precio */
    pricePerNight: TypePrice.nullable(),
    minNights: z.number().int().min(1).max(60).default(1),
    maxNights: z.number().int().min(1).max(60).nullable().default(null),
  })
  .strict()
  .refine((r) => r.maxNights === null || r.minNights <= r.maxNights, {
    message: "Las noches mínimas no pueden superar a las máximas",
    path: ["minNights"],
  });

/** Lo que recibe un negocio nuevo del rubro: horario, políticas, estilo del chat, servicios y mesas (o habitaciones). */
export const BusinessTypeDefaults = z
  .object({
    /** staff y mesas; no aplica al alojamiento */
    hours: z
      .object({
        weekdays: z
          .array(Weekday)
          .min(1, "Elige al menos un día")
          .max(7)
          .refine((d) => new Set(d).size === d.length, "Hay días repetidos"),
        start: LocalTime,
        end: LocalTime,
      })
      .strict()
      .refine((h) => h.start < h.end, { message: "La apertura debe ser antes del cierre", path: ["end"] })
      .optional(),
    // los mismos topes que las políticas del negocio (opcionales aquí): un rubro no puede sembrar
    // un valor que después el negocio no pueda guardar desde su consola
    // (las horas de entrada y salida van en `stay`, no aquí)
    policies: PoliciesBase.omit({ checkInTime: true, checkOutTime: true }).extend({
      maxPartySize: PoliciesBase.shape.maxPartySize.optional(),
      pacingMaxCovers: PoliciesBase.shape.pacingMaxCovers.optional(),
    }),
    chat: z.object({ palette: PaletteId.exclude(["custom"]) }).strict(),
    /** solo profesionales: cuántas personas atiende a la vez cada profesional (por defecto 1) */
    staffCapacityMax: z.number().int().min(1).max(20).optional(),
    /** staff y mesas */
    services: z.array(TypeService).max(30).optional(),
    tables: z.array(TypeTable).max(100).optional(),
    /** alojamiento: horas de entrada y salida */
    stay: z
      .object({ checkInTime: StayTime, checkOutTime: StayTime })
      .strict()
      .refine(stayTimesOk, stayTimesIssue)
      .optional(),
    /** alojamiento: tipos de habitación */
    roomTypes: z.array(TypeRoomType).max(30).optional(),
  })
  .strict();
export type BusinessTypeDefaults = z.infer<typeof BusinessTypeDefaults>;

/** Cuántas habitaciones crea el rubro (la suma de los `count`). */
export function roomTotal(roomTypes: BusinessTypeDefaults["roomTypes"]): number {
  return (roomTypes ?? []).reduce((n, t) => n + t.count, 0);
}

export const MAX_TYPE_ROOMS = 200;

/**
 * Lo que un rubro debe (y no debe) traer según su modelo de reserva. Un solo lugar para la
 * entrada de la consola (`BusinessTypeInput`) y para aplicar el rubro a un negocio: un rubro
 * dañado en la base falla igual por los dos caminos.
 */
export function validateDefaultsForModel(
  model: BookingModel,
  d: BusinessTypeDefaults,
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const bad = (key: keyof BusinessTypeDefaults, message: string) => issues.push({ path: ["defaults", key], message });
  const tables = d.tables ?? [];
  if (d.staffCapacityMax !== undefined && model !== "staff") {
    bad("staffCapacityMax", "Solo los rubros con profesionales llevan capacidad por profesional");
  }
  if (model === "stay") {
    if (!d.stay) bad("stay", "Indica las horas de entrada y salida");
    if (!d.roomTypes?.length) bad("roomTypes", "Agrega al menos un tipo de habitación");
    if (d.hours) bad("hours", "Un rubro de alojamiento no lleva horario diario");
    if (d.services) bad("services", "Un rubro de alojamiento no lleva servicios: usa tipos de habitación");
    if (tables.length) bad("tables", "Un rubro de alojamiento no lleva mesas");
    if (roomTotal(d.roomTypes) > MAX_TYPE_ROOMS) bad("roomTypes", `Máximo ${MAX_TYPE_ROOMS} habitaciones`);
    return issues;
  }
  if (!d.hours) bad("hours", "Indica el horario");
  if (!d.services) bad("services", "Agrega los servicios");
  if (d.stay) bad("stay", "Solo los rubros de alojamiento llevan horas de entrada y salida");
  if (d.roomTypes) bad("roomTypes", "Solo los rubros de alojamiento llevan habitaciones");
  if (model === "staff" && tables.length) bad("tables", "Un rubro con profesionales no lleva mesas");
  if (model === "table" && !tables.length) bad("tables", "Agrega al menos una mesa");
  if (tableTotal(tables) > 100) bad("tables", "Máximo 100 mesas");
  return issues;
}

/** Cuántas mesas crea el rubro (la suma de los `count`). */
export function tableTotal(tables: BusinessTypeDefaults["tables"]): number {
  return (tables ?? []).reduce((n, t) => n + (t.count ?? 1), 0);
}

const AgentInstructions = z.string().trim().max(8000).nullable();

export const BusinessTypeInput = z
  .object({
    /** identificador estable (plantilla del script, URLs); no se cambia después */
    key: z
      .string()
      .min(1)
      .max(40)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Solo minúsculas, números y guiones"),
    nameEs: z.string().trim().min(1, "Escribe el nombre").max(80),
    nameEn: z.string().trim().min(1, "Escribe el nombre").max(80),
    bookingModel: BookingModel,
    staffLabel: StaffLabel,
    /** páginas opcionales que el rubro oculta del menú del negocio */
    hiddenPages: HiddenPages.default([]),
    /** módulos que reciben los negocios nuevos de este rubro (se copian a tenants.modules al crearlos) */
    modules: PlatformModules.default(["booking"]),
    agentInstructionsEs: AgentInstructions.default(null),
    agentInstructionsEn: AgentInstructions.default(null),
    defaults: BusinessTypeDefaults,
    isActive: z.boolean().default(true),
    sortOrder: z.number().int().min(0).max(10_000).default(0),
  })
  .strict()
  .superRefine((t, ctx) => {
    for (const issue of validateDefaultsForModel(t.bookingModel, t.defaults)) ctx.addIssue({ code: "custom", ...issue });
  });
export type BusinessTypeInput = z.infer<typeof BusinessTypeInput>;

export const BusinessType = z.object({
  id: Id,
  key: z.string(),
  nameEs: z.string(),
  nameEn: z.string(),
  bookingModel: BookingModel,
  staffLabel: StaffLabel,
  hiddenPages: z.array(HideablePage),
  modules: z.array(ModuleKey),
  agentInstructionsEs: z.string().nullable(),
  agentInstructionsEn: z.string().nullable(),
  defaults: BusinessTypeDefaults,
  isActive: z.boolean(),
  sortOrder: z.number().int(),
  /** negocios que lo usan */
  businesses: z.number().int(),
});
export type BusinessType = z.infer<typeof BusinessType>;

// ---------- Negocios ----------

export const PlatformBusiness = z.object({
  id: Id,
  name: z.string(),
  businessType: z.object({ id: Id, key: z.string(), name: z.string(), nameEn: z.string() }),
  country: Country,
  currency: Currency,
  status: BusinessStatus,
  statusChangedAt: z.string().nullable(),
  plan: z.object({ id: Id, name: z.string() }),
  /** null = el de la plataforma */
  agentModel: z.string().nullable(),
  /** módulos activos del negocio (tenants.modules) */
  modules: z.array(ModuleKey),
  slug: z.string().nullable(),
  chatEnabled: z.boolean(),
  owner: z.object({ name: z.string(), email: z.string() }).nullable(),
  createdAt: z.string(),
  usage: z.object({
    /** conversaciones con algún mensaje del cliente en el mes (zona del negocio) */
    conversationsThisMonth: z.number().int(),
    maxConversationsPerMonth: z.number().int().nullable(),
    activeStaff: z.number().int(),
    maxActiveStaff: z.number().int().nullable(),
    /** sitios (sucursales) contra el plan */
    locations: z.number().int(),
    maxLocations: z.number().int(),
  }),
});
export type PlatformBusiness = z.infer<typeof PlatformBusiness>;

/** POST /api/platform/businesses */
export const PlatformBusinessCreate = z
  .object({
    name: z.string().trim().min(1, "Escribe el nombre").max(120),
    businessTypeId: Id,
    owner: z
      .object({ name: z.string().trim().min(1, "Escribe el nombre").max(120), email: z.email("Escribe un correo válido").max(200) })
      .strict(),
    /** por defecto, Chile; fija la moneda y no se cambia después */
    country: Country.default("CL"),
    /** sin zona ni idioma, los del país (COUNTRIES) */
    timezone: TimeZone.optional(),
    locale: Locale.optional(),
    planId: Id.optional(),
    slug: Slug.optional(),
  })
  .strict();
export type PlatformBusinessCreate = z.infer<typeof PlatformBusinessCreate>;

/** PATCH /api/platform/businesses/:id */
export const PlatformBusinessPatch = z
  .object({
    planId: Id.optional(),
    /** null = volver al de la plataforma */
    agentModel: AgentModel.nullable().optional(),
    status: BusinessStatus.optional(),
    /** módulos del negocio: debe incluir 'booking'; reemplaza la lista completa */
    modules: PlatformModules.optional(),
  })
  .strict();
export type PlatformBusinessPatch = z.infer<typeof PlatformBusinessPatch>;

// ---------- Configuración y usuarios ----------

export const PlatformSettings = z.object({
  /** null = el de la variable CLAUDE_MODEL del servidor */
  defaultModel: AgentModel.nullable(),
  /** el que se usa cuando defaultModel es null */
  serverModel: z.string(),
  models: z.array(z.string()),
  /** aviso de privacidad del chat público */
  privacyEs: z.string().nullable(),
  privacyEn: z.string().nullable(),
});
export type PlatformSettings = z.infer<typeof PlatformSettings>;

/** Texto del aviso de privacidad del chat (vacío = sin enlace). */
const PrivacyText = z
  .string()
  .trim()
  .max(20_000)
  .nullable()
  .transform((v) => (v ? v : null));

export const PlatformSettingsPut = z
  .object({ defaultModel: AgentModel.nullable(), privacyEs: PrivacyText.optional(), privacyEn: PrivacyText.optional() })
  .strict();
export type PlatformSettingsPut = z.infer<typeof PlatformSettingsPut>;

export const PlatformUser = z.object({ id: z.string(), name: z.string(), email: z.string(), createdAt: z.string() });
export type PlatformUser = z.infer<typeof PlatformUser>;

export const PlatformUserInvite = z
  .object({ name: z.string().trim().min(1, "Escribe el nombre").max(120), email: z.email("Escribe un correo válido").max(200) })
  .strict();
export type PlatformUserInvite = z.infer<typeof PlatformUserInvite>;

// ---------- Operación y monitoreo (H6, parte 2) ----------

/** Querystring: GET /api/platform/overview?days=30 (7, 30 o 90) */
export const OverviewQuery = z.object({ days: z.enum(["7", "30", "90"]).default("30").transform(Number) }).strict();
export type OverviewQuery = z.infer<typeof OverviewQuery>;

/** Panel general: días en UTC (la plataforma junta negocios de varias zonas horarias). */
export const PlatformOverview = z.object({
  from: z.string(),
  to: z.string(),
  businesses: z.object({ total: z.number().int(), active: z.number().int(), suspended: z.number().int(), closed: z.number().int() }),
  totals: z.object({ conversations: z.number().int(), bookings: z.number().int(), errors: z.number().int() }),
  days: z.array(
    z.object({ date: z.string(), conversations: z.number().int(), bookings: z.number().int(), errors: z.number().int() }),
  ),
});
export type PlatformOverview = z.infer<typeof PlatformOverview>;

/** Querystring: GET /api/platform/usage?month=2026-10 (sin mes, el actual) */
export const UsageQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Mes inválido (AAAA-MM)").optional() }).strict();
export type UsageQuery = z.infer<typeof UsageQuery>;

const TokenTotals = z.object({
  llmCalls: z.number().int(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  /** costo estimado de las llamadas con precio conocido */
  costUsd: z.number(),
});

/** Uso y costo del modelo del mes, por negocio (mes en la zona horaria de cada negocio). */
export const PlatformUsage = z.object({
  month: z.string(),
  totals: TokenTotals.extend({ conversations: z.number().int() }),
  businesses: z.array(
    TokenTotals.extend({
      id: Id,
      name: z.string(),
      status: BusinessStatus,
      plan: z.object({ id: Id, name: z.string() }),
      conversations: z.number().int(),
      maxConversationsPerMonth: z.number().int().nullable(),
      costPerConversationUsd: z.number().nullable(),
      /** llamadas sin precio conocido (modelo fuera de la tabla): su costo no está en el total */
      unpricedCalls: z.number().int(),
    }),
  ),
});
export type PlatformUsage = z.infer<typeof PlatformUsage>;

const Rate = z.object({ calls: z.number().int(), errors: z.number().int(), errorRate: z.number() });

/** Salud de los últimos 7 días y lo que espera al equipo ahora. */
export const PlatformHealth = z.object({
  windowDays: z.number().int(),
  /** minutos sin respuesta a partir de los cuales una conversación se considera desatendida */
  waitThresholdMin: z.number().int(),
  agent: Rate.extend({ p50Ms: z.number().nullable(), p95Ms: z.number().nullable() }),
  tools: Rate.extend({ failing: z.array(z.object({ name: z.string(), calls: z.number().int(), errors: z.number().int() })) }),
  /** conversaciones en paso a humano sin respuesta del equipo */
  waiting: z.array(
    z.object({
      tenantId: Id,
      tenantName: z.string(),
      conversationId: Id,
      waitingMin: z.number().int(),
      reason: z.string().nullable(),
    }),
  ),
  byBusiness: z.array(Rate.extend({ id: Id, name: z.string(), p95Ms: z.number().nullable() })),
});
export type PlatformHealth = z.infer<typeof PlatformHealth>;

// ---------- Soporte: ver conversaciones de un negocio, con registro ----------

/** Sin motivo no se entra: queda en el registro. */
export const SupportReason = z.string().trim().min(5, "Escribe el motivo (al menos 5 caracteres)").max(300);

/** POST /api/platform/support/businesses/:id/conversations */
export const SupportConversationsBody = z
  .object({
    reason: SupportReason,
    handoff: z.boolean().optional(),
    cursor: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict();
export type SupportConversationsBody = z.infer<typeof SupportConversationsBody>;

/** POST /api/platform/support/businesses/:id/conversations/:conversationId */
export const SupportDetailBody = z.object({ reason: SupportReason }).strict();
export type SupportDetailBody = z.infer<typeof SupportDetailBody>;

/** Querystring: GET /api/platform/support/log?limit=50&cursor=… */
export const SupportLogQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(/^\d{1,18}$/).optional(),
    businessId: Id.optional(),
  })
  .strict();
export type SupportLogQuery = z.infer<typeof SupportLogQuery>;

export const SupportLogEntry = z.object({
  id: z.number().int(),
  at: z.string(),
  business: z.object({ id: Id, name: z.string() }),
  user: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
  reason: z.string(),
  /** null = vio el listado de conversaciones */
  conversationId: Id.nullable(),
});
export type SupportLogEntry = z.infer<typeof SupportLogEntry>;

export const SupportLogPage = z.object({ items: z.array(SupportLogEntry), nextCursor: z.string().nullable() });
export type SupportLogPage = z.infer<typeof SupportLogPage>;
