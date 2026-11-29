import { instagramTokensDue, InstagramConnectError, type BackgroundTasks, type Db, type InstagramConnectService } from "@hablahora/core";

/** Cada cuánto corre la renovación de tokens de los canales (los tokens duran 60 días y se renuevan en la última ventana de 10). */
export const CHANNEL_JOB_INTERVAL_MS = 3 * 3600_000;
/** Conexiones que se renuevan por pasada (de a una; el resto queda para la siguiente). */
export const CHANNEL_REFRESH_BATCH = 20;

/** Filas de `inbound_events` que se borran por lote, y lotes por pasada (tope: 5000 filas por pasada). */
export const INBOUND_PURGE_BATCH = 1000;
export const INBOUND_PURGE_MAX_BATCHES = 5;

export interface ChannelJobLog {
  error(detail: unknown, message: string): void;
}

export interface ChannelJobDeps {
  instagram: Pick<InstagramConnectService, "refreshConnection">;
  /** conexiones que toca renovar (ids solamente) */
  due: (limit: number) => Promise<{ tenantId: string; connectionId: string }[]>;
  /** borra hasta `limit` eventos de deduplicación viejos (más de 7 días) y devuelve cuántos; sin esto no se purga */
  purge?: (limit: number) => Promise<number>;
  log: ChannelJobLog;
}

/** La consulta real, contra la base (función SECURITY DEFINER que solo devuelve ids). */
export function dbChannelDue(db: Db, clock: () => Date = () => new Date()): Pick<ChannelJobDeps, "due" | "purge"> {
  return {
    due: (limit) => instagramTokensDue(db, clock(), limit),
    // función SECURITY DEFINER: solo devuelve la cantidad borrada
    purge: async (limit) => (await db.query("SELECT inbound_events_purge(interval '7 days', $1) AS n", [limit])).rows[0].n as number,
  };
}

export interface ChannelTickResult {
  refreshed: number;
  /** rechazadas por Meta: la conexión queda en 'expired' o 'error' y no se reintenta hasta reconectar */
  failed: number;
  /** fallos transitorios (red, 5xx): se reintentan en la próxima pasada */
  deferred: number;
  /** eventos de deduplicación viejos borrados */
  purged: number;
}

/**
 * Una pasada: renueva, de a una y acotado, los tokens que vencen pronto. Nunca lanza; solo registra ids y estados
 * (jamás tokens). Un rechazo de Meta deja la conexión fuera de la consulta (ya no está 'ok'): sin tormenta de reintentos.
 */
export async function runChannelTick(deps: ChannelJobDeps): Promise<ChannelTickResult> {
  const result: ChannelTickResult = { refreshed: 0, failed: 0, deferred: 0, purged: 0 };
  let due: { tenantId: string; connectionId: string }[] = [];
  try {
    due = await deps.due(CHANNEL_REFRESH_BATCH);
  } catch (err) {
    deps.log.error(err, "channel_tokens_due falló");
  }
  for (const d of due.slice(0, CHANNEL_REFRESH_BATCH)) {
    try {
      await deps.instagram.refreshConnection(d.tenantId, d.connectionId);
      result.refreshed++;
    } catch (err) {
      if (err instanceof InstagramConnectError && err.reason === "unavailable") {
        result.deferred++;
      } else {
        result.failed++;
        deps.log.error(err instanceof InstagramConnectError ? { reason: err.reason } : err, `la renovación de la conexión ${d.connectionId} falló`);
      }
    }
  }
  await purgeInboundEvents(deps, result);
  return result;
}

/** Limpieza acotada de `inbound_events`: lotes de `INBOUND_PURGE_BATCH`, a lo más `INBOUND_PURGE_MAX_BATCHES` por pasada. Nunca lanza. */
async function purgeInboundEvents(deps: ChannelJobDeps, result: ChannelTickResult): Promise<void> {
  if (!deps.purge) return;
  try {
    for (let i = 0; i < INBOUND_PURGE_MAX_BATCHES; i++) {
      const n = await deps.purge(INBOUND_PURGE_BATCH);
      result.purged += n;
      if (n < INBOUND_PURGE_BATCH) break;
    }
  } catch (err) {
    deps.log.error(err, "la limpieza de inbound_events falló");
  }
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
      o.log.error(err, "la pasada de renovación de canales falló");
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
