import { describe, expect, it } from "vitest";
import { assignLanes, coveredDays, daysBetween, hasEnded, isWeekend, placeBar, todayColumn, windowDays, windowEnd } from "./stay-calendar.js";

const DAYS = windowDays("2030-03-01");

describe("ventana del calendario", () => {
  it("14 días desde la fecha, también al cruzar el mes y el año", () => {
    expect(DAYS).toHaveLength(14);
    expect(DAYS[0]).toBe("2030-03-01");
    expect(DAYS[13]).toBe("2030-03-14");
    expect(windowEnd("2030-03-01")).toBe("2030-03-14");
    expect(windowEnd("2029-12-25")).toBe("2030-01-07");
    expect(daysBetween("2030-02-27", "2030-03-02")).toBe(3);
  });

  it("marca los fines de semana y la columna de hoy", () => {
    // 1 de marzo de 2030: viernes
    expect(DAYS.filter(isWeekend)).toEqual(["2030-03-02", "2030-03-03", "2030-03-09", "2030-03-10"]);
    expect(todayColumn(DAYS, "2030-03-05")).toBe(4);
    expect(todayColumn(DAYS, "2030-03-01")).toBe(0);
    expect(todayColumn(DAYS, "2030-03-15")).toBe(-1);
    expect(todayColumn(DAYS, "2030-02-28")).toBe(-1);
  });
});

describe("dónde va cada estadía", () => {
  it("ocupa las noches entrada ≤ d < salida: el día de la salida queda libre", () => {
    expect(placeBar({ checkIn: "2030-03-02", checkOut: "2030-03-05" }, DAYS)).toEqual({ start: 1, span: 3, clippedStart: false, clippedEnd: false });
    // una noche
    expect(placeBar({ checkIn: "2030-03-05", checkOut: "2030-03-06" }, DAYS)).toEqual({ start: 4, span: 1, clippedStart: false, clippedEnd: false });
  });

  it("dos estadías seguidas no se pisan: la salida de una es la entrada de la otra", () => {
    const a = placeBar({ checkIn: "2030-03-02", checkOut: "2030-03-05" }, DAYS)!;
    const b = placeBar({ checkIn: "2030-03-05", checkOut: "2030-03-07" }, DAYS)!;
    expect(a.start + a.span).toBe(b.start);
  });

  it("se recorta a la ventana y lo indica", () => {
    expect(placeBar({ checkIn: "2030-02-27", checkOut: "2030-03-03" }, DAYS)).toEqual({ start: 0, span: 2, clippedStart: true, clippedEnd: false });
    expect(placeBar({ checkIn: "2030-03-12", checkOut: "2030-03-20" }, DAYS)).toEqual({ start: 11, span: 3, clippedStart: false, clippedEnd: true });
    expect(placeBar({ checkIn: "2030-02-20", checkOut: "2030-03-30" }, DAYS)).toEqual({ start: 0, span: 14, clippedStart: true, clippedEnd: true });
  });

  it("la última noche de la ventana no cuenta como recortada; fuera de la ventana no hay barra", () => {
    expect(placeBar({ checkIn: "2030-03-13", checkOut: "2030-03-15" }, DAYS)).toEqual({ start: 12, span: 2, clippedStart: false, clippedEnd: false });
    // sale el primer día de la ventana: no ocupa ninguna noche dentro
    expect(placeBar({ checkIn: "2030-02-27", checkOut: "2030-03-01" }, DAYS)).toBeNull();
    // entra el día siguiente a la ventana
    expect(placeBar({ checkIn: "2030-03-15", checkOut: "2030-03-17" }, DAYS)).toBeNull();
  });

  it("los días cubiertos no se ofrecen para una entrada nueva", () => {
    const covered = coveredDays([{ checkIn: "2030-03-02", checkOut: "2030-03-05" }], DAYS);
    expect([...covered]).toEqual(["2030-03-02", "2030-03-03", "2030-03-04"]);
    expect(covered.has("2030-03-05")).toBe(false);
  });
});

describe("carriles", () => {
  it("una habitación bien llevada usa un solo carril", () => {
    const { items, lanes } = assignLanes([
      { start: 4, span: 2 },
      { start: 1, span: 3 },
    ]);
    expect(lanes).toBe(1);
    expect(items.map((i) => i.lane)).toEqual([0, 0]);
  });

  it("si dos se pisan, la segunda va en otro carril", () => {
    const { items, lanes } = assignLanes([
      { start: 1, span: 4 },
      { start: 3, span: 4 },
    ]);
    expect(lanes).toBe(2);
    expect(items.map((i) => i.lane)).toEqual([0, 1]);
  });
});

describe("la salida", () => {
  const stay = { endDate: "2030-03-05", endTime: "11:00" };
  const at = (iso: string) => new Date(iso);
  it("termina a la hora de salida del día de la salida (en la zona del negocio)", () => {
    // Santiago en marzo: UTC-3 (verano)
    expect(hasEnded(stay, "America/Santiago", at("2030-03-05T13:59:00Z"))).toBe(false);
    expect(hasEnded(stay, "America/Santiago", at("2030-03-05T14:00:00Z"))).toBe(true);
    expect(hasEnded(stay, "America/Santiago", at("2030-03-04T20:00:00Z"))).toBe(false);
    expect(hasEnded(stay, "America/Santiago", at("2030-03-06T12:00:00Z"))).toBe(true);
    expect(hasEnded({ endDate: null, endTime: "11:00" }, "America/Santiago")).toBe(false);
  });
});
