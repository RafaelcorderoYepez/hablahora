import { instagramTokensDue, InstagramConnectError, type BackgroundTasks, type Db, type InstagramConnectService } from "@hablahora/core";

/** Cada cuánto corre la renovación de tokens de los canales (los tokens duran 60 días y se renuevan en la última ventana de 10). */
export const CHANNEL_JOB_INTERVAL_MS = 3 * 3600_000;
/** Conexiones que se renuevan por pasada (de a una; el resto queda para la siguiente). */
export const CHANNEL_REFRESH_BATCH = 20;

export interface ChannelJobLog {
  error(detail: unknown, message: string): void;
}

export interface ChannelJobDeps {
  instagram: Pick<InstagramConnectService, "refreshConnection">;
  /** conexiones que toca renovar (ids solamente) */
  due: (limit: number) => Promise<{ tenantId: string; connectionId: string }[]>;
  log: ChannelJobLog;
}

/** La consulta real, contra la base (función SECURITY DEFINER que solo devuelve ids). */
export function dbChannelDue(db: Db, clock: () => Date = () => new Date()): Pick<ChannelJobDeps, "due"> {
  return { due: (limit) => instagramTokensDue(db, clock(), limit) };
}

export interface ChannelTickResult {
  refreshed: number;
  /** rechazadas por Meta: la conexión queda en 'expired' o 'error' y no se reintenta hasta reconectar */
  failed: number;
  /** fallos transitorios (red, 5xx): se reintentan en la próxima pasada */
  deferred: number;
}

/**
 * Una pasada: renueva, de a una y acotado, los tokens que vencen pronto. Nunca lanza; solo registra ids y estados
 * (jamás tokens). Un rechazo de Meta deja la conexión fuera de la consulta (ya no está 'ok'): sin tormenta de reintentos.
 */
export async function runChannelTick(deps: ChannelJobDeps): Promise<ChannelTickResult> {
  const result: ChannelTickResult = { refreshed: 0, failed: 0, deferred: 0 };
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
