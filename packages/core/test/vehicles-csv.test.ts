import { describe, expect, it } from "vitest";
import { MAX_CSV_BYTES, MAX_CSV_CELL, MAX_CSV_ROWS, photoUrlProblem, VehicleInput, VehiclePatch, VehicleSearchInput, VEHICLE_TRANSITIONS } from "@hablahora/contracts";
import {
  buildCsv,
  CsvError,
  mapHeader,
  parseBodyType,
  parseCondition,
  parseCsv,
  parseCsvInt,
  parseCsvYear,
  parseCsvMoney,
  parseFuel,
  parseTransmission,
  protectCell,
  stemTerm,
  textSearchTerms,
} from "../src/vehicles/csv.js";

const fails = (fn: () => unknown, reason: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CsvError);
    expect((e as CsvError).reason).toBe(reason);
    return;
  }
  throw new Error("no falló");
};

describe("parseCsv", () => {
  it("lee comas y punto y coma, con BOM", () => {
    expect(parseCsv("a,b\n1,2\n").rows).toEqual([["a", "b"], ["1", "2"]]);
    const p = parseCsv("﻿a;b\r\n1;2\r\n");
    expect(p.delimiter).toBe(";");
    expect(p.rows).toEqual([["a", "b"], ["1", "2"]]);
  });
  it("comillas, comillas escapadas y saltos de línea dentro de una celda", () => {
    const p = parseCsv('a;b\n"x ""y"" ; z";"l1\nl2"\n');
    expect(p.rows[1]).toEqual(['x "y" ; z', "l1\nl2"]);
  });
  it("salta líneas en blanco pero conserva el número de fila", () => {
    const p = parseCsv("a,b\n\n1,2\n");
    expect(p.rowNumbers).toEqual([1, 3]);
  });
  it("detecta el separador solo en la primera fila fuera de comillas", () => {
    expect(parseCsv('"a,b,c";d\n1;2').delimiter).toBe(";");
  });
  it("límites: bytes, filas, celda, comillas sin cerrar, binario, vacío", () => {
    fails(() => parseCsv("a".repeat(MAX_CSV_BYTES + 1)), "csv_too_large");
    fails(() => parseCsv("a\n" + "x\n".repeat(MAX_CSV_ROWS + 1)), "csv_too_many_rows");
    expect(parseCsv("a\n" + "x\n".repeat(MAX_CSV_ROWS)).rows).toHaveLength(MAX_CSV_ROWS + 1);
    fails(() => parseCsv("a\n" + "x".repeat(MAX_CSV_CELL + 1)), "csv_invalid");
    fails(() => parseCsv('a\n"sin cerrar'), "csv_invalid");
    fails(() => parseCsv("a,b\n\u0000\u0001\u0002"), "csv_invalid");
    fails(() => parseCsv(""), "csv_invalid");
    fails(() => parseCsv("a," .repeat(70)), "csv_invalid");
  });
});

describe("mapHeader", () => {
  it("reconoce alias en español e inglés, con acentos y mayúsculas", () => {
    const h = mapHeader(["Código", "MARCA", "Modelo", "Año", "Condición", "Carrocería", "Km", "Precio", "Nota precio", "Sucursal", "Raro"]);
    expect(h.columns).toEqual(["stockCode", "brand", "model", "year", "condition", "bodyType", "mileageKm", "price", "priceNote", "site", null]);
    expect(h.ignored).toEqual(["Raro"]);
    expect(mapHeader(["stock_code", "brand", "year", "condition", "fuel", "transmission", "mileage", "photos", "description_en"]).columns[0]).toBe("stockCode");
  });
  it("falta el código o hay columnas repetidas", () => {
    fails(() => mapHeader(["marca", "modelo"]), "csv_invalid");
    fails(() => mapHeader(["codigo", "marca", "brand"]), "csv_invalid");
  });
});

describe("valores", () => {
  it("dinero CLP", () => {
    for (const s of ["12990000", "12.990.000", "12,990,000", "$12.990.000", "$ 12 990 000", "12.990.000,00", "12990000.00"]) expect(parseCsvMoney(s, "CLP"), s).toBe(12990000);
    expect(parseCsvMoney("", "CLP")).toBeNull();
    for (const s of ["abc", "12.99", "-5", "1e6", "12.990.00"]) expect(parseCsvMoney(s, "CLP"), s).toBeUndefined();
  });
  it("dinero USD en centavos", () => {
    expect(parseCsvMoney("18500", "USD")).toBe(1850000);
    expect(parseCsvMoney("18,500.50", "USD")).toBe(1850050);
    expect(parseCsvMoney("18.500,5", "USD")).toBe(1850050);
    expect(parseCsvMoney("$18.50", "USD")).toBe(1850);
    expect(parseCsvMoney("12,50", "USD")).toBe(1250);
    expect(parseCsvMoney("x", "USD")).toBeUndefined();
  });
  it("enteros y tipos", () => {
    expect(parseCsvInt("45.000")).toBe(45000);
    expect(parseCsvInt("45,000 km")).toBe(45000);
    expect(parseCsvInt("45000")).toBe(45000);
    expect(parseCsvInt("4,5")).toBeUndefined();
    expect(parseCsvInt("-3")).toBeUndefined();
    expect(parseCsvYear("2021")).toBe(2021);
    expect(parseCsvYear(" 2021 ")).toBe(2021);
    expect(parseCsvYear("2.021")).toBeUndefined();
    expect(parseCsvYear("2,021")).toBeUndefined();
    expect(parseCsvYear("21")).toBeUndefined();
    expect(parseCondition("Nueva")).toBe("new");
    expect(parseCondition("USADO")).toBe("used");
    expect(parseCondition("Seminuevo")).toBe("used");
    expect(parseCondition("roto")).toBeUndefined();
    expect(parseBodyType("Camioneta")).toBe("pickup");
    expect(parseBodyType("Sedán")).toBe("sedan");
    expect(parseBodyType("station wagon")).toBe("wagon");
    expect(parseFuel("Bencina")).toBe("gasoline");
    expect(parseFuel("Diésel")).toBe("diesel");
    expect(parseFuel("electric")).toBe("electric");
    expect(parseTransmission("Automática")).toBe("automatic");
    expect(parseTransmission("mecánica")).toBe("manual");
  });
});

describe("escritura", () => {
  it("protege fórmulas y cita lo que hace falta", () => {
    for (const s of ["=1+1", "+1", "-1", "@x", "\tx", "\rx"]) expect(protectCell(s)).toBe(`'${s}`);
    expect(protectCell("normal")).toBe("normal");
    const csv = buildCsv(["a", "b"], [["=cmd", 'x;"y"'], ["l1\nl2", " pad"]]);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toContain("'=cmd");
    expect(csv).toContain('"x;""y"""');
    expect(csv).toContain('"l1\nl2"');
    expect(csv).toContain('" pad"');
  });
});

describe("búsqueda de texto", () => {
  it("raíces laxas y palabras vacías", () => {
    expect(stemTerm("usada")).toBe("usad");
    expect(stemTerm("camionetas")).toBe("camionet");
    expect(stemTerm("kia")).toBe("kia");
    expect(textSearchTerms(["una", "suv", "usada", "de", "usado"])).toEqual(["suv", "usad"]);
  });
});

describe("contratos", () => {
  const base = { stockCode: "A-1", brand: "Toyota", model: "Corolla", year: 2020, condition: "used", bodyType: "sedan", fuel: "gasoline", transmission: "manual", mileageKm: 1000 };
  it("fotos: solo https públicas", () => {
    expect(photoUrlProblem("https://cdn.ejemplo.cl/a.jpg?x=1")).toBeNull();
    for (const u of ["javascript:alert(1)", "http://x.cl/a.jpg", "https://user:pw@x.cl/a", "https://localhost/a", "https://127.0.0.1/a", "https://[::1]/a", "https://intranet/a", "https://x.cl/" + "a".repeat(500), "https://x.cl/a b", "ftp://x.cl/a", "data:image/png;base64,AAAA", "https://x.local/a"]) {
      expect(photoUrlProblem(u), u).not.toBeNull();
    }
    expect(VehicleInput.safeParse({ ...base, photos: Array(11).fill("https://x.cl/a.jpg") }).success).toBe(false);
  });
  it("límites y enums", () => {
    expect(VehicleInput.safeParse(base).success).toBe(true);
    const bad = (o: object) => expect(VehicleInput.safeParse({ ...base, ...o }).success, JSON.stringify(o)).toBe(false);
    bad({ year: 1949 }); bad({ year: 2101 }); bad({ year: 2020.5 }); bad({ condition: "roto" }); bad({ bodyType: "tanque" });
    bad({ fuel: "agua" }); bad({ transmission: "x" }); bad({ mileageKm: -1 }); bad({ mileageKm: null }); bad({ price: -1 });
    bad({ price: 2_000_000_001 }); bad({ price: 1.5 }); bad({ brand: "" }); bad({ brand: "x".repeat(61) }); bad({ model: "x".repeat(61) });
    bad({ version: "x".repeat(81) }); bad({ color: "x".repeat(41) }); bad({ priceNote: "x".repeat(81) }); bad({ description: "x".repeat(1001) });
    bad({ stockCode: "" }); bad({ stockCode: "x".repeat(41) }); bad({ stockCode: "a;b" }); bad({ extra: 1 }); bad({ brand: "a\nb" });
    expect(VehicleInput.safeParse({ ...base, condition: "new", mileageKm: null }).success).toBe(true);
    expect(VehiclePatch.safeParse({ price: 5 }).success).toBe(true);
    expect(VehiclePatch.safeParse({ nope: 5 }).success).toBe(false);
    expect(VehicleSearchInput.parse({}).limit).toBe(5);
    expect(VehicleSearchInput.safeParse({ limit: 9 }).success).toBe(false);
    expect(VehicleSearchInput.safeParse({ minPrice: 10, maxPrice: 5 }).success).toBe(false);
  });
  it("transiciones", () => {
    expect(VEHICLE_TRANSITIONS.available).toContain("reserved");
    expect(VEHICLE_TRANSITIONS.hidden).toEqual(["available"]);
    for (const [from, tos] of Object.entries(VEHICLE_TRANSITIONS)) expect(tos).not.toContain(from);
  });
});
