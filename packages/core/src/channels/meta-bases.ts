/**
 * Bases oficiales de Meta: la lista única que usa la configuración para decidir qué se acepta en un entorno
 * desplegado (otra base mandaría tokens y mensajes de clientes a otro servidor).
 */
/** Graph API de Facebook (Instagram con Unified Login, Messenger y WhatsApp). */
export const META_GRAPH_FACEBOOK_BASE = "https://graph.facebook.com";
/** Diálogo de Facebook Login (conexión de Messenger y de Instagram con Unified Login). */
export const META_FACEBOOK_WWW_BASE = "https://www.facebook.com";

/** WhatsApp Cloud API por sitio: la única base válida en un entorno desplegado (la Graph API de Facebook). */
export const META_OFFICIAL_WHATSAPP_BASES = [META_GRAPH_FACEBOOK_BASE] as const;
