import { calendarMirrorDue, calendarSyncDue, type BackgroundTasks, type CalendarSyncService, type Db } from "@hablahora/core";

/** Cada cuánto corre el trabajo de Google Calendar (importar lo que toca y reconciliar el espejo). */
export const CALENDAR_JOB_INTERVAL_MS = 60_000;
/** Vínculos que se importan por pasada (de a uno; el resto queda para la siguiente). */
export const CALENDAR_SYNC_BATCH = 20;
/** Vínculos cuyo espejo se reconcilia por pasada; con más, se reparten en pasadas sucesivas. */
export const CALENDAR_MIRROR_BATCH = 20;
/** Máximo de ids que se piden para repartir el espejo. */
const MIRROR_CANDIDATES = 500;

export interface CalendarJobLog {
  error(detail: unknown, message: string): void;
}

export interface CalendarJobDeps {
  sync: Pick<CalendarSyncService, "syncLink" | "mirrorLink">;
  /** vínculos que toca importar (ids solamente) */
  syncDue: (limit: number) => Promise<{ tenantId: string; linkId: string }[]>;
  /** vínculos con el espejo encendido (ids solamente) */
  mirrorDue: (limit: number) => Promise<{ tenantId: string; linkId: string }[]>;
  log: CalendarJobLog;
}

/** Las dos consultas reales, contra la base (funciones SECURITY DEFINER que solo devuelven ids). */
export function dbCalendarDue(db: Db): Pick<CalendarJobDeps, "syncDue" | "mirrorDue"> {
  return { syncDue: (limit) => calendarSyncDue(db, limit), mirrorDue: (limit) => calendarMirrorDue(db, limit) };
}

export interface CalendarTickResult {
  synced: number;
  mirrored: number;
  failed: number;
}

/**
 * Una pasada: importa los vínculos que ya tocan y reconcilia el espejo de un grupo de vínculos, todo de a uno y
 * acotado. `cursor` reparte el espejo entre pasadas cuando hay más vínculos que el lote. Nunca lanza; solo registra
 * ids y estados (jamás tokens ni contenido de eventos). Un token revocado deja la conexión en `revoked` y sus
 * vínculos salen de ambas consultas: no hay reintentos.
 */
export async function runCalendarTick(deps: CalendarJobDeps, cursor: { next: number } = { next: 0 }): Promise<CalendarTickResult> {
  const result: CalendarTickResult = { synced: 0, mirrored: 0, failed: 0 };
  let due: { tenantId: string; linkId: string }[] = [];
  try {
    due = await deps.syncDue(CALENDAR_SYNC_BATCH);
  } catch (err) {
    deps.log.error(err, "calendar_sync_due falló");
  }
  for (const d of due.slice(0, CALENDAR_SYNC_BATCH)) {
    try {
      const r = await deps.sync.syncLink(d.tenantId, d.linkId);
      if (r.status === "synced") result.synced++;
      else if (!r.ok) result.failed++;
    } catch (err) {
      result.failed++;
      deps.log.error(err, `la sincronización del vínculo ${d.linkId} falló`);
    }
  }

  let candidates: { tenantId: string; linkId: string }[] = [];
  try {
    candidates = await deps.mirrorDue(MIRROR_CANDIDATES);
  } catch (err) {
    deps.log.error(err, "calendar_mirror_due falló");
  }
  if (candidates.length) {
    const start = cursor.next % candidates.length;
    const take = Math.min(CALENDAR_MIRROR_BATCH, candidates.length);
    cursor.next = (start + take) % candidates.length;
    for (let i = 0; i < take; i++) {
      const d = candidates[(start + i) % candidates.length];
      try {
        const r = await deps.sync.mirrorLink(d.tenantId, d.linkId);
        if (r.status === "synced") result.mirrored++;
        else if (!r.ok) result.failed++;
      } catch (err) {
        result.failed++;
        deps.log.error(err, `el espejo del vínculo ${d.linkId} falló`);
      }
    }
  }
  return result;
}

/**
 * Arranca el trabajo: una pasada por minuto (como `order-jobs`). Con una sola instancia alcanza; con varias, los
 * candados por vínculo del motor son de un proceso: pasar a pg-boss. El temporizador no mantiene vivo el proceso,
 * una pasada no se pisa con la anterior y `stop()` lo detiene.
 */
export function startCalendarJob(o: CalendarJobDeps & { background?: BackgroundTasks; intervalMs?: number }): { stop(): void } {
  let running = false;
  let stopped = false;
  const cursor = { next: 0 };
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    const p = runCalendarTick(o, cursor)
      .catch((err) => o.log.error(err, "la pasada de Google Calendar falló"))
      .finally(() => {
        running = false;
      });
    o.background?.track(p);
  }, o.intervalMs ?? CALENDAR_JOB_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
