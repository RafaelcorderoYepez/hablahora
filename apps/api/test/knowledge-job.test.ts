import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks } from "@hablahora/core";
import { runKnowledgeTick, startKnowledgeJob } from "../src/knowledge-jobs.js";

/** El trabajo periódico de la base de conocimiento: nunca lanza y no se pisa. */

const quiet = () => {
  const errors: string[] = [];
  return { errors, log: { error: (_d: unknown, m: string) => void errors.push(m) } };
};

describe("runKnowledgeTick", () => {
  it("primero libera lo atascado y después vuelve a leer los enlaces que tocan, con el tope por pasada", async () => {
    const order: string[] = [];
    const knowledge = {
      expireStuck: vi.fn(async () => (order.push("expire"), 2)),
      syncDue: vi.fn(async (_n?: number) => (order.push("sync"), 3)),
    };
    const { log, errors } = quiet();
    expect(await runKnowledgeTick(knowledge, log, 7)).toEqual({ expired: 2, synced: 3 });
    expect(order).toEqual(["expire", "sync"]);
    expect(knowledge.syncDue).toHaveBeenCalledWith(7);
    expect(errors).toEqual([]);
  });

  it("si un paso falla lo registra y el otro corre igual; nunca lanza", async () => {
    const { log, errors } = quiet();
    const a = await runKnowledgeTick({ expireStuck: async () => Promise.reject(new Error("base caída")), syncDue: async () => 1 }, log);
    expect(a).toEqual({ expired: 0, synced: 1 });
    const b = await runKnowledgeTick({ expireStuck: async () => 4, syncDue: async () => Promise.reject(new Error("x")) }, log);
    expect(b).toEqual({ expired: 4, synced: 0 });
    expect(errors).toHaveLength(2);
  });
});

describe("startKnowledgeJob", () => {
  it("al arrancar libera lo atascado; cada intervalo hace una pasada; stop() la detiene; no se pisan", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((ok) => (release = ok));
      const knowledge = {
        expireStuck: vi.fn(async () => 0),
        syncDue: vi.fn(async () => {
          await gate; // la primera pasada tarda
          return 0;
        }),
      };
      const background = new BackgroundTasks();
      const { log } = quiet();
      const job = startKnowledgeJob({ knowledge, log, background, intervalMs: 1000 });
      expect(knowledge.expireStuck).toHaveBeenCalledTimes(1); // al arrancar, solo lo atascado
      expect(knowledge.syncDue).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1000);
      expect(knowledge.expireStuck).toHaveBeenCalledTimes(2);
      expect(knowledge.syncDue).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000); // la pasada anterior sigue: no arranca otra
      expect(knowledge.syncDue).toHaveBeenCalledTimes(1);

      release();
      await background.idle();
      await vi.advanceTimersByTimeAsync(1000);
      expect(knowledge.syncDue).toHaveBeenCalledTimes(2);
      job.stop();
      await background.idle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(knowledge.syncDue).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("el arranque tolera una base caída", async () => {
    const { log, errors } = quiet();
    const background = new BackgroundTasks();
    const job = startKnowledgeJob({ knowledge: { expireStuck: async () => Promise.reject(new Error("x")), syncDue: async () => 0 }, log, background });
    await background.idle();
    job.stop();
    expect(errors).toEqual(["knowledge_expire_stuck falló al arrancar"]);
  });
});
