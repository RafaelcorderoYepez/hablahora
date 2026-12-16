import { emailRemindersDue, type BackgroundTasks, type Db, type EmailReminderService } from "@hablahora/core";

/** Cada cuánto corre el trabajo de recordatorios por correo. */
export const EMAIL_REMINDER_JOB_INTERVAL_MS = 60_000;
/** Sitios que se reconcilian por pasada; con más, el reparto justo (el menos atendido primero) los cubre en pasadas sucesivas. */
export const EMAIL_REMINDER_SITES_PER_TICK = 20;
/** Reservas que se revisan por sitio en cada pasada. */
export const EMAIL_REMINDER_BOOKINGS_PER_SITE = 25;

const errName = (err: unknown): string => (err instanceof Error ? err.name : "error");

export interface EmailReminderJobLog {
  /** `errorName` es solo el nombre del error: el objeto puede traer filas de la base (datos de clientes) */
  error(errorName: string, message: string): void;
}

export interface EmailReminderJobDeps {
  reminders: Pick<EmailReminderService, "reconcile">;
  /** sitios con avisos por revisar (solo ids) */
  due: (now: Date, limit: number) => Promise<{ tenantId: string; locationId: string }[]>;
  clock?: () => Date;
  log: EmailReminderJobLog;
}

/** La consulta real contra la base (función SECURITY DEFINER que solo devuelve ids). */
export function dbEmailReminderDue(db: Db): Pick<EmailReminderJobDeps, "due"> {
  return { due: (now, limit) => emailRemindersDue(db, now, limit) };
}

export interface EmailReminderTickResult {
  sites: number;
  sent: number;
  failed: number;
}

/**
 * Una pasada: pide los sitios con avisos por revisar y reconcilia cada uno, de a uno y acotado. Nunca lanza; solo registra ids
 * y estados (jamás correos ni nombres).
 */
export async function runEmailReminderTick(deps: EmailReminderJobDeps): Promise<EmailReminderTickResult> {
  const result: EmailReminderTickResult = { sites: 0, sent: 0, failed: 0 };
  const now = (deps.clock ?? (() => new Date()))();
  let due: { tenantId: string; locationId: string }[] = [];
  try {
    due = await deps.due(now, EMAIL_REMINDER_SITES_PER_TICK);
  } catch (err) {
    deps.log.error(errName(err), "email_reminders_due falló");
  }
  for (const d of due.slice(0, EMAIL_REMINDER_SITES_PER_TICK)) {
    try {
      const r = await deps.reminders.reconcile(d.tenantId, d.locationId, now, { limit: EMAIL_REMINDER_BOOKINGS_PER_SITE });
      result.sites++;
      result.sent += r.sent;
      result.failed += r.failed;
    } catch (err) {
      result.failed++;
      deps.log.error(errName(err), `los recordatorios por correo del sitio ${d.locationId} fallaron`);
    }
  }
  return result;
}

/** Arranca el trabajo: una pasada a la vez, el temporizador no mantiene vivo el proceso y `stop()` lo detiene. */
export function startEmailReminderJob(o: EmailReminderJobDeps & { background?: BackgroundTasks; intervalMs?: number }): { stop(): void } {
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    const p = runEmailReminderTick(o)
      .catch((err) => o.log.error(errName(err), "la pasada de recordatorios por correo falló"))
      .finally(() => {
        running = false;
      });
    o.background?.track(p);
  }, o.intervalMs ?? EMAIL_REMINDER_JOB_INTERVAL_MS);
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
