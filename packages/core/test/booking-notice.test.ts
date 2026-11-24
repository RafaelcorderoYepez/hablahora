import { describe, expect, it } from "vitest";
import { bookingNoticeEmail } from "../src/email/booking-notice.js";

const notice = { email: "ana@example.com", name: "Ana", locale: "es" as const, business: "Trattoria" };
const b = { serviceName: "Mesa cena", date: "2026-10-14", time: "20:00", staffName: "Mesa 3" };

describe("aviso al cliente: cantidad de personas", () => {
  it("dice para cuántas personas es cuando son más de una (es y en)", () => {
    expect(bookingNoticeEmail("confirmed", notice, { ...b, partySize: 4 })!.text).toContain("Mesa cena con Mesa 3 para 4 personas");
    expect(bookingNoticeEmail("confirmed", { ...notice, locale: "en" }, { ...b, partySize: 4 })!.text).toContain("Mesa cena with Mesa 3 for 4 people");
  });

  it("no lo menciona para una persona ni sin dato", () => {
    expect(bookingNoticeEmail("confirmed", notice, { ...b, partySize: 1 })!.text).not.toContain("personas");
    expect(bookingNoticeEmail("confirmed", notice, b)!.text).not.toContain("personas");
  });
});
