import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import {
  addDays,
  findAvailableRooms,
  maxBufferMinutes,
  stayInstants,
  stayNights,
  type BusyBlock,
  type Resource,
  type StayQuery,
} from "../src/index.js";

const NY = "America/New_York";
const SCL = "America/Santiago";
const at = (date: string, time: string, zone = NY) => DateTime.fromISO(`${date}T${time}`, { zone }).toJSDate();

const room = (id: string, capacityMax: number, sortOrder = 0, extra: Partial<Resource> = {}): Resource => ({
  id,
  kind: "room",
  capacityMin: 1,
  capacityMax,
  isActive: true,
  sortOrder,
  ...extra,
});
const r1 = room("r1", 2, 1);
const r2 = room("r2", 2, 2);
const big = room("big", 4, 3);

/** Un bloque ocupado de una reserva: entrada 15:00 → salida 11:00 (más limpieza). */
const busy = (resourceId: string, checkIn: string, checkOut: string, zone = NY, bufferMin = 0): BusyBlock => {
  const { start, end } = stayInstants(zone, checkIn, checkOut, "15:00", "11:00");
  return {
    bookingId: `b-${resourceId}-${checkIn}`,
    resourceId,
    start,
    end: new Date(end.getTime() + bufferMin * 60_000),
    bookingStartsAt: start,
    partySize: 1,
  };
};

const query = (over: Partial<StayQuery> = {}): StayQuery => ({
  timezone: NY,
  checkIn: "2026-12-10",
  checkOut: "2026-12-13",
  guests: 2,
  now: at("2026-11-25", "12:00"),
  service: { id: "doble", resourceIds: ["r1", "r2", "big"], bufferAfterMin: 0 },
  resources: [r1, r2, big],
  exceptions: [],
  busy: [],
  policy: { minLeadTimeMin: 120, maxAdvanceDays: 365, maxPartySize: 4, checkInTime: "15:00", checkOutTime: "11:00" },
  ...over,
});

describe("noches e instantes", () => {
  it("cuenta noches por fecha de calendario, cruzando mes y año", () => {
    expect(stayNights("2026-12-10", "2026-12-13")).toBe(3);
    expect(stayNights("2026-01-30", "2026-02-02")).toBe(3);
    expect(stayNights("2026-12-30", "2027-01-02")).toBe(3);
    expect(stayNights("2028-02-28", "2028-03-01")).toBe(2); // bisiesto
    expect(stayNights("2026-12-10", "2026-12-10")).toBe(0);
    expect(stayNights("2026-12-10", "2026-12-09")).toBe(-1);
    expect(stayNights("2026-02-30", "2026-03-02")).toBeNaN();
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
  });

  it("noches en cambio de hora: Nueva York (otoño) y Santiago (primavera) cuentan por fecha", () => {
    // 2026-11-01 en Nueva York dura 25 h: las 2 noches no son un múltiplo de 24 h
    const ny = stayInstants(NY, "2026-10-31", "2026-11-02", "15:00", "11:00");
    expect(stayNights("2026-10-31", "2026-11-02")).toBe(2);
    expect(DateTime.fromJSDate(ny.start, { zone: NY }).toFormat("yyyy-MM-dd HH:mm")).toBe("2026-10-31 15:00");
    expect(DateTime.fromJSDate(ny.end, { zone: NY }).toFormat("yyyy-MM-dd HH:mm")).toBe("2026-11-02 11:00");
    expect((ny.end.getTime() - ny.start.getTime()) / 3_600_000).toBe(45); // 44 h de reloj + 1 h por el fin del horario de verano

    // 2026-09-06 en Santiago el reloj se adelanta una hora
    const cl = stayInstants(SCL, "2026-09-05", "2026-09-07", "15:00", "11:00");
    expect(stayNights("2026-09-05", "2026-09-07")).toBe(2);
    expect(DateTime.fromJSDate(cl.start, { zone: SCL }).toFormat("HH:mm")).toBe("15:00");
    expect(DateTime.fromJSDate(cl.end, { zone: SCL }).toFormat("yyyy-MM-dd HH:mm")).toBe("2026-09-07 11:00");
    expect((cl.end.getTime() - cl.start.getTime()) / 3_600_000).toBe(43);
  });

  it("la limpieza máxima es el hueco entre salida y entrada", () => {
    expect(maxBufferMinutes("15:00", "11:00")).toBe(240);
    expect(maxBufferMinutes("14:30", "12:00")).toBe(150);
    expect(maxBufferMinutes("11:00", "15:00")).toBe(0);
  });

  it("las estadías en las fechas del cambio de hora salen en las horas locales correctas", () => {
    for (const [zone, inn, out] of [
      [NY, "2026-10-31", "2026-11-02"],
      [SCL, "2026-09-05", "2026-09-07"],
    ] as const) {
      const r = findAvailableRooms(query({ timezone: zone, checkIn: inn, checkOut: out, now: at("2026-08-01", "12:00", zone) }));
      expect(r.stay?.nights).toBe(2);
      expect(DateTime.fromJSDate(r.stay!.start, { zone }).toFormat("HH:mm")).toBe("15:00");
      expect(DateTime.fromJSDate(r.stay!.end, { zone }).toFormat("HH:mm")).toBe("11:00");
    }
  });
});

describe("reglas de la estadía", () => {
  it("ofrece la habitación más ajustada primero y deja el resto de candidatas", () => {
    const r = findAvailableRooms(query());
    expect(r.reason).toBeUndefined();
    expect(r.stay!.resourceId).toBe("r1");
    expect(r.stay!.candidateResourceIds).toEqual(["r1", "r2", "big"]);
    // 3 huéspedes: solo la grande
    expect(findAvailableRooms(query({ guests: 3 })).stay!.candidateResourceIds).toEqual(["big"]);
  });

  it("rechaza fechas inválidas, invertidas o iguales", () => {
    for (const [checkIn, checkOut] of [
      ["2026-12-13", "2026-12-10"],
      ["2026-12-10", "2026-12-10"],
      ["2026-02-30", "2026-03-02"],
      ["diciembre", "2026-12-13"],
    ]) {
      expect(findAvailableRooms(query({ checkIn, checkOut })).reason).toBe("invalid_dates");
    }
  });

  it("noches mínimas y máximas del tipo de habitación, y tope de 60", () => {
    const service = { id: "doble", resourceIds: ["r1"], bufferAfterMin: 0, minNights: 2, maxNights: 4 };
    expect(findAvailableRooms(query({ service, checkOut: "2026-12-11" })).reason).toBe("min_nights");
    expect(findAvailableRooms(query({ service, checkOut: "2026-12-14" })).stay?.nights).toBe(4);
    expect(findAvailableRooms(query({ service, checkOut: "2026-12-15" })).reason).toBe("max_nights");
    expect(findAvailableRooms(query({ checkOut: "2027-02-08" })).stay?.nights).toBe(60);
    expect(findAvailableRooms(query({ checkOut: "2027-02-09" })).reason).toBe("max_nights");
  });

  it("ventana de reserva: anticipación mínima y días hacia adelante", () => {
    // entrada hoy a las 15:00 con 2 h de anticipación: hasta las 13:00 se puede
    const today = query({ checkIn: "2026-11-25", checkOut: "2026-11-26", now: at("2026-11-25", "13:00") });
    expect(findAvailableRooms(today).stay).toBeDefined();
    expect(findAvailableRooms({ ...today, now: at("2026-11-25", "13:30") }).reason).toBe("outside_booking_window");
    expect(findAvailableRooms(query({ checkIn: "2026-11-24", checkOut: "2026-11-26" })).reason).toBe("outside_booking_window");
    // maxAdvanceDays se cuenta en fechas de la zona del sitio (hoy es 25 de noviembre)
    const policy = { ...query().policy, maxAdvanceDays: 10 };
    expect(findAvailableRooms(query({ policy, checkIn: "2026-12-05", checkOut: "2026-12-06" })).stay).toBeDefined();
    expect(findAvailableRooms(query({ policy, checkIn: "2026-12-06", checkOut: "2026-12-07" })).reason).toBe("outside_booking_window");
  });

  it("huéspedes sobre el máximo del negocio o la capacidad de las habitaciones", () => {
    expect(findAvailableRooms(query({ guests: 5 })).reason).toBe("party_too_large"); // maxPartySize 4
    expect(findAvailableRooms(query({ guests: 3, resources: [r1, r2], service: { id: "d", resourceIds: ["r1", "r2"], bufferAfterMin: 0 } })).reason).toBe(
      "party_too_large",
    );
    expect(findAvailableRooms(query({ guests: 0 })).reason).toBe("party_too_large");
    expect(findAvailableRooms(query({ guests: 21, policy: { ...query().policy, maxPartySize: null } })).reason).toBe("party_too_large");
  });

  it("sin habitaciones activas del tipo", () => {
    expect(findAvailableRooms(query({ resources: [room("r1", 2, 1, { isActive: false })], service: { id: "d", resourceIds: ["r1"], bufferAfterMin: 0 } })).reason).toBe(
      "no_eligible_resources",
    );
    expect(findAvailableRooms(query({ service: { id: "d", resourceIds: [], bufferAfterMin: 0 } })).reason).toBe("no_eligible_resources");
  });
});

describe("ocupación", () => {
  it("una estadía que se solapa bloquea la habitación; las otras siguen libres", () => {
    const r = findAvailableRooms(query({ busy: [busy("r1", "2026-12-12", "2026-12-14")] }));
    expect(r.stay!.candidateResourceIds).toEqual(["r2", "big"]);
  });

  it("recambio el mismo día: salida 11:00 y entrada 15:00 en la misma habitación no chocan", () => {
    const before = busy("r1", "2026-12-08", "2026-12-10"); // sale el 10 a las 11:00
    const after = busy("r1", "2026-12-13", "2026-12-15"); // entra el 13 a las 15:00
    const r = findAvailableRooms(query({ resources: [r1], service: { id: "d", resourceIds: ["r1"], bufferAfterMin: 0 }, busy: [before, after] }));
    expect(r.stay!.resourceId).toBe("r1");
  });

  it("una limpieza más larga que el hueco bloquea la habitación", () => {
    const before = busy("r1", "2026-12-08", "2026-12-10", NY, 0);
    const one = { resources: [r1], busy: [before] };
    // 240 min de limpieza propia: de 11:00 a 15:00, justo cabe
    expect(findAvailableRooms(query({ ...one, service: { id: "d", resourceIds: ["r1"], bufferAfterMin: 0 } })).stay).toBeDefined();
    // la reserva que sigue (entra el 13 a las 15:00) con 241 min de limpieza propia no deja salir a las 11:00 + 241
    const next = busy("r1", "2026-12-13", "2026-12-15");
    const tight = query({ resources: [r1], busy: [next], service: { id: "d", resourceIds: ["r1"], bufferAfterMin: 241 } });
    expect(findAvailableRooms(tight).stay).toBeUndefined();
    expect(findAvailableRooms({ ...tight, service: { id: "d", resourceIds: ["r1"], bufferAfterMin: 240 } }).stay).toBeDefined();
    // la limpieza de la reserva anterior que llega más allá de las 15:00 también bloquea
    const dirty = busy("r1", "2026-12-08", "2026-12-10", NY, 241);
    expect(findAvailableRooms(query({ resources: [r1], busy: [dirty] })).stay).toBeUndefined();
  });

  it("cierres de una habitación o de todo el local", () => {
    const closeRoom = { resourceId: "r1", start: at("2026-12-11", "00:00"), end: at("2026-12-12", "00:00"), kind: "closed" as const };
    expect(findAvailableRooms(query({ exceptions: [closeRoom] })).stay!.candidateResourceIds).toEqual(["r2", "big"]);
    const closeAll = { resourceId: null, start: at("2026-12-11", "00:00"), end: at("2026-12-12", "00:00"), kind: "closed" as const };
    const r = findAvailableRooms(query({ exceptions: [closeAll] }));
    expect(r.stay).toBeUndefined();
    expect(r.reason).toBe("closed");
    // una apertura especial no abre nada: solo cuentan los cierres
    const open = { resourceId: null, start: at("2026-12-11", "00:00"), end: at("2026-12-12", "00:00"), kind: "open_override" as const };
    expect(findAvailableRooms(query({ exceptions: [open] })).stay).toBeDefined();
  });

  it("sin lugar: hasta 3 alternativas con las mismas noches en los próximos 7 días", () => {
    const all = ["r1", "r2", "big"].map((id) => busy(id, "2026-12-09", "2026-12-12"));
    const r = findAvailableRooms(query({ busy: all }));
    expect(r.stay).toBeUndefined();
    expect(r.reason).toBe("fully_booked");
    // 10→13 choca; 11→14 también (ocupado hasta el 12); la primera libre es entrar el 12 (recambio del mismo día)
    expect(r.alternatives).toEqual([
      { checkIn: "2026-12-12", checkOut: "2026-12-15", nights: 3 },
      { checkIn: "2026-12-13", checkOut: "2026-12-16", nights: 3 },
      { checkIn: "2026-12-14", checkOut: "2026-12-17", nights: 3 },
    ]);
  });

  it("las alternativas respetan la ventana y los límites, y no hay si no hay ninguna libre", () => {
    const wall = ["r1", "r2", "big"].map((id) => busy(id, "2026-12-01", "2027-01-01"));
    const r = findAvailableRooms(query({ busy: wall }));
    expect(r.reason).toBe("fully_booked");
    expect(r.alternatives).toEqual([]);
    // sin alternativas cuando el motivo no es la ocupación
    expect(findAvailableRooms(query({ guests: 5 })).alternatives).toEqual([]);
  });
});
