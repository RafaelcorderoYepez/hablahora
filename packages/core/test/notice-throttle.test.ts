import { describe, expect, it } from "vitest";
import { NoticeThrottle } from "../src/index.js";

describe("NoticeThrottle", () => {
  it("un aviso por clave y por intervalo", () => {
    const t = new NoticeThrottle(1000, 100);
    expect(t.shouldSend("a", 0)).toBe(true);
    expect(t.shouldSend("a", 999)).toBe(false);
    expect(t.shouldSend("b", 999)).toBe(true);
    expect(t.shouldSend("a", 1000)).toBe(true);
  });

  it("la memoria está acotada: barre lo vencido y, si hace falta, lo más antiguo", () => {
    const t = new NoticeThrottle(1000, 10);
    for (let i = 0; i < 1000; i++) t.shouldSend(`k${i}`, i); // todo reciente: nada vence
    expect(t.size).toBeLessThanOrEqual(10);
    t.shouldSend("nuevo", 1_000_000); // todo vencido
    expect(t.size).toBe(1);
  });
});
