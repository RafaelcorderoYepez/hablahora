import { z } from "zod";
import { Id } from "./common.js";

// ---------- Integraciones: Google Calendar ----------
// La conexión es del negocio (una cuenta de Google); cada recurso (profesional, mesa o habitación) se vincula
// a un calendario de esa cuenta. Nada de esto incluye tokens ni el título de los eventos del negocio.

/** Vincular un recurso con un calendario de la cuenta conectada. Las dos opciones valen true si no se indican. */
export const GoogleLinkPut = z.strictObject({
  calendarId: z.string().min(1).max(500),
  mirror: z.boolean().optional(),
  import: z.boolean().optional(),
});
export type GoogleLinkPut = z.infer<typeof GoogleLinkPut>;

/** Cambiar solo las opciones de un vínculo. */
export const GoogleLinkPatch = z
  .strictObject({ mirror: z.boolean().optional(), import: z.boolean().optional() })
  .refine((v) => v.mirror !== undefined || v.import !== undefined, "Indica al menos una opción");
export type GoogleLinkPatch = z.infer<typeof GoogleLinkPatch>;

export const GoogleLinkInfo = z.object({
  resourceId: Id,
  resourceName: z.string(),
  calendarId: z.string(),
  calendarName: z.string().nullable(),
  mirror: z.boolean(),
  import: z.boolean(),
  status: z.enum(["ok", "error"]),
  lastSyncedAt: z.iso.datetime().nullable(),
  lastError: z.string().nullable(),
});
export type GoogleLinkInfo = z.infer<typeof GoogleLinkInfo>;

/** Sin la función configurada en el servidor solo existe `configured: false`. */
export const GoogleStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({
    configured: z.literal(true),
    connected: z.boolean(),
    accountEmail: z.string().nullable(),
    /** estado de la conexión; null si no hay cuenta conectada */
    status: z.enum(["ok", "revoked", "error"]).nullable(),
    lastError: z.string().nullable(),
    links: z.array(GoogleLinkInfo),
  }),
]);
export type GoogleStatus = z.infer<typeof GoogleStatus>;

export const GoogleCalendarItem = z.object({
  id: z.string(),
  name: z.string(),
  primary: z.boolean(),
  /** owner | writer | reader | freeBusyReader */
  accessRole: z.string(),
});
export type GoogleCalendarItem = z.infer<typeof GoogleCalendarItem>;
export const GoogleCalendars = z.object({ calendars: z.array(GoogleCalendarItem) });
export type GoogleCalendars = z.infer<typeof GoogleCalendars>;

export const GoogleConnectResult = z.object({ url: z.url() });
export type GoogleConnectResult = z.infer<typeof GoogleConnectResult>;

export const GoogleSyncResult = z.object({
  links: z.number().int(),
  synced: z.number().int(),
  failed: z.number().int(),
});
export type GoogleSyncResult = z.infer<typeof GoogleSyncResult>;

/** Motivos con los que el callback vuelve a la consola (`?google=error&reason=...`): lista cerrada. */
export const GOOGLE_CALLBACK_REASONS = [
  "denied",
  "invalid_state",
  "expired_state",
  "no_session",
  "forbidden",
  "no_refresh_token",
  "missing_scopes",
  "exchange_failed",
  "not_configured",
  "provider_error",
] as const;
export type GoogleCallbackReason = (typeof GOOGLE_CALLBACK_REASONS)[number];

// ---------- Integraciones: Instagram (mensajes directos) ----------
// La conexión es de cada sitio (una cuenta profesional de Instagram por sitio). El token nunca sale del servidor.

export const InstagramSiteStatus = z.object({
  locationId: z.uuid(),
  locationName: z.string(),
  connected: z.boolean(),
  /** 'expired' lo marca el envío cuando Meta rechaza el token (con Unified Login el token no vence por defecto) */
  status: z.enum(["ok", "expired", "error", "disabled"]).nullable(),
  username: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type InstagramSiteStatus = z.infer<typeof InstagramSiteStatus>;

export const InstagramStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({ configured: z.literal(true), sites: z.array(InstagramSiteStatus) }),
]);
export type InstagramStatus = z.infer<typeof InstagramStatus>;

/** Cuerpo de conectar y desconectar: el sitio (debe ser del negocio). */
export const InstagramSiteBody = z.strictObject({ locationId: z.uuid() });
export type InstagramSiteBody = z.infer<typeof InstagramSiteBody>;

export const InstagramConnectResult = z.object({ url: z.url() });
export type InstagramConnectResult = z.infer<typeof InstagramConnectResult>;

/** Forma del identificador de una selección pendiente de cuenta de Instagram (aleatorio, base64url). */
export const INSTAGRAM_SELECTION_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** Las cuentas entre las que elegir (solo ids y @usuario, nunca tokens) y el sitio al que se conectará la elegida. */
export const InstagramSelection = z.object({
  locationId: z.uuid(),
  locationName: z.string(),
  accounts: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type InstagramSelection = z.infer<typeof InstagramSelection>;

export const InstagramSelectBody = z.strictObject({
  selectionId: z.string().regex(INSTAGRAM_SELECTION_ID),
  accountId: z.string().min(1).max(64),
});
export type InstagramSelectBody = z.infer<typeof InstagramSelectBody>;

/** Motivos con los que el callback vuelve a la consola (`?instagram=error&reason=...`): lista cerrada. */
export const INSTAGRAM_CALLBACK_REASONS = [
  "denied",
  "invalid_state",
  "expired_state",
  "no_session",
  "forbidden",
  "no_accounts",
  "account_in_use",
  "location_not_found",
  "exchange_failed",
  "subscribe_failed",
  "selection_expired",
  "not_configured",
  "provider_error",
] as const;
export type InstagramCallbackReason = (typeof INSTAGRAM_CALLBACK_REASONS)[number];

// ---------- Integraciones: Messenger (páginas de Facebook) ----------
// La conexión es de cada sitio (una página de Facebook por sitio). Ni el token de la página ni el del usuario salen del servidor.

export const MessengerSiteStatus = z.object({
  locationId: z.uuid(),
  locationName: z.string(),
  connected: z.boolean(),
  /** 'expired' lo marca el envío cuando Meta rechaza el token (el token de página no tiene vencimiento conocido) */
  status: z.enum(["ok", "expired", "error", "disabled"]).nullable(),
  pageName: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type MessengerSiteStatus = z.infer<typeof MessengerSiteStatus>;

export const MessengerStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({ configured: z.literal(true), sites: z.array(MessengerSiteStatus) }),
]);
export type MessengerStatus = z.infer<typeof MessengerStatus>;

/** Cuerpo de conectar y desconectar: el sitio (debe ser del negocio). */
export const MessengerSiteBody = z.strictObject({ locationId: z.uuid() });
export type MessengerSiteBody = z.infer<typeof MessengerSiteBody>;

export const MessengerConnectResult = z.object({ url: z.url() });
export type MessengerConnectResult = z.infer<typeof MessengerConnectResult>;

/** Forma del identificador de una selección pendiente (aleatorio, base64url). */
export const MESSENGER_SELECTION_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** Las páginas entre las que elegir (solo ids y nombres, nunca tokens) y el sitio al que se conectará la elegida. */
export const MessengerSelection = z.object({
  locationId: z.uuid(),
  locationName: z.string(),
  pages: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type MessengerSelection = z.infer<typeof MessengerSelection>;

export const MessengerSelectBody = z.strictObject({
  selectionId: z.string().regex(MESSENGER_SELECTION_ID),
  pageId: z.string().min(1).max(64),
});
export type MessengerSelectBody = z.infer<typeof MessengerSelectBody>;

/** Motivos con los que el callback vuelve a la consola (`?messenger=error&reason=...`): lista cerrada. */
export const MESSENGER_CALLBACK_REASONS = [
  "denied",
  "invalid_state",
  "expired_state",
  "no_session",
  "forbidden",
  "no_pages",
  "account_in_use",
  "location_not_found",
  "exchange_failed",
  "subscribe_failed",
  "selection_expired",
  "not_configured",
  "provider_error",
] as const;
export type MessengerCallbackReason = (typeof MESSENGER_CALLBACK_REASONS)[number];

// ---------- Integraciones: WhatsApp por sitio (cuenta propia del negocio) ----------
// Cada sitio conecta SU número con SU app de Meta. El token de acceso y el App Secret nunca salen del servidor; la URL del
// webhook y el token de verificación solo los devuelve `GET /connection/:locationId/setup`, a administradores y sin caché.

export const WHATSAPP_REMINDER_EVENTS = ["booking_reminder", "booking_confirmed", "booking_cancelled"] as const;
export const WhatsAppReminderEvent = z.enum(WHATSAPP_REMINDER_EVENTS);
export type WhatsAppReminderEvent = z.infer<typeof WhatsAppReminderEvent>;

export const WHATSAPP_TEMPLATE_STATUSES = ["unchecked", "approved", "pending", "rejected", "paused", "not_found", "error"] as const;
export const WhatsAppTemplateStatus = z.enum(WHATSAPP_TEMPLATE_STATUSES);
export type WhatsAppTemplateStatus = z.infer<typeof WhatsAppTemplateStatus>;

/** unconfirmed: el envío pudo haberlo aceptado Meta (tiempo agotado, respuesta sin id, fallo al anotar o proceso caído): NO se reintenta. */
export const WHATSAPP_REMINDER_STATES = ["pending", "sending", "sent", "delivered", "read", "failed", "skipped", "cancelled", "unconfirmed"] as const;
export const WhatsAppReminderState = z.enum(WHATSAPP_REMINDER_STATES);
export type WhatsAppReminderState = z.infer<typeof WhatsAppReminderState>;

/** Formas que valida la API (y el motor): ids de Meta solo con dígitos, nombres y códigos de idioma de plantilla. */
export const WHATSAPP_ID_RE = /^\d{5,30}$/;
export const WHATSAPP_TOKEN_RE = /^[\x21-\x7e]{16,1000}$/;
export const WHATSAPP_SECRET_RE = /^[\x21-\x7e]{16,200}$/;
export const WHATSAPP_TEMPLATE_NAME_RE = /^[a-z0-9_]{1,255}$/;
export const WHATSAPP_LANGUAGE_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
/** Idiomas que ofrece la consola (el campo acepta cualquier código con la forma de arriba). */
export const WHATSAPP_LANGUAGES = ["es", "es_CL", "es_AR", "es_MX", "en", "en_US"] as const;
/** Horario permitido de envío (hora local del sitio), para los textos de la consola. */
export const WHATSAPP_SEND_HOURS = { from: "08:00", to: "21:00" } as const;
/** Orden fijo de los parámetros de las plantillas: {{1}} cliente, {{2}} servicio, {{3}} fecha, {{4}} hora, {{5}} sitio. */
export const WHATSAPP_TEMPLATE_PARAMS = ["customer", "service", "date", "time", "site"] as const;

export const WhatsAppTemplateSetting = z.object({
  event: WhatsAppReminderEvent,
  /** false = aún no se ha guardado nada para este evento */
  configured: z.boolean(),
  templateName: z.string(),
  language: z.string(),
  enabled: z.boolean(),
  hoursBefore: z.number().int(),
  status: WhatsAppTemplateStatus,
  statusCheckedAt: z.string().nullable(),
});
export type WhatsAppTemplateSetting = z.infer<typeof WhatsAppTemplateSetting>;

export const WhatsAppSiteStatus = z.object({
  locationId: z.uuid(),
  locationName: z.string(),
  /** null = el sitio no tiene WhatsApp conectado */
  connection: z
    .object({
      /** 'own' = conexión propia; 'platform' = el número de la plataforma (solo lectura aquí) */
      mode: z.enum(["own", "platform"]),
      status: z.enum(["ok", "expired", "error", "disabled"]),
      displayNumber: z.string().nullable(),
      verifiedName: z.string().nullable(),
      /** texto fijo del servidor (la consola lo traduce) */
      lastError: z.string().nullable(),
    })
    .nullable(),
  templates: z.array(WhatsAppTemplateSetting),
});
export type WhatsAppSiteStatus = z.infer<typeof WhatsAppSiteStatus>;

export const WhatsAppStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({ configured: z.literal(true), sites: z.array(WhatsAppSiteStatus) }),
]);
export type WhatsAppStatus = z.infer<typeof WhatsAppStatus>;

export const WhatsAppSiteParams = z.object({ locationId: z.uuid() });

/** Conectar el número de un sitio. Todo se valida contra Meta antes de guardar. */
export const WhatsAppConnectBody = z.strictObject({
  phoneNumberId: z.string().trim().regex(WHATSAPP_ID_RE, "Solo dígitos (5 a 30)"),
  wabaId: z.string().trim().regex(WHATSAPP_ID_RE, "Solo dígitos (5 a 30)"),
  accessToken: z.string().trim().regex(WHATSAPP_TOKEN_RE, "Token no válido"),
  appSecret: z.string().trim().regex(WHATSAPP_SECRET_RE, "App Secret no válido"),
});
export type WhatsAppConnectBody = z.infer<typeof WhatsAppConnectBody>;

/** La respuesta de conectar: sin ningún secreto (la URL del webhook y su token salen solo por `/setup`). */
export const WhatsAppConnectResult = z.object({
  locationId: z.uuid(),
  displayNumber: z.string().nullable(),
  verifiedName: z.string().nullable(),
});
export type WhatsAppConnectResult = z.infer<typeof WhatsAppConnectResult>;

/** Lo que se pega en la app de Meta del negocio (es un secreto: solo administradores, sin caché). */
export const WhatsAppSetupInfo = z.object({
  locationId: z.uuid(),
  displayNumber: z.string().nullable(),
  verifiedName: z.string().nullable(),
  webhookUrl: z.string(),
  verifyToken: z.string(),
});
export type WhatsAppSetupInfo = z.infer<typeof WhatsAppSetupInfo>;

/** Guarda los ajustes de UN evento; lo que no se envía se conserva. */
export const WhatsAppTemplateBody = z.strictObject({
  event: WhatsAppReminderEvent,
  templateName: z.string().trim().regex(WHATSAPP_TEMPLATE_NAME_RE, "Minúsculas, números y guion bajo").optional(),
  language: z.string().trim().regex(WHATSAPP_LANGUAGE_RE, "Código de idioma no válido").optional(),
  enabled: z.boolean().optional(),
  hoursBefore: z.number().int().min(1).max(168).optional(),
});
export type WhatsAppTemplateBody = z.infer<typeof WhatsAppTemplateBody>;

export const WhatsAppRemindersQuery = z.object({
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Un aviso reciente: sin teléfono ni nombre del cliente. */
export const WhatsAppReminderItem = z.object({
  id: z.uuid(),
  locationId: z.uuid(),
  event: WhatsAppReminderEvent,
  state: WhatsAppReminderState,
  /** inicio de la reserva en la hora local del sitio ("2026-10-15T10:30") */
  bookingStart: z.string().nullable(),
  createdAt: z.string(),
  /** motivo fijo (clave corta, no texto de Meta): por qué no se envió o por qué falló */
  reason: z.string().nullable(),
});
export type WhatsAppReminderItem = z.infer<typeof WhatsAppReminderItem>;

// ---------- Recordatorios de citas por correo ----------

export const EMAIL_REMINDER_STATES = ["pending", "sending", "sent", "failed", "skipped", "cancelled"] as const;
export const EmailReminderState = z.enum(EMAIL_REMINDER_STATES);
export type EmailReminderState = z.infer<typeof EmailReminderState>;

/** Horas de anticipación permitidas (1 a 168 = 7 días); por defecto 24. */
export const EMAIL_REMINDER_HOURS = { min: 1, max: 168, default: 24 } as const;

export const EmailReminderSetting = z.object({
  /** false = aún no se ha guardado nada para este sitio (viene apagado) */
  configured: z.boolean(),
  enabled: z.boolean(),
  hoursBefore: z.number().int(),
});
export type EmailReminderSetting = z.infer<typeof EmailReminderSetting>;

/** Guarda el ajuste del sitio; lo que no se envía se conserva. */
export const EmailReminderBody = z.strictObject({
  enabled: z.boolean().optional(),
  hoursBefore: z.number().int().min(EMAIL_REMINDER_HOURS.min).max(EMAIL_REMINDER_HOURS.max).optional(),
});
export type EmailReminderBody = z.infer<typeof EmailReminderBody>;

export const EmailReminderSiteParams = z.object({ locationId: z.uuid() });

export const EmailRemindersQuery = z.object({
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Un aviso reciente: sin correo ni nombre del cliente. */
export const EmailReminderItem = z.object({
  id: z.uuid(),
  locationId: z.uuid(),
  state: EmailReminderState,
  /** inicio de la reserva en la hora local del sitio ("2026-10-15T10:30") */
  bookingStart: z.string().nullable(),
  createdAt: z.string(),
  /** motivo fijo (clave corta): por qué no se envió o por qué falló */
  reason: z.string().nullable(),
});
export type EmailReminderItem = z.infer<typeof EmailReminderItem>;
