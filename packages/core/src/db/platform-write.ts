import type { Db, Tx } from "./tenant.js";

/**
 * Ejecuta `fn` en una transacción con el rol `platform_writer` (SET LOCAL ROLE), el único con
 * permiso de escribir rubros, planes y ajustes de la plataforma (`app_user` solo los lee).
 * `SET LOCAL` vale hasta el COMMIT/ROLLBACK, así que el rol nunca se filtra a la conexión del pool.
 *
 * Solo lo usan las funciones de `core/src/platform/*` que escriben esas tablas; ningún código de
 * negocio. Recibe el pool (abre su propia transacción): no se anida dentro de `withTenant`.
 * Dentro de `fn` hay que usar `tx`, no el pool; las lecturas posteriores van fuera, con `db`.
 */
export async function withPlatformWrite<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SET LOCAL ROLE platform_writer");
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
