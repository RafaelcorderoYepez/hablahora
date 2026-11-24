/**
 * Sitio (sucursal) elegido en la consola del negocio. La configuración
 * (servicios, horario, políticas, chat, métricas) es la de este sitio; la
 * agenda, las reservas y las conversaciones son de toda la empresa.
 *
 * `api()` lo manda en cada petición como encabezado x-location-id. Se guarda
 * por negocio en el navegador: al cambiar de negocio no viaja un sitio ajeno.
 */

let chosen: string | null = null;
let loadedFor: string | null = null;

const key = (tenantId: string) => `hablahora.site.${tenantId}`;

/** El sitio que va en las peticiones (null = el principal). */
export function currentSite(): string | null {
  return chosen;
}

/**
 * Fija el sitio de las peticiones a partir de lo guardado para este negocio.
 * Solo lee al cambiar de negocio: se llama al dibujar la consola, antes que
 * las páginas pidan sus datos.
 */
export function loadSite(tenantId: string | null): string | null {
  if (tenantId === loadedFor) return chosen;
  loadedFor = tenantId;
  chosen = null;
  if (!tenantId) return null;
  try {
    chosen = localStorage.getItem(key(tenantId));
  } catch {
    // sin almacenamiento (ventana privada, bloqueado): queda el principal
  }
  return chosen;
}

/** Elige un sitio (null = el principal) y lo recuerda en este navegador. */
export function chooseSite(tenantId: string, id: string | null): void {
  chosen = id;
  try {
    if (id) localStorage.setItem(key(tenantId), id);
    else localStorage.removeItem(key(tenantId));
  } catch {
    // se usa igual durante la sesión
  }
  listeners.forEach((l) => l());
}

/** Olvida el sitio cargado (para los tests: cada uno arranca como una consola recién abierta). */
export function forgetSite(): void {
  chosen = null;
  loadedFor = null;
}

const listeners = new Set<() => void>();

/** Para useSyncExternalStore: avisa cuando cambia el sitio elegido. */
export function subscribeSite(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Encabezado del sitio para la API (`override` gana: p. ej. los servicios de otro sitio). */
export function siteHeader(override?: string | null): Record<string, string> {
  const id = override ?? chosen;
  return id ? { "x-location-id": id } : {};
}

/** Color de cada sitio en la agenda (por su posición; tonos que se leen en modo claro y oscuro). */
export const SITE_COLORS = ["#2F7DE1", "#D9822B", "#8E5BD6", "#1E9C8A", "#D6457A", "#6B8E23"];

export function siteColor(index: number): string {
  return SITE_COLORS[((index % SITE_COLORS.length) + SITE_COLORS.length) % SITE_COLORS.length];
}
