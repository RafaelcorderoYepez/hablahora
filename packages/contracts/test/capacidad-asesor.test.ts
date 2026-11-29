import { describe, expect, it } from "vitest";
import { BusinessTypeInput, StaffCreate, StaffPatch, validateDefaultsForModel } from "../src/index.js";

const policies = { slotIntervalMin: 15 as const, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 120, autoConfirm: true };
const staffDefaults = {
  hours: { weekdays: [1, 2], start: "09:00", end: "18:00" },
  policies,
  chat: { palette: "pacifico" as const },
  services: [{ name: "Visita", nameEn: "Visit", description: "", descriptionEn: "", durationMin: 30, price: null }],
};
const label = { one: "Asesor", other: "Asesores" };
const input = (model: string, defaults: object) => ({
  key: "auto-x", nameEs: "Auto", nameEn: "Auto", bookingModel: model, staffLabel: { es: label, en: label }, defaults,
});
const paths = (r: ReturnType<typeof BusinessTypeInput.safeParse>) => (r.success ? [] : r.error.issues.map((i) => i.path.join(".")));

describe("capacidad por profesional", () => {
  it("el rubro con profesionales acepta staffCapacityMax de 1 a 20", () => {
    for (const n of [1, 4, 20]) expect(BusinessTypeInput.safeParse(input("staff", { ...staffDefaults, staffCapacityMax: n })).success).toBe(true);
    for (const n of [0, 21, 2.5, "4"]) {
      expect(paths(BusinessTypeInput.safeParse(input("staff", { ...staffDefaults, staffCapacityMax: n })))).toContain("defaults.staffCapacityMax");
    }
    // opcional
    expect(BusinessTypeInput.safeParse(input("staff", staffDefaults)).success).toBe(true);
  });

  it("solo vale para el modelo con profesionales", () => {
    const d = { ...staffDefaults, staffCapacityMax: 4 };
    expect(validateDefaultsForModel("staff", d)).toEqual([]);
    expect(validateDefaultsForModel("table", { ...d, tables: [{ name: "M", capacityMin: 1, capacityMax: 2 }] }).map((i) => i.path.join("."))).toContain("defaults.staffCapacityMax");
    const stay = { policies, chat: staffDefaults.chat, stay: { checkInTime: "15:00", checkOutTime: "11:00" }, staffCapacityMax: 4,
      roomTypes: [{ name: "Doble", nameEn: "Double", capacity: 2, count: 1, roomPrefix: "D", pricePerNight: null, minNights: 1, maxNights: null }] };
    expect(validateDefaultsForModel("stay", stay).map((i) => i.path.join("."))).toContain("defaults.staffCapacityMax");
  });

  it("crear y editar un profesional: personas por cita de 1 a 20, 1 por defecto", () => {
    expect(StaffCreate.parse({ name: "Ana" }).capacityMax).toBe(1);
    expect(StaffCreate.safeParse({ name: "Ana", capacityMax: 4 }).success).toBe(true);
    for (const n of [0, 21, 1.5]) {
      expect(StaffCreate.safeParse({ name: "Ana", capacityMax: n }).success).toBe(false);
      expect(StaffPatch.safeParse({ capacityMax: n }).success).toBe(false);
    }
    expect(StaffPatch.safeParse({ capacityMax: 6 }).success).toBe(true);
    expect(StaffPatch.safeParse({}).success).toBe(true);
    // el mínimo no se puede cambiar
    expect(StaffPatch.safeParse({ capacityMin: 2 }).success).toBe(false);
  });
});
