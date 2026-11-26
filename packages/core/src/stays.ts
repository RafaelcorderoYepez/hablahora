import { DateTime } from "luxon";
import { normalize, overlaps, type Interval } from "./intervals.js";
import type { AvailabilityException, BusyBlock, Resource } from "./types.js";

/**
 * Motor puro de alojamiento (sin base de datos): qué habitaciones están libres para una
 * entrada y una salida. Una estadía es un intervalo semiabierto [entrada + hora de check-in,
 * salida + hora de check-out); la ocupación de una reserva ya incluye su limpieza, así que una
 * salida a las 11:00 y una entrada a las 15:00 el mismo día no chocan mientras la limpieza quepa.
 */

export const MIN_STAY_NIGHTS = 1;
export const MAX_STAY_NIGHTS = 60;
export const MAX_STAY_GUESTS = 20;
/** Cuántos días hacia adelante se buscan otras entradas cuando no hay lugar. */
export const ALTERNATIVE_SPAN_DAYS = 7;
export const MAX_ALTERNATIVES = 3;

const MIN = 60_000;
const DAY = 86_400_000;

export interface StayService {
  id: string;
  /** habitaciones de este tipo (service_resources) */
  resourceIds: string[];
  minNights?: number | null;
  maxNights?: number | null;
  /** limpieza después de la salida; nunca más larga que el hueco entre salida y entrada (`maxBufferMinutes`) */
  bufferAfterMin: number;
}

export interface StayPolicy {
  minLeadTimeMin: number;
  maxAdvanceDays: number;
  maxPartySize?: number | null;
  /** "HH:mm" local */
  checkInTime: string;
  checkOutTime: string;
}

export interface StayQuery {
  timezone: string;
  /** fechas locales "YYYY-MM-DD" */
  checkIn: string;
  checkOut: string;
  guests: number;
  now: Date;
  service: StayService;
  resources: Resource[];
  /** solo cuentan los cierres ('closed'); una estadía no depende de un horario diario */
  exceptions: AvailabilityException[];
  busy: BusyBlock[];
  policy: StayPolicy;
}

export interface StayDates {
  checkIn: string;
  checkOut: string;
  nights: number;
}

export type NoStayReason =
  | "invalid_dates"
  | "min_nights"
  | "max_nights"
  | "outside_booking_window"
  | "party_too_large"
  | "no_eligible_resources"
  | "fully_booked"
  | "closed";

export interface StayResult {
  stay?: {
    start: Date;
    end: Date;
    nights: number;
    /** la habitación preferida */
    resourceId: string;
    /** todas las libres, en orden de preferencia (para reintentar si otro cliente gana la primera) */
    candidateResourceIds: string[];
  };
  reason?: NoStayReason;
  /** otras entradas con las mismas noches, solo cuando no hay lugar (fully_booked / closed) */
  alternatives: StayDates[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Fecha de calendario real (rechaza 2026-02-30). */
export function isCalendarDate(d: string): boolean {
  if (!ISO_DATE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
}

/**
 * Noches entre dos fechas locales, por diferencia de calendario (aritmética UTC sobre las
 * fechas): nunca múltiplos de 24 h, así un cambio de horario de verano no mueve la cuenta.
 * NaN si alguna fecha es inválida.
 */
export function stayNights(checkIn: string, checkOut: string): number {
  if (!isCalendarDate(checkIn) || !isCalendarDate(checkOut)) return NaN;
  return Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / DAY);
}

/** Suma días a una fecha de calendario (en UTC, sin horario de verano de por medio). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** Los instantes reales de la entrada y la salida: fecha + hora local en la zona del sitio. */
export function stayInstants(
  timezone: string,
  checkIn: string,
  checkOut: string,
  checkInTime: string,
  checkOutTime: string,
): { start: Date; end: Date } {
  return {
    start: DateTime.fromISO(`${checkIn}T${checkInTime}`, { zone: timezone }).toJSDate(),
    end: DateTime.fromISO(`${checkOut}T${checkOutTime}`, { zone: timezone }).toJSDate(),
  };
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Minutos entre la salida y la entrada del mismo día: lo más largo que puede ser la limpieza
 * para que una salida y una entrada el mismo día en una habitación no se pisen. 0 si la salida
 * no es antes que la entrada.
 */
export function maxBufferMinutes(checkInTime: string, checkOutTime: string): number {
  return Math.max(0, minutesOf(checkInTime) - minutesOf(checkOutTime));
}

interface Evaluated {
  candidates: string[];
  reason?: "fully_booked" | "closed" | "party_too_large" | "no_eligible_resources";
}

function evaluate(q: StayQuery, start: Date, end: Date, ranked: Resource[]): Evaluated {
  if (!ranked.length) return { candidates: [], reason: "no_eligible_resources" };
  const holdUntil = end.getTime() + q.service.bufferAfterMin * MIN;
  const block: Interval = [start.getTime(), holdUntil];
  const stayOnly: Interval = [start.getTime(), end.getTime()];
  const closures = q.exceptions.filter((e) => e.kind === "closed");
  const free: string[] = [];
  let closedCount = 0;
  for (const r of ranked) {
    const closed = closures.some(
      (e) => (e.resourceId === null || e.resourceId === r.id) && overlaps(stayOnly, [e.start.getTime(), e.end.getTime()]),
    );
    if (closed) {
      closedCount++;
      continue;
    }
    const taken = normalize(
      q.busy.filter((b) => b.resourceId === r.id).map((b): Interval => [b.start.getTime(), b.end.getTime()]),
    ).some((b) => overlaps(block, b));
    if (!taken) free.push(r.id);
  }
  if (free.length) return { candidates: free };
  return { candidates: [], reason: closedCount === ranked.length ? "closed" : "fully_booked" };
}

/** Habitaciones del servicio activas y con capacidad para el grupo, la más ajustada primero. */
function rankRooms(q: StayQuery): { ranked: Resource[]; anyActive: boolean } {
  const doers = q.resources.filter((r) => r.isActive && q.service.resourceIds.includes(r.id));
  const ranked = doers
    .filter((r) => q.guests >= r.capacityMin && q.guests <= r.capacityMax)
    .sort((a, b) => a.capacityMax - b.capacityMax || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
  return { ranked, anyActive: doers.length > 0 };
}

/** Reglas que dependen solo de las fechas y la política (no de la ocupación). */
function checkRules(q: StayQuery, checkIn: string, nights: number): NoStayReason | undefined {
  const { service, policy } = q;
  if (nights < MIN_STAY_NIGHTS) return "invalid_dates";
  if (nights > MAX_STAY_NIGHTS) return "max_nights";
  if (service.minNights != null && nights < service.minNights) return "min_nights";
  if (service.maxNights != null && nights > service.maxNights) return "max_nights";
  const { start } = stayInstants(q.timezone, checkIn, addDays(checkIn, nights), policy.checkInTime, policy.checkOutTime);
  if (start.getTime() < q.now.getTime() + policy.minLeadTimeMin * MIN) return "outside_booking_window";
  const today = DateTime.fromJSDate(q.now, { zone: q.timezone }).toISODate()!;
  if (stayNights(today, checkIn) > policy.maxAdvanceDays) return "outside_booking_window";
  return undefined;
}

export function findAvailableRooms(q: StayQuery): StayResult {
  const none = (reason: NoStayReason, alternatives: StayDates[] = []): StayResult => ({ reason, alternatives });

  const nights = stayNights(q.checkIn, q.checkOut);
  if (!Number.isFinite(nights) || nights < MIN_STAY_NIGHTS) return none("invalid_dates");
  if (!Number.isInteger(q.guests) || q.guests < 1 || q.guests > MAX_STAY_GUESTS) return none("party_too_large");
  const ruleFailure = checkRules(q, q.checkIn, nights);
  if (ruleFailure) return none(ruleFailure);
  if (q.policy.maxPartySize != null && q.guests > q.policy.maxPartySize) return none("party_too_large");

  const { ranked, anyActive } = rankRooms(q);
  if (!ranked.length) return none(anyActive ? "party_too_large" : "no_eligible_resources");

  const { start, end } = stayInstants(q.timezone, q.checkIn, q.checkOut, q.policy.checkInTime, q.policy.checkOutTime);
  const found = evaluate(q, start, end, ranked);
  if (found.candidates.length) {
    return {
      stay: { start, end, nights, resourceId: found.candidates[0], candidateResourceIds: found.candidates },
      alternatives: [],
    };
  }

  // sin lugar: otras entradas de los próximos días con las mismas noches
  const alternatives: StayDates[] = [];
  for (let k = 1; k <= ALTERNATIVE_SPAN_DAYS && alternatives.length < MAX_ALTERNATIVES; k++) {
    const checkIn = addDays(q.checkIn, k);
    if (checkRules(q, checkIn, nights)) continue;
    const checkOut = addDays(checkIn, nights);
    const inst = stayInstants(q.timezone, checkIn, checkOut, q.policy.checkInTime, q.policy.checkOutTime);
    if (evaluate(q, inst.start, inst.end, ranked).candidates.length) alternatives.push({ checkIn, checkOut, nights });
  }
  return { reason: found.reason, alternatives };
}
