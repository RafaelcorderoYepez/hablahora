import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PendingSelections, SELECTION_MAX, SELECTION_TTL_MS } from "../src/messenger-selection.js";

/** La selección pendiente de página: en memoria, cifrada, acotada, de 10 minutos, de un solo uso y solo de quien la inició. */

const KEY = randomBytes(32).toString("base64");
const OWNER = { tenantId: "t-1", userId: "u-1" };
const PAGES = [
  { id: "111", name: "Página uno", token: "pagetoken-secreto-1" },
  { id: "222", name: "Página dos", token: "pagetoken-secreto-2" },
];

describe("PendingSelections", () => {
  it("devuelve solo ids y nombres al dueño, nunca los tokens", () => {
    const s = new PendingSelections(KEY);
    const id = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    const peeked = s.peek(id, OWNER);
    expect(peeked).toEqual({ locationId: "loc-1", pages: [{ id: "111", name: "Página uno" }, { id: "222", name: "Página dos" }] });
    expect(JSON.stringify(peeked)).not.toContain("pagetoken");
    // ver no consume
    expect(s.peek(id, OWNER)).not.toBeNull();
  });

  it("no la ve ni la consume otro usuario ni otro negocio, y eso no la gasta", () => {
    const s = new PendingSelections(KEY);
    const id = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    for (const other of [{ tenantId: "t-1", userId: "u-2" }, { tenantId: "t-2", userId: "u-1" }]) {
      expect(s.peek(id, other)).toBeNull();
      expect(s.take(id, other, "111")).toEqual({ ok: false, reason: "not_found" });
      s.discard(id, other);
    }
    expect(s.take(id, OWNER, "111")).toMatchObject({ ok: true, locationId: "loc-1", page: { id: "111", token: "pagetoken-secreto-1" } });
  });

  it("es de un solo uso", () => {
    const s = new PendingSelections(KEY);
    const id = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    expect(s.take(id, OWNER, "222")).toMatchObject({ ok: true, page: { id: "222" } });
    expect(s.take(id, OWNER, "222")).toEqual({ ok: false, reason: "not_found" });
    expect(s.peek(id, OWNER)).toBeNull();
  });

  it("una página que no está en la lista se rechaza sin consumirla", () => {
    const s = new PendingSelections(KEY);
    const id = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    expect(s.take(id, OWNER, "999")).toEqual({ ok: false, reason: "page_not_found" });
    expect(s.take(id, OWNER, "")).toEqual({ ok: false, reason: "page_not_found" });
    expect(s.take(id, OWNER, "111")).toMatchObject({ ok: true });
  });

  it("vence a los 10 minutos y un id inventado no existe", () => {
    let now = 1_000_000;
    const s = new PendingSelections(KEY, () => now);
    const id = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    now += SELECTION_TTL_MS - 1;
    expect(s.peek(id, OWNER)).not.toBeNull();
    now += 2;
    expect(s.peek(id, OWNER)).toBeNull();
    expect(s.take(id, OWNER, "111")).toEqual({ ok: false, reason: "not_found" });
    expect(s.size).toBe(0);
    expect(s.take("inventado-inventado-1234", OWNER, "111")).toEqual({ ok: false, reason: "not_found" });
  });

  it("está acotada: al llenarse descarta la más antigua", () => {
    const s = new PendingSelections(KEY);
    const first = s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    for (let i = 0; i < SELECTION_MAX; i++) s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    expect(s.size).toBe(SELECTION_MAX);
    expect(s.peek(first, OWNER)).toBeNull();
  });

  it("los ids son aleatorios y largos", () => {
    const s = new PendingSelections(KEY);
    const a = s.create({ ...OWNER, locationId: "l" }, PAGES);
    const b = s.create({ ...OWNER, locationId: "l" }, PAGES);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[\w-]{32}$/);
  });

  it("guarda las páginas cifradas: el estado interno no contiene los tokens en claro", () => {
    const s = new PendingSelections(KEY);
    s.create({ ...OWNER, locationId: "loc-1" }, PAGES);
    const dump = JSON.stringify([...(s as unknown as { entries: Map<string, { blob: Buffer }> }).entries.values()].map((e) => e.blob.toString("latin1")));
    expect(dump).not.toContain("pagetoken-secreto");
  });
});
