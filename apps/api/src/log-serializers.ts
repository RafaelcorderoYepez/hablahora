/**
 * La URL de una petición se registra SIN la cadena de consulta (y la clave del webhook de WhatsApp por sitio): ahí viajan códigos de OAuth (`code`, `state`),
 * el token de verificación del webhook (`hub.verify_token`) y otros secretos de un solo uso. Vale para todas las rutas.
 */
export function stripQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const i = url.search(/[?#]/);
  const path = i === -1 ? url : url.slice(0, i);
  // la clave del webhook de WhatsApp por sitio va en el camino: tampoco se registra
  return path.replace(/^(\/api\/webhooks\/whatsapp\/)[^/]+/, "$1:key");
}

/** Igual que el serializador de `req` de Fastify (método, url, host, ip, puerto), pero con la url sin consulta. */
export function requestSerializer(req: {
  method?: string;
  url?: string;
  host?: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
  raw?: { socket?: { remotePort?: number } };
}) {
  return {
    method: req.method,
    url: stripQuery(req.url),
    host: req.host ?? req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort ?? req.raw?.socket?.remotePort,
  };
}
