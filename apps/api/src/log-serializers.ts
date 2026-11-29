/**
 * La URL de una petición se registra SIN la cadena de consulta: ahí viajan códigos de OAuth (`code`, `state`),
 * el token de verificación del webhook (`hub.verify_token`) y otros secretos de un solo uso. Vale para todas las rutas.
 */
export function stripQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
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
