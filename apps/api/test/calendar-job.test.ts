import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks } from "@hablahora/core";
import { CALENDAR_MIRROR_BATCH, CALENDAR_SYNC_BATCH, runCalendarTick, startCalendarJob, type CalendarJobDeps } from "../src/calendar-jobs.js";

/** El trabajo periódico de Google Calendar: acotado, repartido, sin solaparse y sin lanzar nunca. */

const ids = (n: number, p = "l") => Array.from({ length: n }, (_, i) => ({ tenantId: "t", linkId: `${p}${i}` }));
const quiet = () => {
  const errors: string[] = [];
  return { errors, log: { error: (_d: unknown, m: string) => void errors.push(m) } };
};
function deps(over: Partial<CalendarJobDeps> = {}) {
  const sync = {
    syncLink: vi.fn(async (_t: string, _l: string) => ({ ok: true, status: "synced" as const })),
    mirrorLink: vi.fn(async (_t: string, _l: string) => ({ ok: true, status: "synced" as const, created: 0, patched: 0, deleted: 0, failed: 0, remaining: 0 })),
  };
  const q = quiet();
  return { sync, q, d: { sync, syncDue: async () => [], mirrorDue: async () => [], log: q.log, ...over } as CalendarJobDeps };
}

describe("runCalendarTick", () => {
  it("importa los vínculos que tocan y reconcilia el espejo, de a uno", async () => {
    const { d, sync } = deps({ syncDue: async () => ids(3), mirrorDue: async () => ids(2, "m") });
    expect(await runCalendarTick(d)).toEqual({ synced: 3, mirrored: 2, failed: 0 });
    expect(sync.syncLink.mock.calls.map((c) => c[1])).toEqual(["l0", "l1", "l2"]);
    expect(sync.mirrorLink.mock.calls.map((c) => c[1])).toEqual(["m0", "m1"]);
  });

  it("acota cada pasada y reparte el espejo entre pasadas", async () => {
    const total = CALENDAR_MIRROR_BATCH * 2 + 5;
    const { d, sync } = deps({ syncDue: async () => ids(CALENDAR_SYNC_BATCH + 10), mirrorDue: async () => ids(total, "m") });
    const cursor = { next: 0 };
    await runCalendarTick(d, cursor);
    expect(sync.syncLink).toHaveBeenCalledTimes(CALENDAR_SYNC_BATCH);
    expect(sync.mirrorLink).toHaveBeenCalledTimes(CALENDAR_MIRROR_BATCH);
    await runCalendarTick(d, cursor);
    await runCalendarTick(d, cursor);
    // tres pasadas cubren a todos (con una vuelta que repite algunos)
    expect(new Set(sync.mirrorLink.mock.calls.map((c) => c[1])).size).toBe(total);
  });

  it("nunca lanza: un vínculo que falla no detiene a los demás", async () => {
    const { d, sync, q } = deps({ syncDue: async () => ids(3), mirrorDue: async () => ids(2, "m") });
    sync.syncLink.mockImplementationOnce(async () => Promise.reject(new Error("boom")));
    sync.mirrorLink.mockImplementationOnce(async () => Promise.reject(new Error("boom")));
    expect(await runCalendarTick(d)).toEqual({ synced: 2, mirrored: 1, failed: 2 });
    expect(q.errors).toHaveLength(2);
  });

  it("si las consultas de la base fallan, lo registra y devuelve ceros", async () => {
    const { d, q } = deps({ syncDue: async () => Promise.reject(new Error("base caída")), mirrorDue: async () => Promise.reject(new Error("base caída")) });
    expect(await runCalendarTick(d)).toEqual({ synced: 0, mirrored: 0, failed: 0 });
    expect(q.errors).toEqual(["calendar_sync_due falló", "calendar_mirror_due falló"]);
  });

  it("un resultado no ok cuenta como fallido, uno omitido no", async () => {
    const { d, sync } = deps({ syncDue: async () => ids(3) });
    sync.syncLink
      .mockResolvedValueOnce({ ok: false, status: "retry" as any })
      .mockResolvedValueOnce({ ok: true, status: "skipped" as any })
      .mockResolvedValueOnce({ ok: false, status: "revoked" as any });
    expect(await runCalendarTick(d)).toEqual({ synced: 0, mirrored: 0, failed: 2 });
  });
});

describe("startCalendarJob", () => {
  it("corre cada intervalo, no se pisa con la pasada anterior y stop() la detiene", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((ok) => (release = ok));
      const syncDue = vi.fn(async () => (await gate, [] as { tenantId: string; linkId: string }[]));
      const { d } = deps({ syncDue });
      const background = new BackgroundTasks();
      const job = startCalendarJob({ ...d, background, intervalMs: 1000 });
      expect(syncDue).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(syncDue).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000); // la pasada anterior sigue: no arranca otra
      expect(syncDue).toHaveBeenCalledTimes(1);
      release();
      await background.idle();
      await vi.advanceTimersByTimeAsync(1000);
      expect(syncDue).toHaveBeenCalledTimes(2);
      job.stop();
      await background.idle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(syncDue).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
