import type { ErrorReason, WeeklySchedule } from "@hablahora/contracts";
import { DateTime } from "luxon";
import type { Tx } from "../db/tenant.js";

/** Error de negocio de la consola: la API lo traduce a 404, 409, 422 o 502 (un canal externo falló). */
export class MerchantError extends Error {
  constructor(
    public code: "not_found" | "conflict" | "unprocessable" | "bad_gateway",
    message: string,
    /** motivo para que la consola lo explique en su idioma */
    public reason: ErrorReason = code === "not_found" ? "not_found" : "chat_not_ready",
    /** detalle opcional (p. ej. qué falta para activar el chat) */
    public details?: unknown,
  ) {
    super(message);
  }
}

export interface MerchantLocation {
  id: string;
  timezone: string;
}

/**
 * El sitio con el que trabaja la consola: el elegido (withTenant con
 * `locationId`, que fija app.location_id) o, si no eligió, el más antiguo.
 * La consulta pasa por RLS: un sitio de otro negocio no se encuentra.
 */
export async function currentLocation(tx: Tx): Promise<MerchantLocation> {
  const { rows } = await tx.query(
    `SELECT id, timezone FROM locations
      WHERE id = coalesce(NULLIF(current_setting('app.location_id', true), '')::uuid, id)
      ORDER BY created_at, id LIMIT 1`,
  );
  if (!rows[0]) throw new MerchantError("not_found", "Sitio no encontrado", "no_location");
  return { id: rows[0].id, timezone: rows[0].timezone };
}

/** La zona horaria del negocio: todos sus sitios comparten una (se cambia en todos a la vez). */
export async function businessTimezone(tx: Tx): Promise<string> {
  const { rows } = await tx.query("SELECT timezone FROM locations ORDER BY created_at, id LIMIT 1");
  if (!rows[0]) throw new MerchantError("not_found", "El negocio no tiene sitios", "no_location");
  return rows[0].timezone;
}

/** Sitios del negocio, del más antiguo al más nuevo. */
export async function listLocationRefs(tx: Tx): Promise<{ id: string; name: string }[]> {
  const { rows } = await tx.query("SELECT id, name FROM locations ORDER BY created_at, id");
  return rows;
}

/** Reglas semanales (filas de availability_rules) → horario de la API. */
export function toSchedule(rows: { weekday: number; start_time: string; end_time: string }[]): WeeklySchedule {
  return rows
    .map((r) => ({ weekday: r.weekday, start: r.start_time, end: r.end_time }))
    .sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));
}

/**
 * Reemplaza el horario semanal de un sitio (resourceId null) o de un
 * profesional. El de un profesional es suyo, no de un sitio (location_id NULL):
 * vale en todos los sitios donde atiende.
 */
export async function replaceSchedule(
  tx: Tx,
  a: { tenantId: string; locationId: string; resourceId: string | null; schedule: WeeklySchedule | null },
): Promise<void> {
  if (a.resourceId) {
    await tx.query("DELETE FROM availability_rules WHERE resource_id = $1", [a.resourceId]);
  } else {
    await tx.query("DELETE FROM availability_rules WHERE location_id = $1 AND resource_id IS NULL", [a.locationId]);
  }
  for (const s of a.schedule ?? []) {
    await tx.query(
      `INSERT INTO availability_rules (tenant_id, location_id, resource_id, weekday, start_time, end_time)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [a.tenantId, a.resourceId ? null : a.locationId, a.resourceId, s.weekday, s.start, s.end],
    );
  }
}

export const SCHEDULE_COLUMNS = `weekday, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time`;

export const localDate = (d: Date, zone: string) => DateTime.fromJSDate(d, { zone }).toISODate()!;
export const localTime = (d: Date, zone: string) => DateTime.fromJSDate(d, { zone }).toFormat("HH:mm");
/** Inicio del día local, como instante UTC. */
export const startOfLocalDay = (date: string, zone: string) => DateTime.fromISO(date, { zone }).startOf("day").toJSDate();
export const nextLocalDay = (date: string, zone: string) =>
  DateTime.fromISO(date, { zone }).startOf("day").plus({ days: 1 }).toJSDate();

export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === "23505";
}
