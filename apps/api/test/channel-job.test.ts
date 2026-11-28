import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks, InstagramConnectError } from "@hablahora/core";
import { CHANNEL_REFRESH_BATCH, runChannelTick, startChannelJob, type ChannelJobDeps } from "../src/channel-jobs.js";

/** La renovación periódica de tokens de los canales: acotada, sin solaparse, sin reintentos infinitos y sin lanzar nunca. */

const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ tenantId: "t", connectionId: `c${i}` }));
function deps(over: Partial<ChannelJobDeps> = {}) {
  const errors: unknown[] = [];
  const instagram = { refreshConnection: vi.fn(async (_t: string, _c: string, _o?: unknown) => ({ expiresAt: new Date() })) };
  return { instagram, errors, d: { instagram, due: async () => [], log: { error: (d: unknown) => void errors.push(d) }, ...over } as ChannelJobDeps };
}

describe("runChannelTick", () => {
  it("renueva las conexiones que tocan, de a una", async () => {
    const { d, instagram } = deps({ due: async () => ids(3) });
    expect(await runChannelTick(d)).toEqual({ refreshed: 3, failed: 0, deferred: 0 });
    expect(instagram.refreshConnection.mock.calls.map((c) => c[1])).toEqual(["c0", "c1", "c2"]);
  });

  it("acota la pasada: pide y atiende a lo sumo un lote", async () => {
    const due = vi.fn(async (limit: number) => ids(limit + 10));
    const { d, instagram } = deps({ due });
    await runChannelTick(d);
    expect(due).toHaveBeenCalledWith(CHANNEL_REFRESH_BATCH);
    expect(instagram.refreshConnection).toHaveBeenCalledTimes(CHANNEL_REFRESH_BATCH);
  });

  it("un rechazo de Meta cuenta como fallo (la conexión queda fuera de la consulta); un fallo transitorio se difiere", async () => {
    const { d, instagram, errors } = deps({ due: async () => ids(4) });
    instagram.refreshConnection
      .mockImplementationOnce(async () => Promise.reject(new InstagramConnectError("refresh_failed", "rechazada")))
      .mockImplementationOnce(async () => Promise.reject(new InstagramConnectError("unavailable", "sin respuesta")))
      .mockImplementationOnce(async () => Promise.reject(new Error("boom")));
    expect(await runChannelTick(d)).toEqual({ refreshed: 1, failed: 2, deferred: 1 });
    expect(errors).toHaveLength(2);
    expect(JSON.stringify(errors)).not.toMatch(/token/i);
  });

  it("si la consulta de la base falla, lo registra y devuelve ceros", async () => {
    const { d, errors } = deps({ due: async () => Promise.reject(new Error("base caída")) });
    expect(await runChannelTick(d)).toEqual({ refreshed: 0, failed: 0, deferred: 0 });
    expect(errors).toHaveLength(1);
  });
});

describe("startChannelJob", () => {
  it("no solapa pasadas, no lanza y se detiene", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { d } = deps({
      due: async () => {
        calls++;
        await gate;
        return [];
      },
    });
    const background = new BackgroundTasks();
    const job = startChannelJob({ ...d, background, intervalMs: 600_000 });
    const first = job.tick();
    expect(await job.tick()).toBeNull(); // hay una pasada en curso
    release();
    expect(await first).toEqual({ refreshed: 0, failed: 0, deferred: 0 });
    expect(calls).toBe(1);
    expect(await job.tick()).toEqual({ refreshed: 0, failed: 0, deferred: 0 });
    job.stop();
    expect(await job.tick()).toBeNull();
    await background.idle();
  });
});
