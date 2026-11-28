import { describe, expect, it } from "vitest";
import { bookingAlertEmail, bookingNoticeEmail } from "../src/email/booking-notice.js";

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

describe("aviso al cliente: estadías", () => {
  const stay = {
    serviceName: "Doble",
    date: "2026-12-03",
    time: "15:00",
    endDate: "2026-12-05",
    endTime: "11:00",
    nights: 2,
    guests: 2,
    total: "$120.000",
    pricePerNight: "$60.000",
  };

  it("dice las fechas, las noches, las horas, los huéspedes y el total (es)", () => {
    const m = bookingNoticeEmail("confirmed", { ...notice, business: "Hotel Sur" }, stay)!;
    expect(m.text).toContain("Tu reserva en Hotel Sur está confirmada.");
    expect(m.text).toContain("Doble, 2 huéspedes, del jueves 3 al sábado 5 de diciembre de 2026 (2 noches), entrada 15:00 y salida 11:00.");
    expect(m.text).toContain("Total: $120.000 ($60.000 por noche)");
    expect(m.text).not.toContain("a las");
  });

  it("lo mismo en inglés", () => {
    const m = bookingNoticeEmail("confirmed", { ...notice, locale: "en", business: "Hotel Sur" }, stay)!;
    expect(m.text).toContain("Doble, 2 guests, Thursday, December 3 to Saturday, December 5, 2026 (2 nights), check-in 3:00 PM, check-out 11:00 AM.");
    expect(m.text).toContain("Total: $120.000 ($60.000 per night)");
  });

  it("repite el mes o el año solo si cambian, y una noche y un huésped van en singular", () => {
    const across = bookingNoticeEmail("rescheduled", notice, { ...stay, date: "2026-12-30", endDate: "2027-01-02", nights: 3, guests: 1 })!;
    expect(across.text).toContain("del miércoles 30 de diciembre de 2026 al sábado 2 de enero de 2027 (3 noches)");
    expect(across.text).toContain("Doble, 1 huésped,");
    const month = bookingNoticeEmail("cancelled", notice, { ...stay, date: "2026-11-30", endDate: "2026-12-01", nights: 1 })!;
    expect(month.text).toContain("del lunes 30 de noviembre al martes 1 de diciembre de 2026 (1 noche)");
    expect(month.text).toContain("Era:");
  });

  it("sin precio no hay línea de total", () => {
    const m = bookingNoticeEmail("confirmed", notice, { ...stay, total: null, pricePerNight: null })!;
    expect(m.text).not.toContain("Total");
  });

  it("el aviso de un servicio que no es estadía no cambia", () => {
    const m = bookingNoticeEmail("confirmed", notice, { serviceName: "Corte", date: "2026-10-14", time: "20:00", staffName: "Ana" })!;
    expect(m.text).toBe(
      ["Hola, Ana:", "Tu reserva en Trattoria está confirmada.", "Corte con Ana, miércoles 14 de octubre a las 20:00.", "Si tienes dudas, escríbele al negocio por su chat."].join("\n"),
    );
  });
});

describe("aviso al administrador: estadías", () => {
  const alert = {
    kind: "rescheduled" as const,
    business: "Hotel Sur",
    serviceName: "Doble",
    date: "2026-12-10",
    time: "15:00",
    endDate: "2026-12-12",
    endTime: "11:00",
    nights: 2,
    guests: 3,
    total: "$120.000",
    pricePerNight: "$60.000",
    previous: { date: "2026-12-03", time: "15:00", endDate: "2026-12-05", endTime: "11:00", nights: 2 },
    customer: { name: "Ana", phone: "+56911112222", email: "ana@example.com" },
    link: "http://consola.test/agenda?date=2026-12-10",
  };

  it("muestra el rango, los huéspedes, el total y lo que había antes (es)", () => {
    const m = bookingAlertEmail(alert, { email: "a@x.cl", locale: "es" });
    expect(m.subject).toBe("Hotel Sur: un cliente movió su reserva (del jueves 10 al sábado 12 de diciembre de 2026)");
    expect(m.text).toContain("Cuándo: del jueves 10 al sábado 12 de diciembre de 2026 (2 noches), entrada 15:00 y salida 11:00");
    expect(m.text).toContain("Antes era: del jueves 3 al sábado 5 de diciembre de 2026 (2 noches)");
    expect(m.text).toContain("Huéspedes: 3 huéspedes");
    expect(m.text).toContain("Total: $120.000 ($60.000 por noche)");
  });

  it("en inglés", () => {
    const m = bookingAlertEmail({ ...alert, kind: "cancelled" }, { email: "a@x.cl", locale: "en" });
    expect(m.text).toContain("A customer cancelled their booking.");
    expect(m.text).toContain("When: Thursday, December 10 to Saturday, December 12, 2026 (2 nights), check-in 3:00 PM, check-out 11:00 AM");
    expect(m.text).toContain("Guests: 3 guests");
  });

  it("el aviso sin estadía no cambia", () => {
    const m = bookingAlertEmail(
      { kind: "confirmed", business: "Sal", serviceName: "Corte", date: "2026-10-14", time: "11:00", customer: { name: "Ana", phone: null, email: null }, link: "http://c/agenda" },
      { email: "a@x.cl", locale: "es" },
    );
    expect(m.text).not.toMatch(/Huéspedes|Total/);
    expect(m.text).toContain("Cuándo: miércoles 14 de octubre a las 11:00");
  });
});

describe("aviso al administrador: sitio de la reserva", () => {
  const alert = {
    kind: "confirmed" as const,
    business: "Sal",
    serviceName: "Corte",
    date: "2026-10-14",
    time: "11:00",
    customer: { name: "Ana", phone: null, email: null },
    link: "http://c/agenda?date=2026-10-14",
  };

  it("con varios sitios nombra el sitio y lo recuerda junto al enlace (es y en)", () => {
    const es = bookingAlertEmail({ ...alert, siteName: "Aurora Norte" }, { email: "a@x.cl", locale: "es" });
    expect(es.text).toContain("Sitio: Aurora Norte");
    expect(es.text).toContain("Abre la agenda (sitio Aurora Norte): http://c/agenda?date=2026-10-14");
    const en = bookingAlertEmail({ ...alert, siteName: "Aurora Norte" }, { email: "a@x.cl", locale: "en" });
    expect(en.text).toContain("Location: Aurora Norte");
    expect(en.text).toContain("Open the agenda (location Aurora Norte): http://c/agenda?date=2026-10-14");
  });

  it("sin sitio (un solo sitio) el aviso no cambia", () => {
    for (const siteName of [undefined, null]) {
      const m = bookingAlertEmail({ ...alert, siteName }, { email: "a@x.cl", locale: "es" });
      expect(m.text).not.toMatch(/Sitio|sitio/);
      expect(m.text).toContain("Abre la agenda: http://c/agenda?date=2026-10-14");
    }
  });
});
