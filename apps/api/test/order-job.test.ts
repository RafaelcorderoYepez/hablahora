import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks } from "@hablahora/core";
import { runOrderExpiry, startOrderExpiryJob } from "../src/order-jobs.js";

/** El vencimiento periódico de borradores de pedido: nunca lanza y no se pisa. */

const quiet = () => {
  const errors: string[] = [];
  return { errors, log: { error: (_d: unknown, m: string) => void errors.push(m) } };
};

describe("runOrderExpiry", () => {
  it("devuelve cuántos borradores venció", async () => {
    const { log, errors } = quiet();
    expect(await runOrderExpiry({ expireDrafts: async () => 3 }, log)).toBe(3);
    expect(errors).toEqual([]);
  });

  it("si la base falla lo registra y devuelve 0; nunca lanza", async () => {
    const { log, errors } = quiet();
    expect(await runOrderExpiry({ expireDrafts: async () => Promise.reject(new Error("base caída")) }, log)).toBe(0);
    expect(errors).toEqual(["orders_expire_drafts falló"]);
  });
});

describe("startOrderExpiryJob", () => {
  it("corre cada intervalo, no se pisa con la pasada anterior y stop() la detiene", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((ok) => (release = ok));
      const orders = { expireDrafts: vi.fn(async () => (await gate, 0)) };
      const background = new BackgroundTasks();
      const job = startOrderExpiryJob({ orders, log: quiet().log, background, intervalMs: 1000 });
      expect(orders.expireDrafts).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(orders.expireDrafts).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000); // la pasada anterior sigue: no arranca otra
      expect(orders.expireDrafts).toHaveBeenCalledTimes(1);
      release();
      await background.idle();
      await vi.advanceTimersByTimeAsync(1000);
      expect(orders.expireDrafts).toHaveBeenCalledTimes(2);
      job.stop();
      await background.idle();
      await vi.advanceTimersByTimeAsync(5000);
      expect(orders.expireDrafts).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("una falla de una pasada no detiene las siguientes", async () => {
    vi.useFakeTimers();
    try {
      const { log, errors } = quiet();
      const orders = { expireDrafts: vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue(1) };
      const background = new BackgroundTasks();
      const job = startOrderExpiryJob({ orders, log, background, intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      await background.idle();
      await vi.advanceTimersByTimeAsync(1000);
      await background.idle();
      job.stop();
      expect(orders.expireDrafts).toHaveBeenCalledTimes(2);
      expect(errors).toEqual(["orders_expire_drafts falló"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
