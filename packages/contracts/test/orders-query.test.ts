import { describe, expect, it } from "vitest";
import { OrderListQuery } from "../src/index.js";

describe("OrderListQuery.status", () => {
  it("acepta un estado, una lista sin repetidos y rechaza repetidos, borrador o más de 6", () => {
    expect(OrderListQuery.safeParse({ status: "new" }).success).toBe(true);
    expect(OrderListQuery.safeParse({ status: ["new", "ready"] }).success).toBe(true);
    expect(OrderListQuery.safeParse({ status: ["new", "new"] }).success).toBe(false);
    expect(OrderListQuery.safeParse({ status: ["draft"] }).success).toBe(false);
    expect(OrderListQuery.safeParse({ status: ["new", "preparing", "ready", "completed", "cancelled", "new", "ready"] }).success).toBe(false);
  });
});
