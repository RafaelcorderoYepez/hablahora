import type { BackgroundTasks, Db } from "@hablahora/core";

/**
 * Trabajo de mantenimiento de los canales. Con Unified Login el token de Instagram no se renueva (no vence por defecto),
 * así que solo queda la limpieza de `inbound_events` (la tabla de deduplicación de los webhooks).
 */

/** Cada cuánto corre la limpieza. */
export const CHANNEL_JOB_INTERVAL_MS = 3 * 3600_000;

/** Filas de `inbound_events` que se borran por lote, y lotes por pasada (tope: 5000 filas por pasada). */
export const INBOUND_PURGE_BATCH = 1000;
export const INBOUND_PURGE_MAX_BATCHES = 5;

export interface ChannelJobLog {
  error(detail: unknown, message: string): void;
}

export interface ChannelJobDeps {
  /** borra hasta `limit` eventos de deduplicación viejos (más de 7 días) y devuelve cuántos; sin esto no se purga */
  purge?: (limit: number) => Promise<number>;
  log: ChannelJobLog;
}

/** La consulta real, contra la base. */
export function dbChannelDue(db: Db): Pick<ChannelJobDeps, "purge"> {
  return {
    // función SECURITY DEFINER: solo devuelve la cantidad borrada
    purge: async (limit) => (await db.query("SELECT inbound_events_purge(interval '7 days', $1) AS n", [limit])).rows[0].n as number,
  };
}

export interface ChannelTickResult {
  /** eventos de deduplicación viejos borrados */
  purged: number;
}

/** Una pasada: limpieza acotada de `inbound_events`. Nunca lanza. */
export async function runChannelTick(deps: ChannelJobDeps): Promise<ChannelTickResult> {
  const result: ChannelTickResult = { purged: 0 };
  if (!deps.purge) return result;
  try {
    for (let i = 0; i < INBOUND_PURGE_MAX_BATCHES; i++) {
      const n = await deps.purge(INBOUND_PURGE_BATCH);
      result.purged += n;
      if (n < INBOUND_PURGE_BATCH) break;
    }
  } catch (err) {
    deps.log.error(err, "la limpieza de inbound_events falló");
  }
  return result;
}

/**
 * Arranca el trabajo (como `calendar-jobs`): una pasada cada pocas horas, sin solaparse, sin mantener vivo el proceso.
 * Con una sola instancia alcanza; con varias, pasar a pg-boss.
 */
export function startChannelJob(o: ChannelJobDeps & { background?: BackgroundTasks; intervalMs?: number }): { stop(): void; tick(): Promise<ChannelTickResult | null> } {
  let running = false;
  let stopped = false;
  const tick = async (): Promise<ChannelTickResult | null> => {
    if (running || stopped) return null;
    running = true;
    try {
      return await runChannelTick(o);
    } catch (err) {
      o.log.error(err, "la pasada de mantenimiento de canales falló");
      return null;
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    const p = tick();
    o.background?.track(p);
  }, o.intervalMs ?? CHANNEL_JOB_INTERVAL_MS);
  timer.unref();
  return {
    tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
