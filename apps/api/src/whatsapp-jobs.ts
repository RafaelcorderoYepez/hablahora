import { whatsappRemindersDue, type BackgroundTasks, type Db, type WhatsAppReminderService } from "@hablahora/core";

/** Cada cuánto corre el trabajo de recordatorios y avisos de WhatsApp. */
export const WHATSAPP_JOB_INTERVAL_MS = 60_000;
/** Sitios que se reconcilian por pasada; con más, el reparto justo (el menos atendido primero) los cubre en pasadas sucesivas. */
export const WHATSAPP_SITES_PER_TICK = 20;
/** Reservas que se revisan por sitio en cada pasada. */
export const WHATSAPP_BOOKINGS_PER_SITE = 25;

const errName = (err: unknown): string => (err instanceof Error ? err.name : "error");

export interface WhatsAppJobLog {
  /** `errorName` es solo el nombre del error: el objeto puede traer filas de la base (datos de clientes) */
  error(errorName: string, message: string): void;
}

export interface WhatsAppJobDeps {
  reminders: Pick<WhatsAppReminderService, "reconcile">;
  /** sitios con avisos por revisar (solo ids) */
  due: (now: Date, limit: number) => Promise<{ tenantId: string; locationId: string }[]>;
  clock?: () => Date;
  log: WhatsAppJobLog;
}

/** La consulta real contra la base (función SECURITY DEFINER que solo devuelve ids). */
export function dbWhatsAppDue(db: Db): Pick<WhatsAppJobDeps, "due"> {
  return { due: (now, limit) => whatsappRemindersDue(db, now, limit) };
}

export interface WhatsAppTickResult {
  sites: number;
  sent: number;
  failed: number;
}

/**
 * Una pasada: pide los sitios con avisos por revisar y reconcilia cada uno, de a uno y acotado. Nunca lanza; solo registra ids
 * y estados (jamás teléfonos ni nombres).
 */
export async function runWhatsAppTick(deps: WhatsAppJobDeps): Promise<WhatsAppTickResult> {
  const result: WhatsAppTickResult = { sites: 0, sent: 0, failed: 0 };
  const now = (deps.clock ?? (() => new Date()))();
  let due: { tenantId: string; locationId: string }[] = [];
  try {
    due = await deps.due(now, WHATSAPP_SITES_PER_TICK);
  } catch (err) {
    deps.log.error(errName(err), "whatsapp_reminders_due falló");
  }
  for (const d of due.slice(0, WHATSAPP_SITES_PER_TICK)) {
    try {
      const r = await deps.reminders.reconcile(d.tenantId, d.locationId, now, { limit: WHATSAPP_BOOKINGS_PER_SITE });
      result.sites++;
      result.sent += r.sent;
      result.failed += r.failed;
    } catch (err) {
      result.failed++;
      deps.log.error(errName(err), `los avisos de WhatsApp del sitio ${d.locationId} fallaron`);
    }
  }
  return result;
}

/** Arranca el trabajo: una pasada a la vez, el temporizador no mantiene vivo el proceso y `stop()` lo detiene. */
export function startWhatsAppJob(o: WhatsAppJobDeps & { background?: BackgroundTasks; intervalMs?: number }): { stop(): void } {
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    const p = runWhatsAppTick(o)
      .catch((err) => o.log.error(errName(err), "la pasada de avisos de WhatsApp falló"))
      .finally(() => {
        running = false;
      });
    o.background?.track(p);
  }, o.intervalMs ?? WHATSAPP_JOB_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
