/**
 * Bases oficiales de Meta: la lista única que usa la configuración para decidir qué se acepta en un entorno
 * desplegado (otra base mandaría tokens y mensajes de clientes a otro servidor).
 */
export const META_GRAPH_INSTAGRAM_BASE = "https://graph.instagram.com";
/** Graph API de Facebook (Messenger y el flujo antiguo de Instagram). */
export const META_GRAPH_FACEBOOK_BASE = "https://graph.facebook.com";
/** Diálogo de Facebook Login (fase de conexión de Messenger). */
export const META_FACEBOOK_WWW_BASE = "https://www.facebook.com";

/** Bases de la Graph API (para enviar mensajes): las únicas válidas en un entorno desplegado. */
export const META_OFFICIAL_GRAPH_BASES = [META_GRAPH_INSTAGRAM_BASE, META_GRAPH_FACEBOOK_BASE] as const;

/** WhatsApp Cloud API por sitio: la única base válida en un entorno desplegado (la Graph API de Facebook). */
export const META_OFFICIAL_WHATSAPP_BASES = [META_GRAPH_FACEBOOK_BASE] as const;
