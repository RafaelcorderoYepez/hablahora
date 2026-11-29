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
  /** 'expired' también cuando el token ya venció por fecha */
  status: z.enum(["ok", "expired", "error", "disabled"]).nullable(),
  username: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** vence en menos de 7 días y sigue vivo */
  expiringSoon: z.boolean(),
  lastError: z.string().nullable(),
});
export type InstagramSiteStatus = z.infer<typeof InstagramSiteStatus>;

export const InstagramStatus = z.discriminatedUnion("configured", [
  z.object({ configured: z.literal(false) }),
  z.object({ configured: z.literal(true), sites: z.array(InstagramSiteStatus) }),
]);
export type InstagramStatus = z.infer<typeof InstagramStatus>;

/** Cuerpo de conectar, desconectar y renovar: el sitio (debe ser del negocio). */
export const InstagramSiteBody = z.strictObject({ locationId: z.uuid() });
export type InstagramSiteBody = z.infer<typeof InstagramSiteBody>;

export const InstagramConnectResult = z.object({ url: z.url() });
export type InstagramConnectResult = z.infer<typeof InstagramConnectResult>;

/** Motivos con los que el callback vuelve a la consola (`?instagram=error&reason=...`): lista cerrada. */
export const INSTAGRAM_CALLBACK_REASONS = [
  "denied",
  "invalid_state",
  "expired_state",
  "no_session",
  "forbidden",
  "not_professional",
  "account_in_use",
  "location_not_found",
  "exchange_failed",
  "subscribe_failed",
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
