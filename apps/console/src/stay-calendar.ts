// Cálculos del calendario de habitaciones (sin React): qué días se muestran, dónde va cada
// estadía y cómo se reparten en carriles si dos se pisan. Las fechas son "YYYY-MM-DD" locales.

import { addDays, minutesNowIn, todayIn } from "./agenda.js";

/** Cuántos días muestra el calendario. */
export const WINDOW_DAYS = 14;
/** Cuántos días salta "anterior" y "siguiente". */
export const STEP_DAYS = 7;

/** Días entre dos fechas locales (b - a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Las fechas de la ventana: `count` días desde `from`. */
export function windowDays(from: string, count = WINDOW_DAYS): string[] {
  return Array.from({ length: count }, (_, i) => addDays(from, i));
}

/** Última fecha de la ventana (la que se pide a la API como `to`). */
export function windowEnd(from: string, count = WINDOW_DAYS): string {
  return addDays(from, count - 1);
}

/** Sábado o domingo. */
export function isWeekend(date: string): boolean {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
}

/** Posición de hoy en la ventana (0…n-1), o -1 si hoy no se ve. */
export function todayColumn(days: string[], today: string): number {
  return days.indexOf(today);
}

export interface BarPlacement {
  /** columna donde empieza dentro de la ventana (0 = el primer día) */
  start: number;
  /** cuántos días (noches) ocupa dentro de la ventana */
  span: number;
  /** la estadía empezó antes del primer día de la ventana */
  clippedStart: boolean;
  /** la estadía sigue después del último día de la ventana */
  clippedEnd: boolean;
}

/**
 * Dónde va una estadía: ocupa los días `entrada ≤ d < salida` (el día de la salida queda libre para
 * la próxima entrada), recortada a la ventana. Sin días dentro de la ventana, null.
 */
export function placeBar(stay: { checkIn: string; checkOut: string }, days: string[]): BarPlacement | null {
  if (!days.length) return null;
  const first = days[0];
  const after = addDays(days[days.length - 1], 1);
  const from = stay.checkIn > first ? stay.checkIn : first;
  const to = stay.checkOut < after ? stay.checkOut : after;
  const span = daysBetween(from, to);
  if (span <= 0) return null;
  return { start: daysBetween(first, from), span, clippedStart: stay.checkIn < first, clippedEnd: stay.checkOut > after };
}

/**
 * Reparte las barras de una habitación en carriles (filas) para que ninguna tape a otra. En una
 * habitación bien llevada alcanza un solo carril: el motor no deja dos estadías en la misma noche.
 */
export function assignLanes<T extends { start: number; span: number }>(items: T[]): { items: (T & { lane: number })[]; lanes: number } {
  const ends: number[] = [];
  const placed = [...items]
    .sort((a, b) => a.start - b.start || b.span - a.span)
    .map((item) => {
      let lane = ends.findIndex((end) => end <= item.start);
      if (lane === -1) lane = ends.length;
      ends[lane] = item.start + item.span;
      return { ...item, lane };
    });
  return { items: placed, lanes: Math.max(1, ends.length) };
}

/** Días de la ventana que cubre alguna de las estadías (no se pueden elegir como entrada). */
export function coveredDays(stays: { checkIn: string; checkOut: string }[], days: string[]): Set<string> {
  const covered = new Set<string>();
  for (const s of stays) for (const d of days) if (s.checkIn <= d && d < s.checkOut) covered.add(d);
  return covered;
}

/** ¿Ya pasó la hora de la salida? (el servidor solo da por atendida una estadía cuando termina) */
export function hasEnded(b: { endDate: string | null; endTime: string }, timezone: string, now = new Date()): boolean {
  if (!b.endDate) return false;
  const today = todayIn(timezone, now);
  if (b.endDate !== today) return b.endDate < today;
  const [h, m] = b.endTime.split(":").map(Number);
  return h * 60 + m <= minutesNowIn(timezone, now);
}
