import type { Locale } from "./i18n.js";

// Horas y fechas de los pedidos, siempre en la hora local del negocio.

/** Diferencia entre la hora de la zona y UTC en un instante, en ms. */
function offsetMs(timezone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** El instante en que empieza `date` (YYYY-MM-DD) en la zona del negocio. */
export function startOfDayIn(date: string, timezone: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const utc = Date.UTC(y!, m! - 1, d!);
  const first = utc - offsetMs(timezone, new Date(utc));
  return new Date(utc - offsetMs(timezone, new Date(first)));
}

const loc = (locale: Locale) => (locale === "en" ? "en-US" : "es");

/** "14:35" en la zona del negocio. */
export function formatClock(iso: string, locale: Locale, timezone: string): string {
  return new Intl.DateTimeFormat(loc(locale), { hour: "2-digit", minute: "2-digit", timeZone: timezone }).format(new Date(iso));
}

/** "mié 14 oct, 14:35" en la zona del negocio. */
export function formatStamp(iso: string, locale: Locale, timezone: string): string {
  return new Intl.DateTimeFormat(loc(locale), {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: timezone,
  }).format(new Date(iso));
}

/** Minutos enteros entre un instante y ahora (nunca negativos). */
export function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
}
