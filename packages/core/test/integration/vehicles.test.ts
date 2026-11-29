import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CSV_ROWS, MAX_VEHICLES_PER_TENANT, VEHICLE_TRANSITIONS, VEHICLE_STATUSES, BusinessTypeInput, PlatformModules, type VehicleInput } from "@hablahora/contracts";
import { BookingService, createBusinessRecords, MerchantError, platform, VehicleService, withPlatformWrite } from "../../src/index.js";
import { CsvError } from "../../src/vehicles/index.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/** Inventario de vehículos contra Postgres real con el rol sin BYPASSRLS; todo se filtra por negocio. */

let admin: pg.Pool;
let app: pg.Pool;
let now = new Date("2026-11-26T15:00:00Z");
let svc: VehicleService;
interface Biz { tenantId: string; locationId: string; location2?: string }
let A: Biz; // Santiago + segunda sucursal, CLP
let B: Biz;
let S: Biz; // un solo sitio
let U: Biz; // dólares
const tenants: string[] = [];
const typeKeys: string[] = [];
const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

async function newBusiness(opts: { key?: string; country?: "CL" | "US"; second?: boolean; vehicles?: boolean; enabled?: boolean } = {}): Promise<Biz> {
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = $1", [opts.key ?? "automotora"]);
  const r = await createBusinessRecords(admin, {
    name: "Autos", country: opts.country ?? "CL", timezone: "America/Santiago", locale: "es",
    slug: `autos-${randomUUID().slice(0, 8)}`, organizationId: randomUUID(), businessTypeId: typeId,
  });
  tenants.push(r.tenantId);
  let location2: string | undefined;
  if (opts.second) {
    location2 = (await q("INSERT INTO locations (tenant_id, name, timezone, web_chat_slug) VALUES ($1, 'Sucursal Norte', 'America/Santiago', $2) RETURNING id", [r.tenantId, `n-${randomUUID().slice(0, 8)}`]))[0].id;
  }
  if (opts.vehicles !== false) await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [r.tenantId]);
  if (opts.enabled !== false) await svc.updateSettings(r.tenantId, { enabled: true });
  return { tenantId: r.tenantId, locationId: r.locationId, location2 };
}

const base = (o: Partial<VehicleInput> = {}): VehicleInput => ({
  stockCode: `S-${randomUUID().slice(0, 8)}`, brand: "Toyota", model: "Corolla", year: 2020, condition: "used", bodyType: "sedan",
  fuel: "gasoline", transmission: "automatic", mileageKm: 40000, price: 12_000_000, ...o,
});
const reason = (e: unknown) => (e as MerchantError).reason;
const rejects = async (p: Promise<unknown>, r: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e, "debía fallar").toBeInstanceOf(MerchantError);
  expect(reason(e)).toBe(r);
};
const search = async (b: Biz, input: object = {}) => {
  const r = await svc.search(b.tenantId, input);
  if (!r.ok) throw new Error(r.reason);
  return r;
};
const codes = (r: { vehicles: { stockCode: string }[] }) => r.vehicles.map((v) => v.stockCode);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL });
  svc = new VehicleService({ db: app, clock: () => now });
  A = await newBusiness({ second: true });
  B = await newBusiness();
  S = await newBusiness();
  U = await newBusiness({ country: "US" });
});

afterAll(async () => {
  for (const id of tenants) {
    for (const t of ["vehicles", "vehicle_settings", "service_resources", "services", "booking_policies", "availability_rules", "resources"]) {
      await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM locations WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  for (const key of typeKeys) await admin.query("DELETE FROM business_types WHERE key = $1", [key]);
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  now = new Date("2026-11-26T15:00:00Z");
  for (const b of [A, B, S, U]) await admin.query("DELETE FROM vehicles WHERE tenant_id = $1", [b.tenantId]);
});

describe("rubro y módulo", () => {
  it("el rubro automotora trae reservas y vehículos, y crea el negocio con sus servicios", async () => {
    const [t] = await q("SELECT modules, booking_model FROM business_types WHERE key = 'automotora'");
    expect(t).toEqual({ modules: ["booking", "vehicles"], booking_model: "staff" });
    const biz = await newBusiness({ vehicles: false, enabled: false });
    expect((await q("SELECT modules FROM tenants WHERE id = $1", [biz.tenantId]))[0].modules).toEqual(["booking", "vehicles"]);
    const services = await q("SELECT name, name_en, duration_min, price FROM services WHERE tenant_id = $1 ORDER BY name", [biz.tenantId]);
    expect(services).toEqual([
      { name: "Prueba de manejo", name_en: "Test drive", duration_min: 60, price: null },
      { name: "Visita con un asesor", name_en: "Visit with an advisor", duration_min: 45, price: null },
    ]);
    expect((await q("SELECT count(*)::int AS n FROM resources WHERE tenant_id = $1 AND kind = 'staff'", [biz.tenantId]))[0].n).toBe(1);
    expect((await q("SELECT count(*)::int AS n FROM availability_rules WHERE tenant_id = $1", [biz.tenantId]))[0].n).toBe(6);
    const type = (await platform.listBusinessTypes(admin)).find((x) => x.key === "automotora")!;
    expect(type.agentInstructionsEs).toMatch(/financiamiento/);
    expect(type.agentInstructionsEn).toMatch(/financing/);
  });

  it("el asesor del rubro automotora atiende grupos (capacidad 4); un rubro sin capacidad queda en 1", async () => {
    const biz = await newBusiness({ vehicles: false, enabled: false });
    const [r] = await q("SELECT capacity_min, capacity_max FROM resources WHERE tenant_id = $1 AND kind = 'staff'", [biz.tenantId]);
    expect(r).toEqual({ capacity_min: 1, capacity_max: 4 });
    const [{ defaults }] = await q("SELECT defaults FROM business_types WHERE key = 'automotora'");
    expect(defaults.staffCapacityMax).toBe(4);
    // un rubro con profesionales que no define capacidad sigue creando asesores de a uno
    const salon = await q("SELECT id FROM business_types WHERE booking_model = 'staff' AND NOT (defaults ? 'staffCapacityMax') LIMIT 1");
    const other = await createBusinessRecords(admin, {
      name: "Sin cap", country: "CL", timezone: "America/Santiago", locale: "es",
      slug: `sc-${randomUUID().slice(0, 8)}`, organizationId: randomUUID(), businessTypeId: salon[0].id,
    });
    tenants.push(other.tenantId);
    expect((await q("SELECT capacity_max FROM resources WHERE tenant_id = $1 AND kind = 'staff'", [other.tenantId]))[0].capacity_max).toBe(1);
  });

  it("con capacidad 4 una pareja ve horarios para la visita; con capacidad 1 el motor responde party_too_large", async () => {
    const biz = await newBusiness({ vehicles: false, enabled: false });
    const bookings = new BookingService(app, () => now);
    const [{ id: serviceId }] = await q("SELECT id FROM services WHERE tenant_id = $1 AND name = 'Visita con un asesor'", [biz.tenantId]);
    const ctx = { tenantId: biz.tenantId, locationId: biz.locationId, verifiedPhone: "+56911112222", channel: "whatsapp" as const };
    const date = "2026-11-27";
    const withGroup = await bookings.checkAvailability(ctx, { serviceId, date, partySize: 2 });
    expect(withGroup.slots.length).toBeGreaterThan(0);
    await admin.query("UPDATE resources SET capacity_max = 1 WHERE tenant_id = $1 AND kind = 'staff'", [biz.tenantId]);
    expect(await bookings.checkAvailability(ctx, { serviceId, date, partySize: 2 })).toMatchObject({ slots: [], reason: "party_too_large" });
  });

  it("la plataforma acepta 'vehicles' en rubros y negocios; la base lo exige", async () => {
    expect(PlatformModules.safeParse(["booking", "vehicles"]).success).toBe(true);
    expect(PlatformModules.safeParse(["booking", "orders", "vehicles"]).success).toBe(true);
    expect(PlatformModules.safeParse(["vehicles"]).success).toBe(false);
    const base = (await platform.listBusinessTypes(admin)).find((t) => t.key === "automotora")!;
    const key = `veh-${randomUUID().slice(0, 8)}`;
    typeKeys.push(key);
    const { id: _id, businesses: _n, ...editable } = base;
    const saved = await platform.saveBusinessType(app, null, BusinessTypeInput.parse({ ...editable, key, modules: ["booking", "orders", "vehicles"] }));
    expect(saved.modules).toEqual(["booking", "orders", "vehicles"]);
    await expect(withPlatformWrite(app, (tx) => tx.query("UPDATE business_types SET modules = '{booking,autos}' WHERE key = $1", [key]))).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE tenants SET modules = '{booking,autos}' WHERE id = $1", [S.tenantId])).rejects.toMatchObject({ code: "23514" });
    await admin.query("UPDATE tenants SET modules = '{booking,orders,vehicles}' WHERE id = $1", [S.tenantId]);
    await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [S.tenantId]);
  });

  it("sin el módulo no se escribe; sin el ajuste el agente no ve nada", async () => {
    const off = await newBusiness({ vehicles: false, enabled: false });
    await admin.query("UPDATE tenants SET modules = '{booking}' WHERE id = $1", [off.tenantId]);
    await rejects(svc.create(off.tenantId, base()), "vehicles_disabled");
    await rejects(svc.updateSettings(off.tenantId, { enabled: true }), "vehicles_disabled");
    await rejects(svc.applyCsv(off.tenantId, "codigo\nX"), "vehicles_disabled");
    expect((await svc.getSettings(off.tenantId)).moduleEnabled).toBe(false);
    expect(await svc.list(off.tenantId)).toEqual({ vehicles: [], total: 0 });
    expect(await svc.search(off.tenantId, {})).toEqual({ ok: false, reason: "vehicles_disabled" });
    expect(await svc.availability(off.tenantId)).toEqual({ available: false, reason: "vehicles_disabled" });
    // módulo encendido pero ajuste apagado
    await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [off.tenantId]);
    const v = await svc.create(off.tenantId, base());
    expect(await svc.search(off.tenantId, {})).toEqual({ ok: false, reason: "vehicles_disabled" });
    expect(await svc.getByStockCode(off.tenantId, v.stockCode)).toEqual({ ok: false, reason: "vehicles_disabled" });
    expect((await svc.getSettings(off.tenantId)).settings).toEqual({ enabled: false, showPrices: true, priceDisclaimerEs: null, priceDisclaimerEn: null });
    await svc.updateSettings(off.tenantId, { enabled: true });
    expect(await svc.availability(off.tenantId)).toEqual({ available: true });
    // el stock no cuenta: sin unidades disponibles igual se ofrece (el prompt no cambia a mitad de una conversación)
    await svc.changeStatus(off.tenantId, v.id, "hidden");
    expect(await svc.availability(off.tenantId)).toEqual({ available: true });
    const empty = await svc.search(off.tenantId, {});
    expect(empty).toMatchObject({ ok: true, total: 0, vehicles: [] });
  });

  it("ajustes: validación y avisos", async () => {
    const s = await svc.updateSettings(S.tenantId, { showPrices: false, priceDisclaimerEs: "  Precio referencial  ", priceDisclaimerEn: "" });
    expect(s).toEqual({ enabled: true, showPrices: false, priceDisclaimerEs: "Precio referencial", priceDisclaimerEn: null });
    await rejects(svc.updateSettings(S.tenantId, { priceDisclaimerEs: "x".repeat(401) }), "vehicle_invalid");
    await rejects(svc.updateSettings(S.tenantId, { otro: 1 }), "vehicle_invalid");
    await svc.updateSettings(S.tenantId, { showPrices: true, priceDisclaimerEs: null });
  });
});

describe("aislamiento (RLS)", () => {
  it("otro negocio no ve ni toca el inventario", async () => {
    const v = await svc.create(A.tenantId, base({ locationId: A.locationId }));
    expect((await svc.list(B.tenantId)).total).toBe(0);
    await rejects(svc.get(B.tenantId, v.id), "vehicle_not_found");
    await rejects(svc.update(B.tenantId, v.id, { price: 1 }), "vehicle_not_found");
    await rejects(svc.changeStatus(B.tenantId, v.id, "hidden"), "vehicle_not_found");
    await rejects(svc.remove(B.tenantId, v.id), "vehicle_not_found");
    expect((await search(B)).total).toBe(0);
    expect(await svc.getByStockCode(B.tenantId, v.stockCode)).toEqual({ ok: false, reason: "vehicle_not_found" });
    // un sitio ajeno no sirve para una unidad
    await rejects(svc.create(B.tenantId, base({ locationId: A.locationId })), "location_not_found");
    expect(await svc.exportCsv(B.tenantId)).not.toContain(v.stockCode);
    // el mismo código en dos negocios convive
    await svc.create(B.tenantId, base({ stockCode: v.stockCode }));
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [B.tenantId]);
      expect((await c.query("SELECT 1 FROM vehicles WHERE tenant_id = $1", [A.tenantId])).rowCount).toBe(0);
      await expect(c.query("INSERT INTO vehicle_settings (tenant_id) VALUES ($1)", [A.tenantId])).rejects.toMatchObject({ code: "42501" });
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});

describe("altas y cambios", () => {
  it("crea con sucursal por defecto cuando hay una sola y la exige cuando hay varias", async () => {
    const v = await svc.create(S.tenantId, base({ stockCode: "x-1", version: "  XLi  ", color: "", description: "Único dueño\r\nImpecable" }));
    expect(v).toMatchObject({ stockCode: "x-1", site: { id: S.locationId }, version: "XLi", color: null, status: "available", soldAt: null, photos: [], description: "Único dueño\nImpecable" });
    await rejects(svc.create(A.tenantId, base()), "vehicle_invalid");
    const w = await svc.create(A.tenantId, base({ locationId: A.location2 }));
    expect(w.site.name).toBe("Sucursal Norte");
  });

  it("valida cada límite y cada enum", async () => {
    const bad = (o: object) => rejects(svc.create(S.tenantId, base(o as never)), "vehicle_invalid");
    await bad({ year: 1949 }); await bad({ year: 2101 }); await bad({ condition: "x" }); await bad({ bodyType: "x" });
    await bad({ fuel: "x" }); await bad({ transmission: "x" }); await bad({ mileageKm: -5 }); await bad({ mileageKm: null });
    await bad({ price: -1 }); await bad({ price: 2_000_000_001 }); await bad({ brand: "x".repeat(61) }); await bad({ stockCode: "x".repeat(41) });
    await bad({ description: "x".repeat(1001) }); await bad({ priceNote: "x".repeat(81) }); await bad({ version: "x".repeat(81) });
    await bad({ photos: Array(11).fill("https://x.cl/a.jpg") }); await bad({ foo: 1 });
    expect((await svc.create(S.tenantId, base({ condition: "new", mileageKm: null, price: null }))).price).toBeNull();
    expect((await svc.create(S.tenantId, base({ price: 0 }))).price).toBe(0);
    expect((await svc.create(S.tenantId, base({ year: 2100 }))).year).toBe(2100);
    expect((await svc.create(S.tenantId, base({ photos: Array(10).fill("https://x.cl/a.jpg") }))).photos).toHaveLength(10);
  });

  it("fotos: solo https; nada de javascript:, http:, usuario ni enlaces enormes", async () => {
    for (const u of ["javascript:alert(1)", "http://x.cl/a.jpg", "https://u:p@x.cl/a.jpg", "https://localhost/a.jpg", "https://10.0.0.1/a.jpg", "data:text/html,hi", "https://x.cl/" + "a".repeat(500)]) {
      await rejects(svc.create(S.tenantId, base({ photos: [u] })), "vehicle_invalid");
    }
    const ok = await svc.create(S.tenantId, base({ photos: ["https://cdn.x.cl/1.jpg", "HTTPS://cdn.x.cl/2.jpg"] }));
    await rejects(svc.update(S.tenantId, ok.id, { photos: ["http://x.cl/a.jpg"] }), "vehicle_invalid");
    expect((await svc.get(S.tenantId, ok.id)).photos).toHaveLength(2);
  });

  it("código de stock único por negocio, sin distinguir mayúsculas", async () => {
    await svc.create(S.tenantId, base({ stockCode: "AB-1" }));
    await rejects(svc.create(S.tenantId, base({ stockCode: "AB-1" })), "vehicle_duplicate_stock");
    await rejects(svc.create(S.tenantId, base({ stockCode: "ab-1" })), "vehicle_duplicate_stock");
    const other = await svc.create(S.tenantId, base({ stockCode: "AB-2" }));
    await rejects(svc.update(S.tenantId, other.id, { stockCode: "ab-1" }), "vehicle_duplicate_stock");
    expect((await svc.update(S.tenantId, other.id, { stockCode: "AB-2" })).stockCode).toBe("AB-2");
  });

  it("cambios parciales validan el resultado completo y mantienen la búsqueda al día", async () => {
    const v = await svc.create(S.tenantId, base({ brand: "Mazda", model: "CX-5", color: "Rojo" }));
    expect((await search(S, { query: "rojo" })).total).toBe(1);
    const u = await svc.update(S.tenantId, v.id, { color: "Azul", price: null, priceNote: "consultar", description: "Techo solar" });
    expect(u).toMatchObject({ color: "Azul", price: null, priceNote: "consultar" });
    expect((await search(S, { query: "rojo" })).total).toBe(0);
    expect((await search(S, { query: "techo solar" })).total).toBe(1);
    // un usado sin kilometraje no se puede dejar
    await rejects(svc.update(S.tenantId, v.id, { mileageKm: null }), "vehicle_invalid");
    // pasarlo a nuevo sí
    expect((await svc.update(S.tenantId, v.id, { condition: "new", mileageKm: null })).mileageKm).toBeNull();
    await rejects(svc.update(S.tenantId, v.id, { price: -3 }), "vehicle_invalid");
    await rejects(svc.update(S.tenantId, randomUUID(), { price: 3 }), "vehicle_not_found");
    await rejects(svc.update(S.tenantId, "no-es-uuid", { price: 3 }), "vehicle_not_found");
    // cambiar de sitio
    const w = await svc.update(A.tenantId, (await svc.create(A.tenantId, base({ locationId: A.locationId }))).id, { locationId: A.location2 });
    expect(w.site.id).toBe(A.location2);
  });

  it("estados: transiciones válidas e inválidas, fecha de venta y baja", async () => {
    const v = await svc.create(S.tenantId, base());
    for (const from of VEHICLE_STATUSES) {
      for (const to of VEHICLE_STATUSES) {
        const row = await svc.create(S.tenantId, base());
        // llevar la unidad al estado de partida por un camino válido
        const path: Record<string, string[]> = { available: [], reserved: ["reserved"], sold: ["sold"], hidden: ["hidden"] };
        for (const s of path[from]) await svc.changeStatus(S.tenantId, row.id, s);
        const allowed = (VEHICLE_TRANSITIONS[from] as readonly string[]).includes(to);
        if (allowed) {
          const r = await svc.changeStatus(S.tenantId, row.id, to);
          expect(r.status).toBe(to);
          expect(r.soldAt === null).toBe(to !== "sold");
        } else {
          await rejects(svc.changeStatus(S.tenantId, row.id, to), "vehicle_invalid_transition");
          expect((await svc.get(S.tenantId, row.id)).status).toBe(from);
        }
      }
    }
    const sold = await svc.changeStatus(S.tenantId, v.id, "sold");
    expect(sold.soldAt).toBe(now.toISOString());
    expect((await svc.changeStatus(S.tenantId, v.id, "available")).soldAt).toBeNull();
    await rejects(svc.changeStatus(S.tenantId, v.id, "borrado"), "vehicle_invalid");
    // borrar: solo oculta o vendida
    await rejects(svc.remove(S.tenantId, v.id), "vehicle_not_deletable");
    await svc.changeStatus(S.tenantId, v.id, "reserved");
    await rejects(svc.remove(S.tenantId, v.id), "vehicle_not_deletable");
    await svc.changeStatus(S.tenantId, v.id, "hidden");
    await svc.remove(S.tenantId, v.id);
    await rejects(svc.get(S.tenantId, v.id), "vehicle_not_found");
  });

  it("tope de unidades por negocio", async () => {
    await admin.query(
      `INSERT INTO vehicles (tenant_id, location_id, stock_code, brand, model, year, condition, body_type, fuel, transmission, mileage_km, brand_norm, model_norm, search_norm)
       SELECT $1, $2, 'T-' || g, 'Kia', 'Rio', 2020, 'used', 'sedan', 'gasoline', 'manual', 1, 'kia', 'rio', 'kia rio' FROM generate_series(1, $3) g`,
      [S.tenantId, S.locationId, MAX_VEHICLES_PER_TENANT],
    );
    await rejects(svc.create(S.tenantId, base()), "vehicle_limit_reached");
    const csv = "codigo,marca,modelo,ano,condicion,tipo,combustible,transmision,km\nNUEVO-1,Kia,Rio,2021,usado,sedan,bencina,manual,100\nT-5,Kia,Rio,2022,usado,sedan,bencina,manual,100\n";
    const p = await svc.previewCsv(S.tenantId, csv);
    expect(p).toMatchObject({ total: 2, valid: 1, toCreate: 0, toUpdate: 1 });
    expect(p.errors).toEqual([{ row: 2, field: "stockCode", message: expect.stringContaining("tope") }]);
    expect((await svc.applyCsv(S.tenantId, csv, { mode: "all_or_nothing" })).applied).toBe(false);
    expect((await svc.applyCsv(S.tenantId, csv, { mode: "valid_only" })).updated).toBe(1);
  });
});

describe("búsqueda", () => {
  beforeEach(async () => {
    const add = (o: Partial<VehicleInput>) => svc.create(A.tenantId, base({ locationId: A.locationId, ...o }));
    await add({ stockCode: "C1", brand: "Toyota", model: "Corolla", year: 2019, price: 9_000_000, mileageKm: 60000, color: "Blanco" });
    await add({ stockCode: "C2", brand: "Toyota", model: "RAV4", year: 2022, bodyType: "suv", fuel: "hybrid", price: 21_000_000, mileageKm: 15000, color: "Gris" });
    await add({ stockCode: "C3", brand: "Mercedes-Benz", model: "Clase C", year: 2021, price: 30_000_000, mileageKm: 20000, description: "Cuero y techo panorámico" });
    await add({ stockCode: "C4", brand: "Chevrolet", model: "Sail", year: 2023, condition: "new", mileageKm: null, price: 9_000_000, bodyType: "sedan", transmission: "manual" });
    await add({ stockCode: "C5", brand: "Ford", model: "Ranger", year: 2018, bodyType: "pickup", fuel: "diesel", price: null, mileageKm: 90000, locationId: A.location2 });
    await add({ stockCode: "C6", brand: "Citroën", model: "C3", year: 2017, bodyType: "hatchback", price: 5_000_000, mileageKm: 120000, locationId: A.location2 });
  });

  it("filtros estructurados, uno por uno", async () => {
    expect(codes(await search(A, { brand: "toyota" })).sort()).toEqual(["C1", "C2"]);
    expect(codes(await search(A, { brand: "Mercedes Benz" }))).toEqual(["C3"]);
    expect(codes(await search(A, { brand: "mercedesbenz" }))).toEqual(["C3"]);
    expect(codes(await search(A, { brand: "citroen" }))).toEqual(["C6"]);
    expect(codes(await search(A, { model: "cla" }))).toEqual(["C3"]);
    expect(codes(await search(A, { model: "rav 4" }))).toEqual(["C2"]);
    expect(codes(await search(A, { condition: "new" }))).toEqual(["C4"]);
    expect(codes(await search(A, { bodyType: "suv" }))).toEqual(["C2"]);
    expect(codes(await search(A, { fuel: "diesel" }))).toEqual(["C5"]);
    expect(codes(await search(A, { transmission: "manual" }))).toEqual(["C4"]);
    expect(codes(await search(A, { minPrice: 20_000_000 }))).toEqual(["C2", "C3"]);
    expect(codes(await search(A, { maxPrice: 9_000_000 }))).toEqual(["C6", "C4", "C1"]);
    expect(codes(await search(A, { minYear: 2022 })).sort()).toEqual(["C2", "C4"]);
    expect(codes(await search(A, { maxYear: 2018 })).sort()).toEqual(["C5", "C6"]);
    expect(codes(await search(A, { maxKm: 20000 })).sort()).toEqual(["C2", "C3", "C4"]); // el nuevo sin km cumple
    expect(codes(await search(A, { locationId: A.location2 })).sort()).toEqual(["C5", "C6"]);
  });

  it("un precio tope deja fuera lo que está en 'consultar'", async () => {
    expect(codes(await search(A, { maxPrice: 100_000_000 }))).not.toContain("C5");
    expect(codes(await search(A, { brand: "ford" }))).toEqual(["C5"]);
  });

  it("combinados y orden estable: precio, luego año nuevo, luego id; sin precio al final", async () => {
    expect(codes(await search(A, { condition: "used", maxPrice: 25_000_000, maxKm: 70000 }))).toEqual(["C1", "C2"]);
    expect(codes(await search(A, { bodyType: "suv", fuel: "diesel" }))).toEqual([]);
    const all = await search(A, { limit: 8 });
    expect(codes(all)).toEqual(["C6", "C4", "C1", "C2", "C3", "C5"]); // 9M nuevo 2023 antes que 9M 2019
    expect(all.total).toBe(6);
    const two = await search(A, { limit: 2 });
    expect(codes(two)).toEqual(["C6", "C4"]);
    expect(two.total).toBe(6);
    expect((await search(A, {})).vehicles).toHaveLength(5);
    expect(await svc.search(A.tenantId, { limit: 9 })).toEqual({ ok: false, reason: "vehicle_invalid" });
    expect(await svc.search(A.tenantId, { maxPrice: "mucho" })).toEqual({ ok: false, reason: "vehicle_invalid" });
    expect(await svc.search(A.tenantId, { tenantId: B.tenantId })).toEqual({ ok: false, reason: "vehicle_invalid" });
  });

  it("texto libre: acentos, prefijo, varias palabras, género y palabras vacías", async () => {
    expect(codes(await search(A, { query: "citroen" }))).toEqual(["C6"]);
    expect(codes(await search(A, { query: "CITROËN" }))).toEqual(["C6"]);
    expect(codes(await search(A, { query: "panoramico" }))).toEqual(["C3"]);
    expect(codes(await search(A, { query: "cuero techo" }))).toEqual(["C3"]);
    expect(codes(await search(A, { query: "cuero ventanas" }))).toEqual([]);
    expect(codes(await search(A, { query: "coro" }))).toEqual(["C1"]);
    expect(codes(await search(A, { query: "suv hibrido" }))).toEqual(["C2"]);
    expect(codes(await search(A, { query: "una camioneta usada" }))).toEqual(["C5"]);
    expect(codes(await search(A, { query: "nueva" }))).toEqual(["C4"]);
    expect(codes(await search(A, { query: "gris toyota" }))).toEqual(["C2"]);
    expect(codes(await search(A, { query: "automatic sedan" })).sort()).toEqual(["C1", "C3"]);
  });

  it("lo que no está disponible nunca se ofrece", async () => {
    const all = (await svc.list(A.tenantId)).vehicles;
    const id = (c: string) => all.find((v) => v.stockCode === c)!.id;
    await svc.changeStatus(A.tenantId, id("C1"), "sold");
    await svc.changeStatus(A.tenantId, id("C2"), "reserved");
    await svc.changeStatus(A.tenantId, id("C3"), "hidden");
    expect(codes(await search(A, { limit: 8 })).sort()).toEqual(["C4", "C5", "C6"]);
    expect(codes(await search(A, { query: "toyota" }))).toEqual([]);
    for (const c of ["C1", "C2", "C3"]) expect(await svc.getByStockCode(A.tenantId, c)).toEqual({ ok: false, reason: "vehicle_not_found" });
    const hit = await svc.getByStockCode(A.tenantId, "c4");
    expect(hit).toMatchObject({ ok: true, vehicle: { stockCode: "C4", site: { name: expect.any(String) } } });
    // vuelve a estar disponible
    await svc.changeStatus(A.tenantId, id("C2"), "available");
    expect(codes(await search(A, { query: "rav4" }))).toEqual(["C2"]);
  });

  it("devuelve la sucursal de cada unidad (stock de todo el negocio)", async () => {
    const r = await search(A, { limit: 8 });
    const site = Object.fromEntries(r.vehicles.map((v) => [v.stockCode, v.site.name]));
    expect(site.C5).toBe("Sucursal Norte");
    expect(site.C1).not.toBe("Sucursal Norte");
  });

  it("precios apagados: ni precio ni nota salen; el aviso y la moneda acompañan", async () => {
    await svc.updateSettings(A.tenantId, { showPrices: false, priceDisclaimerEs: "Precio referencial", priceDisclaimerEn: "Reference price" });
    const r = await search(A, { limit: 8 });
    expect(r.vehicles.every((v) => v.price === null && v.priceNote === null)).toBe(true);
    expect(r).toMatchObject({ showPrices: false, priceDisclaimerEs: "Precio referencial", priceDisclaimerEn: "Reference price", currency: "CLP" });
    // con los precios ocultos los filtros de precio no se aplican (revelarían rangos)
    expect(codes(await search(A, { minPrice: 20_000_000 }))).toEqual(["C4", "C2", "C3", "C1", "C5"]);
    expect(await search(A, { minPrice: 20_000_000 })).toMatchObject({ priceFiltersIgnored: true, total: 6 });
    await svc.updateSettings(A.tenantId, { showPrices: true, priceDisclaimerEs: null, priceDisclaimerEn: null });
    expect((await search(A, { limit: 8 })).vehicles.some((v) => v.price !== null)).toBe(true);
  });

  it("lo escrito en la pregunta nunca es SQL ni operador de búsqueda", async () => {
    for (const evil of ["'; DROP TABLE vehicles; --", "toyota' OR '1'='1", "%", "_", "\\", "a & b | !c", "(toyota) <-> x", "toyota:*", "\u0000", "x".repeat(100)]) {
      const r = await svc.search(A.tenantId, { query: evil, brand: evil.slice(0, 100), model: evil.slice(0, 100) });
      expect(r.ok, evil).toBe(true);
    }
    expect(codes(await search(A, { query: "%" }))).toHaveLength(5); // sin términos: no filtra
    expect(codes(await search(A, { query: "zzz' OR '1'='1" }))).toEqual([]);
    expect((await svc.list(A.tenantId)).total).toBe(6);
    expect(codes(await search(A, { model: "%" }))).toEqual([]);
    expect(codes(await search(A, { brand: "_" }))).toEqual([]);
  });

  it("no mezcla negocios", async () => {
    await svc.create(B.tenantId, base({ stockCode: "B1", brand: "Toyota" }));
    expect(codes(await search(A, { brand: "toyota", limit: 8 }))).not.toContain("B1");
    expect(codes(await search(B, { brand: "toyota" }))).toEqual(["B1"]);
  });
});

describe("importación CSV", () => {
  const HEAD = "codigo;marca;modelo;ano;condicion;carroceria;combustible;transmision;kilometraje;precio;sucursal;fotos;descripcion";
  const row = (c: string, extra: Partial<Record<string, string>> = {}) => {
    const r = { c, marca: "Kia", modelo: "Rio 4", ano: "2020", cond: "Usado", body: "Sedán", fuel: "Bencina", tr: "Manual", km: "45.000", precio: "$8.990.000", suc: "", fotos: "", desc: "", ...extra };
    return [r.c, r.marca, r.modelo, r.ano, r.cond, r.body, r.fuel, r.tr, r.km, r.precio, r.suc, r.fotos, r.desc].join(";");
  };

  it("vista previa: cuenta lo que crea, lo que actualiza y los errores por fila, sin guardar", async () => {
    await svc.create(S.tenantId, base({ stockCode: "EXIST", price: 1 }));
    const text = [HEAD, row("N1"), row("EXIST", { precio: "9.500.000" }), row("N2", { ano: "dos mil" }), row("N1"), row("N3", { cond: "roto", precio: "caro" }), row("", {}), row("N4", { fotos: "http://x.cl/a.jpg" }), row("N5", { km: "" })].join("\n");
    const p = await svc.previewCsv(S.tenantId, text);
    expect(p).toMatchObject({ total: 8, valid: 2, toCreate: 1, toUpdate: 1, ignoredColumns: [] });
    const at = (r: number) => p.errors.filter((e) => e.row === r).map((e) => e.field);
    expect(at(4)).toEqual(["year"]);
    expect(at(5)).toEqual(["stockCode"]);
    expect(at(6).sort()).toEqual(["condition", "price"]);
    expect(at(7)).toEqual(["stockCode"]);
    expect(at(8)).toEqual(["photos"]);
    expect(at(9)).toEqual(["mileageKm"]); // un usado sin kilometraje
    expect(p.errors.find((e) => e.row === 5)!.message).toMatch(/repetido.*fila 2/);
    expect((await svc.list(S.tenantId)).total).toBe(1);
    expect((await svc.get(S.tenantId, (await svc.list(S.tenantId)).vehicles[0].id)).price).toBe(1);
  });

  it("todo o nada: un error y no se guarda nada; sin errores, crea y actualiza", async () => {
    await svc.create(S.tenantId, base({ stockCode: "EXIST", price: 1, description: "vieja" }));
    const bad = [HEAD, row("N1"), row("N2", { ano: "x" })].join("\n");
    const r = await svc.applyCsv(S.tenantId, bad);
    expect(r).toMatchObject({ applied: false, created: 0, updated: 0 });
    expect((await svc.list(S.tenantId)).total).toBe(1);
    const good = [HEAD, row("N1", { fotos: "https://x.cl/1.jpg | https://x.cl/2.jpg", desc: '"Con ""extras""\ny más"' }), row("exist", { precio: "9.500.000", desc: "" })].join("\r\n");
    const ok = await svc.applyCsv(S.tenantId, good);
    expect(ok).toMatchObject({ applied: true, created: 1, updated: 1, errors: [] });
    const list = (await svc.list(S.tenantId)).vehicles;
    expect(list).toHaveLength(2);
    const n1 = list.find((v) => v.stockCode === "N1")!;
    expect(n1).toMatchObject({ brand: "Kia", model: "Rio 4", year: 2020, condition: "used", bodyType: "sedan", fuel: "gasoline", transmission: "manual", mileageKm: 45000, price: 8_990_000, photos: ["https://x.cl/1.jpg", "https://x.cl/2.jpg"], description: 'Con "extras"\ny más', site: { id: S.locationId } });
    const ex = list.find((v) => v.stockCode === "EXIST")!;
    expect(ex).toMatchObject({ price: 9_500_000, description: null, brand: "Kia" });
    // la búsqueda ve lo importado
    expect(codes(await search(S, { query: "extras" }))).toEqual(["N1"]);
  });

  it("solo las válidas: guarda las buenas e informa las malas", async () => {
    const text = [HEAD, row("V1"), row("V2", { ano: "x" }), row("V3")].join("\n");
    const r = await svc.applyCsv(S.tenantId, text, { mode: "valid_only" });
    expect(r).toMatchObject({ applied: true, created: 2, updated: 0, total: 3 });
    expect(r.errors.map((e) => e.row)).toEqual([3]);
    expect((await svc.list(S.tenantId)).vehicles.map((v) => v.stockCode).sort()).toEqual(["V1", "V3"]);
  });

  it("actualizar por código con pocas columnas deja lo demás como estaba", async () => {
    const v = await svc.create(S.tenantId, base({ stockCode: "UP-1", price: 5, color: "Rojo", photos: ["https://x.cl/a.jpg"] }));
    await svc.changeStatus(S.tenantId, v.id, "reserved");
    const r = await svc.applyCsv(S.tenantId, "Código,Precio,Color\nup-1,\"12,000,000\",\n");
    expect(r).toMatchObject({ applied: true, updated: 1, created: 0 });
    expect(await svc.get(S.tenantId, v.id)).toMatchObject({ price: 12_000_000, color: null, status: "reserved", photos: ["https://x.cl/a.jpg"], brand: "Toyota", stockCode: "UP-1" });
  });

  it("alias en inglés, coma como separador, USD y columnas desconocidas", async () => {
    const csv = "﻿stock_code,brand,model,year,condition,body_type,fuel,transmission,mileage_km,price,price_note,extra\nU-1,Ford,F-150,2022,used,pickup,gasoline,automatic,\"12,500\",\"$28,500.50\",cash price,zzz\n";
    const p = await svc.previewCsv(U.tenantId, csv);
    expect(p).toMatchObject({ valid: 1, toCreate: 1, ignoredColumns: ["extra"] });
    await svc.applyCsv(U.tenantId, csv);
    expect((await svc.list(U.tenantId)).vehicles[0]).toMatchObject({ price: 2_850_050, mileageKm: 12500, priceNote: "cash price", bodyType: "pickup" });
  });

  it("sucursal: por nombre en varios sitios, obligatoria si hay varios, la propia al actualizar", async () => {
    const csv = [HEAD, row("M1", { suc: "sucursal norte" }), row("M2"), row("M3", { suc: "Inexistente" })].join("\n");
    const p = await svc.previewCsv(A.tenantId, csv);
    expect(p).toMatchObject({ valid: 1, toCreate: 1 });
    expect(p.errors.map((e) => [e.row, e.field])).toEqual([[3, "site"], [4, "site"]]);
    await svc.applyCsv(A.tenantId, csv, { mode: "valid_only" });
    const m1 = (await svc.list(A.tenantId)).vehicles.find((v) => v.stockCode === "M1")!;
    expect(m1.site.id).toBe(A.location2);
    // actualizar sin sucursal conserva la que tiene
    await svc.applyCsv(A.tenantId, "codigo,precio\nM1,100\n");
    expect((await svc.get(A.tenantId, m1.id)).site.id).toBe(A.location2);
    // un solo sitio: es el de partida
    await svc.applyCsv(S.tenantId, [HEAD, row("Q1")].join("\n"));
    expect((await svc.list(S.tenantId)).vehicles[0].site.id).toBe(S.locationId);
  });

  it("archivos inservibles fallan con su motivo; nada se guarda", async () => {
    const f = async (t: string, r: string) => {
      await rejects(svc.previewCsv(S.tenantId, t), r);
      await rejects(svc.applyCsv(S.tenantId, t), r);
    };
    await f("a".repeat(2 * 1024 * 1024 + 1), "csv_too_large");
    await f("codigo\n" + "X\n".repeat(MAX_CSV_ROWS + 1), "csv_too_many_rows");
    await f("marca,modelo\nKia,Rio", "csv_invalid");
    await f("codigo\n\"abierta", "csv_invalid");
    await f("codigo\n" + "x".repeat(2001), "csv_invalid");
    await f("codigo,marca\n\u0000\u0001\u0002binario", "csv_invalid");
    await f("", "csv_invalid");
    expect((await svc.list(S.tenantId)).total).toBe(0);
  });

  it("un archivo enorme o binario falla antes de abrir la transacción y el candado (no toca la base)", async () => {
    const write = vi.spyOn(svc as any, "write");
    const open = vi.spyOn(app, "connect");
    try {
      for (const t of ["a".repeat(2 * 1024 * 1024 + 1), "codigo,marca\n\u0000\u0001\u0002binario", "codigo\n\"abierta"]) {
        await expect(svc.applyCsv(S.tenantId, t)).rejects.toBeInstanceOf(CsvError);
        await expect(svc.previewCsv(S.tenantId, t)).rejects.toBeInstanceOf(CsvError);
      }
      expect(write).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      open.mockRestore();
    }
  });

  it("2000 filas válidas entran en una sola transacción", async () => {
    const lines = ["codigo,marca,modelo,ano,condicion,carroceria,combustible,transmision,km,precio"];
    for (let i = 0; i < MAX_CSV_ROWS; i++) lines.push(`L${i},Kia,Rio,2020,usado,sedan,bencina,manual,${i},${1_000_000 + i}`);
    const r = await svc.applyCsv(S.tenantId, lines.join("\n"));
    expect(r).toMatchObject({ applied: true, created: MAX_CSV_ROWS, errors: [] });
    expect((await svc.list(S.tenantId, { limit: 1 })).total).toBe(MAX_CSV_ROWS);
  }, 60_000);

  it("un texto raro en una celda se guarda como dato y no ejecuta nada", async () => {
    const evil = "=HYPERLINK(\"http://x\")";
    await svc.applyCsv(S.tenantId, [HEAD, row("E1", { desc: `"${evil.replace(/"/g, '""')}"` })].join("\n"));
    expect((await svc.list(S.tenantId)).vehicles[0].description).toBe(evil);
  });
});

describe("exportación CSV", () => {
  it("UTF-8 con BOM, ; y celdas protegidas; lo exportado se vuelve a importar igual", async () => {
    const a = await svc.create(A.tenantId, base({ locationId: A.locationId, stockCode: "X1", brand: "Citroën", model: "C3; \"Aircross\"", version: "=cmd|' /C calc'!A0", description: "-3 años\nde garantía; todo", color: "@rojo", photos: ["https://x.cl/1.jpg", "https://x.cl/2.jpg"], priceNote: "+IVA" }));
    await svc.create(A.tenantId, base({ locationId: A.location2, stockCode: "X2", condition: "new", mileageKm: null, price: null, bodyType: "suv", fuel: "electric", transmission: "automatic" }));
    const csv = await svc.exportCsv(A.tenantId);
    expect(csv.startsWith("﻿codigo;marca;modelo;version;ano;condicion;")).toBe(true);
    expect(csv).toContain("'=cmd");
    expect(csv).toContain("'@rojo");
    expect(csv).toContain("'+IVA");
    expect(csv).toContain("'-3 años");
    for (const line of csv.split("\r\n").slice(1)) expect(line.replace(/"[^"]*"/g, "")).not.toMatch(/;[=+@-]/);
    // vuelta completa: nada cambia
    await admin.query("DELETE FROM vehicles WHERE tenant_id = $1", [A.tenantId]);
    const r = await svc.applyCsv(A.tenantId, csv);
    expect(r).toMatchObject({ applied: true, created: 2, errors: [] });
    const back = (await svc.list(A.tenantId)).vehicles.find((v) => v.stockCode === "X1")!;
    const { id: _i, createdAt: _c, updatedAt: _u, ...expected } = a;
    const { id: _i2, createdAt: _c2, updatedAt: _u2, ...got } = back;
    expect(got).toEqual(expected);
    const x2 = (await svc.list(A.tenantId)).vehicles.find((v) => v.stockCode === "X2")!;
    expect(x2).toMatchObject({ condition: "new", price: null, mileageKm: null, bodyType: "suv", fuel: "electric", site: { id: A.location2 } });
    expect(await svc.exportCsv(A.tenantId)).toBe(csv);
  });

  it("USD exporta con decimales y vuelve igual", async () => {
    await svc.create(U.tenantId, base({ stockCode: "D1", price: 1850050 }));
    const csv = await svc.exportCsv(U.tenantId);
    expect(csv).toContain(";18500.50;");
    await admin.query("DELETE FROM vehicles WHERE tenant_id = $1", [U.tenantId]);
    await svc.applyCsv(U.tenantId, csv);
    expect((await svc.list(U.tenantId)).vehicles[0].price).toBe(1850050);
  });
});
