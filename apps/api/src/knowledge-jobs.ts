import type { BackgroundTasks, KnowledgeService } from "@hablahora/core";

/** Cada cuánto corre el trabajo de la base de conocimiento. */
export const KNOWLEDGE_JOB_INTERVAL_MS = 60 * 60_000;
/** Enlaces que se vuelven a leer por pasada (de a uno; el resto queda para la siguiente hora). */
export const KNOWLEDGE_SYNC_BATCH = 20;

export interface KnowledgeJobLog {
  error(detail: unknown, message: string): void;
}

/**
 * Una pasada del trabajo periódico: pasa a `failed` lo que quedó atascado en `processing` y vuelve a leer, de a
 * uno, los enlaces que ya tocan. Nunca lanza: cada paso registra su fallo y el otro sigue.
 */
export async function runKnowledgeTick(
  knowledge: Pick<KnowledgeService, "expireStuck" | "syncDue">,
  log: KnowledgeJobLog,
  batch = KNOWLEDGE_SYNC_BATCH,
): Promise<{ expired: number; synced: number }> {
  let expired = 0;
  let synced = 0;
  try {
    expired = await knowledge.expireStuck();
  } catch (err) {
    log.error(err, "knowledge_expire_stuck falló");
  }
  try {
    synced = await knowledge.syncDue(batch);
  } catch (err) {
    log.error(err, "no se pudieron volver a leer los enlaces de la base de conocimiento");
  }
  return { expired, synced };
}

/**
 * Arranca el trabajo: una pasada de `expireStuck` al arrancar (lo que quedó en `processing` cuando se cayó el
 * servidor) y una pasada completa cada hora. Con una sola instancia alcanza; con varias, pasar a pg-boss.
 * El temporizador no mantiene vivo el proceso y una pasada no se pisa con la anterior.
 */
export function startKnowledgeJob(o: {
  knowledge: Pick<KnowledgeService, "expireStuck" | "syncDue">;
  log: KnowledgeJobLog;
  background?: BackgroundTasks;
  intervalMs?: number;
}): { stop(): void } {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    const p = runKnowledgeTick(o.knowledge, o.log).finally(() => {
      running = false;
    });
    o.background?.track(p);
  };
  // al arrancar: solo lo atascado (volver a leer enlaces puede esperar a la primera hora)
  const startup = o.knowledge.expireStuck().catch((err) => o.log.error(err, "knowledge_expire_stuck falló al arrancar"));
  o.background?.track(startup);
  const timer = setInterval(tick, o.intervalMs ?? KNOWLEDGE_JOB_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
