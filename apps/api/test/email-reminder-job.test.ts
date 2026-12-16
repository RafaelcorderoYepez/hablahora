import { describe, expect, it } from "vitest";
import { EMAIL_REMINDER_BOOKINGS_PER_SITE, EMAIL_REMINDER_SITES_PER_TICK, runEmailReminderTick, startEmailReminderJob } from "../src/email-reminder-jobs.js";

/** El trabajo periódico de recordatorios por correo: acotado, sin solaparse y sin lanzar nunca ni registrar datos de clientes. */

const log = () => {
  const errors: string[] = [];
  const details: string[] = [];
  return { errors, details, log: { error: (d: string, m: string) => (details.push(d), void errors.push(m)) } };
};
const done = { created: 0, sent: 1, skipped: 0, cancelled: 0, failed: 0, deferred: 0 };

describe("runEmailReminderTick", () => {
  it("reconcilia cada sitio con su límite y suma lo enviado", async () => {
    const calls: unknown[][] = [];
    const now = new Date("2026-10-12T16:00:00Z");
    const r = await runEmailReminderTick({
      reminders: { reconcile: async (...a: unknown[]) => (calls.push(a), { ...done, sent: 2 }) } as never,
      due: async () => [{ tenantId: "t1", locationId: "l1" }],
      clock: () => now,
      log: log().log,
    });
    expect(r).toEqual({ sites: 1, sent: 2, failed: 0 });
    expect(calls).toEqual([["t1", "l1", now, { limit: EMAIL_REMINDER_BOOKINGS_PER_SITE }]]);
  });

  it("acota los sitios por pasada y nunca lanza, aunque falle la consulta o un sitio", async () => {
    const many = Array.from({ length: EMAIL_REMINDER_SITES_PER_TICK + 10 }, (_, i) => ({ tenantId: `t${i}`, locationId: `l${i}` }));
    const seen: string[] = [];
    const l = log();
    const r = await runEmailReminderTick({
      reminders: { reconcile: async (_t: string, loc: string) => (seen.push(loc), loc === "l1" ? Promise.reject(new Error("boom")) : done) } as never,
      due: async () => many,
      log: l.log,
    });
    expect(seen).toHaveLength(EMAIL_REMINDER_SITES_PER_TICK);
    expect(r).toMatchObject({ sites: EMAIL_REMINDER_SITES_PER_TICK - 1, failed: 1 });
    expect(l.errors).toHaveLength(1);

    const l2 = log();
    await expect(runEmailReminderTick({ reminders: { reconcile: async () => ({}) } as never, due: async () => Promise.reject(new Error("db caída")), log: l2.log })).resolves.toEqual({ sites: 0, sent: 0, failed: 0 });
    expect(l2.errors).toEqual(["email_reminders_due falló"]);

    // un error con una fila de la base en su mensaje: solo se registra el nombre
    const l3 = log();
    await runEmailReminderTick({ reminders: { reconcile: async () => Promise.reject(new Error("Failing row contains (Pedro Pérez, pedro@example.com)")) } as never, due: async () => [{ tenantId: "t", locationId: "l" }], log: l3.log });
    expect(l3.details).toEqual(["Error"]);
    expect(JSON.stringify(l3)).not.toMatch(/Pedro|example\.com|Failing row/);
  });
});

describe("startEmailReminderJob", () => {
  it("una pasada a la vez (sin solaparse) y stop() la detiene", async () => {
    let active = 0;
    let max = 0;
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const job = startEmailReminderJob({
      intervalMs: 5,
      reminders: { reconcile: async () => done } as never,
      due: async () => {
        runs++;
        active++;
        max = Math.max(max, active);
        await gate;
        active--;
        return [];
      },
      log: log().log,
    });
    await new Promise((r) => setTimeout(r, 60)); // varios intervalos con la primera pasada detenida
    expect(runs).toBe(1);
    release();
    await new Promise((r) => setTimeout(r, 40));
    job.stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(after);
    expect(max).toBe(1);
  });
});
