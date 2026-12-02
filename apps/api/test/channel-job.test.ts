import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks } from "@hablahora/core";
import { INBOUND_PURGE_MAX_BATCHES, runChannelTick, startChannelJob, type ChannelJobDeps } from "../src/channel-jobs.js";

/** El mantenimiento periódico de los canales: con Unified Login ya no hay renovación de tokens, solo la purga de inbound_events. Acotado, sin solaparse y sin lanzar nunca. */

function deps(over: Partial<ChannelJobDeps> = {}) {
  const errors: unknown[] = [];
  return { errors, d: { log: { error: (d: unknown) => void errors.push(d) }, ...over } as ChannelJobDeps };
}

describe("runChannelTick", () => {
  it("no hace nada sin purga configurada y el resultado ya no habla de renovaciones", async () => {
    expect(await runChannelTick(deps().d)).toEqual({ purged: 0 });
  });

  it("purga inbound_events en lotes acotados", async () => {
    const purge = vi.fn(async () => 1000); // siempre lote lleno: se corta en el tope de lotes
    const res = await runChannelTick(deps({ purge }).d);
    expect(purge).toHaveBeenCalledTimes(INBOUND_PURGE_MAX_BATCHES);
    expect(res).toEqual({ purged: INBOUND_PURGE_MAX_BATCHES * 1000 });

    const parcial = vi.fn(async () => 40);
    expect(await runChannelTick(deps({ purge: parcial }).d)).toEqual({ purged: 40 });
    expect(parcial).toHaveBeenCalledTimes(1); // lote incompleto: no hay más
  });

  it("un fallo de la purga se registra y no lanza", async () => {
    const roto = deps({ purge: async () => Promise.reject(new Error("base caída")) });
    expect(await runChannelTick(roto.d)).toEqual({ purged: 0 });
    expect(roto.errors).toHaveLength(1);
  });
});

describe("startChannelJob", () => {
  it("no solapa pasadas, no lanza y se detiene", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { d } = deps({
      purge: async () => {
        calls++;
        await gate;
        return 0;
      },
    });
    const background = new BackgroundTasks();
    const job = startChannelJob({ ...d, background, intervalMs: 600_000 });
    const first = job.tick();
    expect(await job.tick()).toBeNull(); // hay una pasada en curso
    release();
    expect(await first).toEqual({ purged: 0 });
    expect(calls).toBe(1);
    expect(await job.tick()).toEqual({ purged: 0 });
    job.stop();
    expect(await job.tick()).toBeNull();
    await background.idle();
  });
});
