/** Mensajes por cliente: 30 cada 10 minutos (por conversación). Está en memoria, como la cola: un proceso. */
export const DEFAULT_SENDER_RATE_LIMIT = { max: 30, windowMs: 10 * 60_000 };

/** Mensajes por conexión (negocio + cuenta del canal): 300 cada 10 minutos. Pasado el tope se descarta en silencio (sin modelo). */
export const DEFAULT_CONNECTION_CAP = { max: 300, windowMs: 10 * 60_000 };

/** Un mismo cliente recibe cada aviso fijo ('limit', 'unavailable') a lo más una vez cada 24 h: el spam no gasta el cupo de envío del negocio. */
export const DEFAULT_NOTICE_INTERVAL_MS = 24 * 3600_000;
/** El aviso de "tuvimos un problema" cuando el agente falla: a lo más uno por cliente cada 30 minutos (un fallo repetido no inunda). */
export const DEFAULT_AGENT_ERROR_NOTICE_INTERVAL_MS = 30 * 60_000;
/** Tope de claves en memoria del control de avisos (se barre lo vencido y, si aún sobra, lo más antiguo). */
export const NOTICE_THROTTLE_MAX_KEYS = 20_000;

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

/** Avisos fijos de a uno por clave (cliente y aviso) y por intervalo. En memoria y acotado, como el resto de los límites. */
export class NoticeThrottle {
  private last = new Map<string, number>();

  constructor(
    private intervalMs: number = DEFAULT_NOTICE_INTERVAL_MS,
    private maxKeys: number = NOTICE_THROTTLE_MAX_KEYS,
  ) {}

  /** true si ya toca avisar (y lo anota); false si se avisó hace menos de `intervalMs`. */
  shouldSend(key: string, now: number): boolean {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.intervalMs) return false;
    if (this.last.size >= this.maxKeys) this.sweep(now);
    this.last.delete(key); // reinserta al final: el Map conserva el orden de inserción
    this.last.set(key, now);
    return true;
  }

  private sweep(now: number): void {
    for (const [k, t] of this.last) if (now - t >= this.intervalMs) this.last.delete(k);
    // si todo es reciente, se descarta lo más antiguo (a lo sumo se repite un aviso)
    for (const k of this.last.keys()) {
      if (this.last.size < this.maxKeys) break;
      this.last.delete(k);
    }
  }

  get size(): number {
    return this.last.size;
  }
}
