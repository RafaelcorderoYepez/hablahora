import pg from "pg";

// Las columnas `date` llegan como texto "YYYY-MM-DD", sin conversión a Date.
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

/**
 * Ejecuta `fn` dentro de una transacción con el tenant fijado para RLS.
 * Todo acceso a datos de negocio pasa por aquí: si el código olvida filtrar
 * por tenant, la base igual no devuelve filas de otro negocio.
 */
export async function withTenant<T>(
  db: Db,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  /** sitio elegido en la consola (lo lee currentLocation); sin él, el más antiguo */
  opts: { locationId?: string | null } = {},
): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    if (opts.locationId) await tx.query("SELECT set_config('app.location_id', $1, true)", [opts.locationId]);
    const result = await fn(tx);
    await tx.query("COMMIT");
    return result;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

/** Ejecuta `fn` dentro de un SAVEPOINT; si falla, deshace solo ese tramo. */
export async function savepoint<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  await tx.query("SAVEPOINT sp");
  try {
    const result = await fn();
    await tx.query("RELEASE SAVEPOINT sp");
    return result;
  } catch (err) {
    await tx.query("ROLLBACK TO SAVEPOINT sp");
    throw err;
  }
}

export const EXCLUSION_VIOLATION = "23P01";

export function isExclusionViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === EXCLUSION_VIOLATION;
}

export const DEADLOCK_DETECTED = "40P01";

/**
 * ¿Perdió esta inserción la carrera por un recurso? Dos transacciones que insertan reservas que se pisan a la
 * vez pueden terminar en el choque normal de la EXCLUDE (23P01) o, si cada una espera a la otra, en un
 * interbloqueo (40P01): Postgres aborta a una con un error que se deshace con el SAVEPOINT. Para quien reserva
 * es lo mismo: la otra se quedó con el recurso, así que se prueba el siguiente.
 */
export function isBookingConflict(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === EXCLUSION_VIOLATION || code === DEADLOCK_DETECTED;
}

/**
 * ¿El choque fue con una hora ocupada del calendario externo (trigger de `booking_resources`) y no con
 * otra reserva? Es un 23P01 cuyo mensaje lo dice; sirve para explicarle al equipo por qué.
 */
export function isExternalBusyConflict(err: unknown): boolean {
  return isExclusionViolation(err) && String((err as { message?: string }).message ?? "").includes("calendario externo");
}
