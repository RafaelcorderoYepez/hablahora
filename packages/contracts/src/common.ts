import { z } from "zod";

/** Hora local del negocio, 24 h: "09:00". */
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Hora inválida (HH:mm, 24 h)");

/** Fecha local del negocio: "2026-11-26". */
export const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida (YYYY-MM-DD)")
  .refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
  }, "Fecha inválida");

export const Id = z.uuid();

/** 0 = domingo … 6 = sábado. */
export const Weekday = z.number().int().min(0).max(6);

/** Tramo semanal en hora local. Si end < start, cruza la medianoche (pertenece al día en que abre). */
export const ScheduleSlot = z
  .object({ weekday: Weekday, start: LocalTime, end: LocalTime })
  .refine((s) => s.start !== s.end, { message: "El tramo no puede empezar y terminar a la misma hora", path: ["end"] });
export type ScheduleSlot = z.infer<typeof ScheduleSlot>;

export const WeeklySchedule = z.array(ScheduleSlot).max(50);
export type WeeklySchedule = z.infer<typeof WeeklySchedule>;

export const TimeZone = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz.includes("/") || tz === "UTC";
  } catch {
    return false;
  }
}, "Zona horaria inválida (p. ej. America/New_York)");

export const Locale = z.enum(["es", "en"]);

/** País del negocio (decide moneda, teléfonos y valores por defecto; ver COUNTRIES). */
export const Country = z.enum(["CL", "US"]);
export const Currency = z.enum(["CLP", "USD"]);

/** Caminos del dominio del chat que no pueden ser el enlace de un negocio. */
export const RESERVED_SLUGS = ["api", "assets", "privacidad", "privacy", "embed", "health", "favicon"] as const;

export const Slug = z
  .string()
  .min(3)
  .max(60)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Solo minúsculas, números y guiones (p. ej. salon-aurora)")
  .refine((s) => !(RESERVED_SLUGS as readonly string[]).includes(s), "Ese enlace está reservado. Elige otro.");

/** Contacto del cliente final. */
export const CustomerContact = z.object({
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
});
export type CustomerContact = z.infer<typeof CustomerContact>;

/**
 * Motivo de un error de negocio (409/422), para que las consolas lo expliquen
 * en su idioma. `message` es un texto de respaldo en español.
 */
export const ErrorReason = z.enum([
  "slug_taken",
  "service_needs_staff",
  "staff_not_found",
  "service_not_found",
  "chat_not_ready",
  "not_found",
  "invalid_cursor",
  "no_location",
  "location_not_found",
  "site_not_found",
  "wrong_booking_model",
  "capacity_invalid",
  // reservas desde la consola
  "slot_unavailable",
  "slot_taken",
  "external_busy",
  "in_past",
  "booking_not_allowed",
  "invalid_customer",
  // alojamiento
  "min_nights",
  "max_nights",
  "invalid_dates",
  "outside_booking_window",
  "party_too_large",
  "closed",
  "buffer_too_long",
  // bandeja de paso a humano
  "not_in_handoff",
  "channel_not_supported",
  "reply_window_expired",
  "channel_send_failed",
  "message_sent_not_saved",
  "reply_in_progress",
  // plataforma
  "plan_limit_staff",
  "plan_limit_locations",
  "plan_name_taken",
  "plan_in_use",
  "plan_not_found",
  "type_key_taken",
  "type_in_use",
  "type_not_found",
  "type_invalid",
  "type_inactive",
  "business_suspended",
  "business_closed",
  "last_platform_admin",
  "user_exists",
  // logo del chat
  "logo_too_large",
  "logo_invalid",
  // base de conocimiento
  "knowledge_too_large",
  "knowledge_unsupported_type",
  "knowledge_url_blocked",
  "knowledge_fetch_failed",
  "knowledge_empty",
  "knowledge_not_found",
  "knowledge_processing",
  "plan_limit_knowledge",
  // pedidos
  "orders_disabled",
  "orders_not_accepting",
  "order_type_not_allowed",
  "invalid_order",
  "menu_item_unavailable",
  "menu_limit_reached",
  "option_invalid",
  "order_minimum_not_met",
  "order_total_too_high",
  "order_not_found",
  "order_invalid_transition",
  "order_draft_expired",
  "too_many_orders",
  "table_required",
  "table_not_found",
  "address_required",
  "contact_required",
  "cancel_reason_required",
  "requested_time_invalid",
  // inventario de vehículos
  "vehicles_disabled",
  "vehicle_not_found",
  "vehicle_duplicate_stock",
  "vehicle_invalid",
  "vehicle_invalid_transition",
  "vehicle_status_forbidden",
  "vehicle_not_deletable",
  "vehicle_limit_reached",
  "csv_too_large",
  "csv_too_many_rows",
  "csv_invalid",
  // Google Calendar
  "google_not_configured",
  "google_not_connected",
  "google_auth_revoked",
  "google_calendar_not_found",
  "google_calendar_read_only",
  "google_unavailable",
  "google_sync_rate_limited",
  // Instagram (conexión por sitio)
  "instagram_not_configured",
  "instagram_not_connected",
  "instagram_needs_reconnect",
  "instagram_refresh_too_early",
  "instagram_refresh_failed",
  "instagram_unavailable",
  "instagram_selection_expired",
  "instagram_account_not_found",
  "instagram_account_in_use",
  "instagram_subscribe_failed",
  // Messenger (conexión por sitio)
  "messenger_not_configured",
  "messenger_not_connected",
  "messenger_selection_expired",
  "messenger_page_not_found",
  "messenger_account_in_use",
  "messenger_subscribe_failed",
  // WhatsApp por sitio (cuenta propia)
  "whatsapp_not_configured",
  "whatsapp_not_connected",
  "whatsapp_invalid_token",
  "whatsapp_number_not_found",
  "whatsapp_waba_mismatch",
  "whatsapp_unavailable",
  "whatsapp_account_in_use",
  "whatsapp_encryption_unavailable",
  "whatsapp_check_rate_limited",
  "whatsapp_connect_rate_limited",
]);
export type ErrorReason = z.infer<typeof ErrorReason>;

/** Error de la API: siempre esta forma. */
export const ApiError = z.object({
  error: z.string(),
  reason: ErrorReason.optional(),
  message: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type ApiError = z.infer<typeof ApiError>;

/** 'staff': citas con una persona; 'table': mesas; 'stay': habitaciones por noche (alojamiento). */
export const BOOKING_MODELS = ["staff", "table", "stay"] as const;
export const BookingModel = z.enum(BOOKING_MODELS);
export type BookingModel = z.infer<typeof BookingModel>;

/**
 * Páginas opcionales de la consola que un rubro puede ocultar del menú lateral (lista cerrada; lo
 * esencial no se oculta). Ocultar es solo de la consola: no desactiva la función ni cambia la API.
 * La migración 0020 repite esta lista en su CHECK.
 */
export const HIDEABLE_PAGES = ["metrics", "policies", "knowledge"] as const;
export const HideablePage = z.enum(HIDEABLE_PAGES);
export type HideablePage = z.infer<typeof HideablePage>;
/** Sin repetidos (y en cualquier orden). */
export const HiddenPages = z
  .array(HideablePage)
  .refine((a) => new Set(a).size === a.length, "Páginas repetidas");

/** Módulos de un negocio (tenants.modules y business_types.modules). */
export const MODULE_KEYS = ["booking", "orders", "vehicles"] as const;
export const ModuleKey = z.enum(MODULE_KEYS);
export type ModuleKey = z.infer<typeof ModuleKey>;
/** Lista de módulos de un rubro o negocio: no vacía y sin repetidos. */
export const Modules = z
  .array(ModuleKey)
  .min(1, "Elige al menos un módulo")
  .refine((a) => new Set(a).size === a.length, "Módulos repetidos");
/** Lo que se guarda desde la plataforma: las reservas son el núcleo, siempre presentes. */
export const PlatformModules = Modules.refine((a) => a.includes("booking"), "El módulo de reservas es obligatorio");
