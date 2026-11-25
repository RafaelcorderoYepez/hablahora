import { describe, expect, it } from "vitest";
import {
  BOOKING_MODELS,
  BusinessTypeInput,
  Policies,
  RoomCreate,
  ServiceCreate,
  StayAvailabilityQuery,
  StayBookingCreate,
  StaysCalendarQuery,
  RoomPatch,
  validateDefaultsForModel,
  type BusinessTypeDefaults,
} from "../src/index.js";

const ID = "a0000000-0000-4000-8000-000000000001";
const label = { one: "Habitación", other: "Habitaciones" };
const staffLabel = { es: label, en: { one: "Room", other: "Rooms" } };

const stayDefaults = {
  stay: { checkInTime: "15:00", checkOutTime: "11:00" },
  policies: { slotIntervalMin: 15, minLeadTimeMin: 120, maxAdvanceDays: 365, cancelCutoffMin: 2880, autoConfirm: true, maxPartySize: 4 },
  chat: { palette: "pacifico" },
  roomTypes: [
    { name: "Doble", nameEn: "Double", capacity: 2, count: 4, roomPrefix: "Doble", pricePerNight: { CLP: 60000, USD: 9000 } },
  ],
};
const stayInput = (over: Record<string, unknown> = {}) => ({
  key: "hotel-x",
  nameEs: "Hotel",
  nameEn: "Hotel",
  bookingModel: "stay",
  staffLabel,
  defaults: stayDefaults,
  ...over,
});
const staffDefaults = {
  hours: { weekdays: [1, 2], start: "09:00", end: "18:00" },
  policies: stayDefaults.policies,
  chat: { palette: "pacifico" },
  services: [{ name: "Corte", nameEn: "Cut", description: "", descriptionEn: "", durationMin: 30, price: null }],
};

describe("rubro de alojamiento", () => {
  it("el modelo stay existe y el rubro válido pasa", () => {
    expect(BOOKING_MODELS).toContain("stay");
    const parsed = BusinessTypeInput.safeParse(stayInput());
    expect(parsed.success).toBe(true);
    // minNights y maxNights toman sus valores por defecto
    if (parsed.success) expect(parsed.data.defaults.roomTypes![0]).toMatchObject({ minNights: 1, maxNights: null });
  });

  it("cada modelo pide lo suyo y rechaza lo ajeno", () => {
    const paths = (r: ReturnType<typeof BusinessTypeInput.safeParse>) => (r.success ? [] : r.error.issues.map((i) => i.path.join(".")));
    // alojamiento con horario, servicios o mesas
    expect(paths(BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, hours: staffDefaults.hours } })))).toContain("defaults.hours");
    expect(paths(BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, services: staffDefaults.services } })))).toContain("defaults.services");
    expect(paths(BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, roomTypes: [] } })))).toContain("defaults.roomTypes");
    expect(paths(BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, stay: undefined } })))).toContain("defaults.stay");
    // profesionales sin horario o con habitaciones
    const staff = (defaults: unknown) => BusinessTypeInput.safeParse({ ...stayInput(), key: "x", bookingModel: "staff", defaults });
    expect(staff(staffDefaults).success).toBe(true);
    expect(paths(staff({ ...staffDefaults, hours: undefined }))).toContain("defaults.hours");
    expect(paths(staff({ ...staffDefaults, services: undefined }))).toContain("defaults.services");
    expect(paths(staff({ ...staffDefaults, roomTypes: stayDefaults.roomTypes }))).toContain("defaults.roomTypes");
    expect(paths(staff({ ...staffDefaults, stay: stayDefaults.stay }))).toContain("defaults.stay");
  });

  it("validateDefaultsForModel es el mismo chequeo para la entrada y para aplicar un rubro", () => {
    const d = stayDefaults as unknown as BusinessTypeDefaults;
    expect(validateDefaultsForModel("stay", d)).toEqual([]);
    expect(validateDefaultsForModel("staff", d).length).toBeGreaterThan(0);
    expect(validateDefaultsForModel("table", staffDefaults as unknown as BusinessTypeDefaults).map((i) => i.path[1])).toContain("tables");
  });

  it("horas de entrada y salida: salida antes que la entrada y nunca 00:00", () => {
    const withTimes = (stay: unknown) => BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, stay } })).success;
    expect(withTimes({ checkInTime: "15:00", checkOutTime: "11:00" })).toBe(true);
    expect(withTimes({ checkInTime: "11:00", checkOutTime: "15:00" })).toBe(false);
    expect(withTimes({ checkInTime: "15:00", checkOutTime: "15:00" })).toBe(false);
    expect(withTimes({ checkInTime: "00:00", checkOutTime: "00:00" })).toBe(false);
    expect(withTimes({ checkInTime: "15:00", checkOutTime: "00:00" })).toBe(false);
    expect(withTimes({ checkInTime: "25:00", checkOutTime: "11:00" })).toBe(false);
  });

  it("topes de habitaciones y noches", () => {
    const room = stayDefaults.roomTypes[0];
    const parse = (roomTypes: unknown[]) => BusinessTypeInput.safeParse(stayInput({ defaults: { ...stayDefaults, roomTypes } })).success;
    expect(parse([{ ...room, capacity: 21 }])).toBe(false);
    expect(parse([{ ...room, count: 51 }])).toBe(false);
    expect(parse([{ ...room, minNights: 0 }])).toBe(false);
    expect(parse([{ ...room, maxNights: 61 }])).toBe(false);
    expect(parse([{ ...room, minNights: 5, maxNights: 3 }])).toBe(false);
    expect(parse([{ ...room, pricePerNight: { CLP: -1, USD: 0 } }])).toBe(false);
    expect(parse([{ ...room, pricePerNight: null }])).toBe(true);
    // 5 tipos de 50 habitaciones: 250 > 200
    expect(parse(Array.from({ length: 5 }, (_, i) => ({ ...room, name: `T${i}`, count: 50 })))).toBe(false);
    expect(parse([{ ...room, extra: 1 }])).toBe(false); // estricto
  });
});

describe("políticas y servicios", () => {
  const policy = { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true, maxPartySize: null, pacingMaxCovers: null };

  it("las horas son opcionales (los otros modelos no las envían) pero se validan si vienen", () => {
    expect(Policies.safeParse(policy).success).toBe(true);
    expect(Policies.safeParse({ ...policy, checkInTime: "15:00", checkOutTime: "11:00" }).success).toBe(true);
    expect(Policies.safeParse({ ...policy, checkInTime: "11:00", checkOutTime: "15:00" }).success).toBe(false);
    expect(Policies.safeParse({ ...policy, checkInTime: "00:00" }).success).toBe(false);
    expect(Policies.safeParse({ ...policy, maxAdvanceDays: 730, cancelCutoffMin: 20_160 }).success).toBe(true);
    expect(Policies.safeParse({ ...policy, maxAdvanceDays: 731 }).success).toBe(false);
  });

  it("noches mínimas y máximas del servicio", () => {
    const svc = { name: "Doble", durationMin: 60, staffIds: [] };
    expect(ServiceCreate.safeParse(svc).success).toBe(true);
    expect(ServiceCreate.parse(svc)).toMatchObject({ minNights: null, maxNights: null });
    expect(ServiceCreate.safeParse({ ...svc, minNights: 2, maxNights: 5 }).success).toBe(true);
    expect(ServiceCreate.safeParse({ ...svc, minNights: 5, maxNights: 2 }).success).toBe(false);
    expect(ServiceCreate.safeParse({ ...svc, minNights: 0 }).success).toBe(false);
  });

  it("habitaciones", () => {
    expect(RoomCreate.safeParse({ name: "Doble 1", capacity: 2 }).success).toBe(true);
    expect(RoomCreate.safeParse({ name: "Doble 1", capacity: 0 }).success).toBe(false);
    expect(RoomCreate.safeParse({ name: "Doble 1", capacity: 21 }).success).toBe(false);
  });
});

describe("reservas de alojamiento", () => {
  const base = { serviceId: ID, checkIn: "2026-12-10", checkOut: "2026-12-13", guests: 2, customer: { name: "Ana", phone: "+56912345678" } };

  it("fechas, noches y huéspedes acotados", () => {
    expect(StayBookingCreate.safeParse(base).success).toBe(true);
    expect(StayBookingCreate.safeParse({ ...base, checkOut: "2026-12-10" }).success).toBe(false);
    expect(StayBookingCreate.safeParse({ ...base, checkOut: "2026-12-09" }).success).toBe(false);
    expect(StayBookingCreate.safeParse({ ...base, checkOut: "2027-02-08" }).success).toBe(true); // 60 noches
    expect(StayBookingCreate.safeParse({ ...base, checkOut: "2027-02-09" }).success).toBe(false); // 61
    expect(StayBookingCreate.safeParse({ ...base, checkIn: "2026-02-30" }).success).toBe(false);
    expect(StayBookingCreate.safeParse({ ...base, guests: 0 }).success).toBe(false);
    expect(StayBookingCreate.safeParse({ ...base, guests: 21 }).success).toBe(false);
    expect(StayBookingCreate.safeParse({ ...base, totalPrice: 1 }).success).toBe(false); // el total no viene del cliente
  });

  it("consulta de disponibilidad: los huéspedes llegan como texto", () => {
    const q = { serviceId: ID, checkIn: "2026-12-10", checkOut: "2026-12-13", guests: "3" };
    expect(StayAvailabilityQuery.parse(q).guests).toBe(3);
    expect(StayAvailabilityQuery.parse({ ...q, guests: undefined }).guests).toBe(1);
    expect(StayAvailabilityQuery.safeParse({ ...q, guests: "99" }).success).toBe(false);
  });
});

describe("calendario de estadías y habitaciones", () => {
  it("la ventana del calendario es de hasta 62 días, estricta y con fechas reales", () => {
    const ok = StaysCalendarQuery.safeParse({ from: "2026-12-01", to: "2027-02-01" });
    expect(ok.success).toBe(true);
    expect(StaysCalendarQuery.safeParse({ from: "2026-12-01", to: "2027-02-02" }).success).toBe(false);
    expect(StaysCalendarQuery.safeParse({ from: "2026-12-02", to: "2026-12-01" }).success).toBe(false);
    expect(StaysCalendarQuery.safeParse({ from: "2026-12-01", to: "2026-12-01" }).success).toBe(true);
    expect(StaysCalendarQuery.safeParse({ from: "2026-02-30", to: "2026-03-01" }).success).toBe(false);
    expect(StaysCalendarQuery.safeParse({ from: "2026-12-01", to: "2026-12-02", extra: 1 }).success).toBe(false);
    expect(StaysCalendarQuery.safeParse({ from: "2026-12-01", to: "2026-12-02", locationId: "no" }).success).toBe(false);
  });

  it("la capacidad de una habitación va de 1 a 20 y el parche no admite campos de otro modelo", () => {
    expect(RoomPatch.safeParse({ capacity: 20 }).success).toBe(true);
    expect(RoomPatch.safeParse({ capacity: 21 }).success).toBe(false);
    expect(RoomPatch.safeParse({ capacityMax: 4 }).success).toBe(false);
    expect(StayAvailabilityQuery.safeParse({ serviceId: ID, checkIn: "2026-12-10", checkOut: "2026-12-12", roomId: ID }).success).toBe(true);
  });
});
