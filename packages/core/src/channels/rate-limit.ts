/** Mensajes por cliente: 30 cada 10 minutos (por conversación). Está en memoria, como la cola: un proceso. */
export const DEFAULT_SENDER_RATE_LIMIT = { max: 30, windowMs: 10 * 60_000 };

export type RateVerdict = "ok" | "exceeded_first" | "exceeded";

/**
 * Ventana deslizante por clave. Al pasarse devuelve `exceeded_first` una sola vez (para avisar con un mensaje
 * amable) y `exceeded` después (silencio) hasta que el cliente vuelva a quedar dentro del límite.
 */
export class SenderRateLimiter {
  private hits = new Map<string, { times: number[]; notified: boolean }>();

  constructor(private opts: { max: number; windowMs: number } = DEFAULT_SENDER_RATE_LIMIT) {}

  hit(key: string, now: number): RateVerdict {
    if (this.hits.size > 10_000) this.prune(now);
    const state = this.hits.get(key) ?? { times: [], notified: false };
    state.times = state.times.filter((t) => now - t < this.opts.windowMs);
    if (state.times.length >= this.opts.max) {
      this.hits.set(key, state);
      if (state.notified) return "exceeded";
      state.notified = true;
      return "exceeded_first";
    }
    state.times.push(now);
    state.notified = false;
    this.hits.set(key, state);
    return "ok";
  }

  private prune(now: number): void {
    for (const [k, v] of this.hits) {
      if (v.times.every((t) => now - t >= this.opts.windowMs)) this.hits.delete(k);
    }
  }
}
