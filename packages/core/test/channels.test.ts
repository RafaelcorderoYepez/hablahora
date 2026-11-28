import { describe, expect, it } from "vitest";
import { SenderRateLimiter, splitByBytes } from "../src/index.js";

describe("splitByBytes", () => {
  it("no parte lo que cabe", () => {
    expect(splitByBytes("hola", 1000)).toEqual(["hola"]);
  });

  it("respeta el límite en bytes con tildes y emojis, sin cortar un emoji por la mitad", () => {
    const text = "ñandú 😀 ".repeat(300);
    const parts = splitByBytes(text, 100);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(100);
      expect(p).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    }
    expect(parts.join(" ").replace(/\s+/g, " ")).toBe(text.trim().replace(/\s+/g, " "));
  });

  it("sin espacios ni saltos, corta duro", () => {
    const parts = splitByBytes("é".repeat(100), 50);
    expect(parts.every((p) => Buffer.byteLength(p) <= 50)).toBe(true);
    expect(parts.join("")).toBe("é".repeat(100));
  });
});

describe("SenderRateLimiter", () => {
  it("avisa una vez al pasarse, calla después y se recupera al salir la ventana", () => {
    const rl = new SenderRateLimiter({ max: 2, windowMs: 1000 });
    expect([rl.hit("a", 0), rl.hit("a", 10), rl.hit("a", 20), rl.hit("a", 30)]).toEqual(["ok", "ok", "exceeded_first", "exceeded"]);
    expect(rl.hit("b", 30)).toBe("ok");
    expect(rl.hit("a", 1500)).toBe("ok");
  });
});
