import { describe, expect, it } from "vitest";
import { orderAlertEmail, orderCustomerEmail } from "../src/email/order-notice.js";

const base = {
  business: "Trattoria",
  number: 7,
  type: "delivery" as const,
  items: [{ quantity: 1, name: "Pizza", options: [], total: "$9.000", notes: "sin sal\r\nBcc: x@evil.test" }],
  subtotal: "$9.000",
  total: "$9.000",
  link: "https://x.test/pedidos",
};
const evil = "Ana\r\nBcc: x@evil.test\u2028Otra\u0000cosa";

describe("avisos de pedidos: texto del cliente en una sola línea", () => {
  it("el aviso al negocio no agrega líneas con saltos incrustados", () => {
    const m = orderAlertEmail(
      {
        ...base,
        kind: "cancelled",
        address: "Calle 1\r\nBcc: x@evil.test",
        deliveryNotes: "tocar\ntimbre",
        notes: "nota\r\nBcc: x@evil.test",
        cancelReason: "motivo\r\nBcc: x@evil.test",
        customer: { name: evil, phone: "+56911111111", email: null },
      },
      { email: "a@b.test", locale: "es" },
    );
    const lines = m.text.split("\n");
    expect(lines.some((l) => l.startsWith("Bcc:"))).toBe(false);
    expect(m.text).toContain("Cliente: Ana Bcc: x@evil.test Otra cosa");
    expect(m.text).toContain("Dirección: Calle 1 Bcc: x@evil.test");
    expect(m.text).toContain("[sin sal Bcc: x@evil.test]");
    expect(m.text).not.toMatch(/[\r\u2028\u0000]/);
  });

  it("el aviso al cliente tampoco", () => {
    const m = orderCustomerEmail("cancelled", { email: "c@d.test", locale: "es", name: evil }, { ...base, cancelReason: "no hay\r\nBcc: x@evil.test" })!;
    expect(m.text.split("\n").some((l) => l.startsWith("Bcc:"))).toBe(false);
    expect(m.text).toContain("Hola, Ana Bcc: x@evil.test Otra cosa:");
    expect(m.text).toContain("Motivo: no hay Bcc: x@evil.test");
  });
});
