import type { BackgroundTasks, OrderService } from "@hablahora/core";

/** Cada cuánto se borran los borradores de pedido vencidos. */
export const ORDER_JOB_INTERVAL_MS = 60_000;

export interface OrderJobLog {
  error(detail: unknown, message: string): void;
}

/** Una pasada: borra los borradores vencidos de todos los negocios. Nunca lanza: registra el fallo y devuelve 0. */
export async function runOrderExpiry(orders: Pick<OrderService, "expireDrafts">, log: OrderJobLog): Promise<number> {
  try {
    return await orders.expireDrafts();
  } catch (err) {
    log.error(err, "orders_expire_drafts falló");
    return 0;
  }
}

/**
 * Arranca el trabajo: una pasada por intervalo (como `expire_stale_holds`). Con una sola instancia alcanza; con
 * varias, pasar a pg-boss. El temporizador no mantiene vivo el proceso y una pasada no se pisa con la anterior.
 */
export function startOrderExpiryJob(o: {
  orders: Pick<OrderService, "expireDrafts">;
  log: OrderJobLog;
  background?: BackgroundTasks;
  intervalMs?: number;
}): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    const p = runOrderExpiry(o.orders, o.log).finally(() => {
      running = false;
    });
    o.background?.track(p);
  }, o.intervalMs ?? ORDER_JOB_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
