import { randomUUID } from "node:crypto";
import {
  MAX_CSV_ERRORS_SHOWN,
  Vehicle,
  VehicleCsvPreviewOut,
  VehicleCsvResultOut,
  VehicleList,
  VehicleSettingsInfo,
  type VehicleInput,
} from "@hablahora/contracts";
import { createBusinessRecords, MemoryEmailSender, VehicleService } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * API del inventario de vehículos (/api/merchant/vehicles, /vehicle-settings): permisos por rol, guardia de
 * origen, aislamiento entre negocios, el equipo solo cambia el estado, límites del CSV, importación en los dos
 * modos, exportación (cabeceras y fórmulas) y módulo apagado.
 */

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let svc: VehicleService;
let otherTenant: string;
const A = { tenantId: AURORA.tenant };

const V = "/api/merchant/vehicles";
const S = "/api/merchant/vehicle-settings";
const ID0 = "00000000-0000-4000-8000-000000000001";

const car = (o: Partial<VehicleInput> = {}): VehicleInput => ({
  stockCode: `S-${randomUUID().slice(0, 8)}`, brand: "Toyota", model: "Corolla", year: 2020, condition: "used", bodyType: "sedan",
  fuel: "gasoline", transmission: "automatic", mileageKm: 40000, price: 12_000_000, ...o,
});

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: new MemoryEmailSender(),
  });
  auth = created.auth;
  authDb = created.pool;
  svc = new VehicleService({ db: app });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN] } });
  const [{ id: typeId }] = (await admin.query("SELECT id FROM business_types WHERE key = 'automotora'")).rows;
  const r = await createBusinessRecords(admin, {
    name: "Otra automotora rutas",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `veh-rutas-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  otherTenant = r.tenantId;
});

afterAll(async () => {
  for (const table of ["vehicles", "vehicle_settings", "service_resources", "services", "booking_policies", "availability_rules", "resources", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [otherTenant]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [otherTenant]);
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin); // también borra el inventario de Aurora
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: A.tenantId, slug: AURORA.slug });
  await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [A.tenantId]);
  await svc.updateSettings(A.tenantId, { enabled: true });
  await admin.query("DELETE FROM vehicles WHERE tenant_id = $1", [otherTenant]);
  await admin.query("UPDATE tenants SET modules = '{booking,vehicles}' WHERE id = $1", [otherTenant]);
});

async function login(who: keyof typeof AURORA_USERS) {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown, o: { origin?: string | null } = {}) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    send,
    get: (url: string) => send("GET", url),
    post: (url: string, payload: unknown = {}) => send("POST", url, payload),
    patch: (url: string, payload: unknown) => send("PATCH", url, payload),
    del: (url: string) => send("DELETE", url),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff

const csvOf = (rows: string[]) => ["codigo;marca;modelo;ano;condicion;carroceria;combustible;transmision;kilometraje;precio", ...rows].join("\n");
const goodRow = (code: string) => `${code};Kia;Rio;2021;usado;sedán;bencina;manual;30.000;8.500.000`;

// ---------------------------------------------------------------------

describe("permisos", () => {
  const ROUTES: [string, string, unknown?][] = [
    ["GET", V],
    ["GET", `${V}/${ID0}`],
    ["POST", V, car()],
    ["PATCH", `${V}/${ID0}`, { color: "Rojo" }],
    ["DELETE", `${V}/${ID0}`],
    ["POST", `${V}/${ID0}/status`, { status: "sold" }],
    ["GET", S],
    ["PATCH", S, { showPrices: false }],
    ["PUT", S, { showPrices: false }],
    ["POST", `${V}/import/preview`, { csv: "codigo\nA" }],
    ["POST", `${V}/import/apply`, { csv: "codigo\nA", mode: "valid_only" }],
    ["GET", `${V}/export.csv`],
  ];

  it("anónimo: 401 en todas las rutas", async () => {
    for (const [method, url, payload] of ROUTES) {
      const res = await server.app.inject({ method: method as any, url, headers: { origin: ORIGIN }, ...(payload ? { payload: payload as any } : {}) });
      expect([method, url, res.statusCode]).toEqual([method, url, 401]);
    }
  });

  it("guardia de origen: las escrituras desde otro origen o sin origen se rechazan, también las del equipo", async () => {
    for (const who of [valeria, camila]) {
      const u = await who();
      for (const origin of ["https://malo.example", null]) {
        for (const [method, url, payload] of ROUTES.filter(([m]) => m !== "GET")) {
          const res = await u.send(method as any, url, payload, { origin });
          expect([method, url, res.statusCode, res.json().error]).toEqual([method, url, 403, "forbidden_origin"]);
        }
      }
      expect((await u.get(V)).statusCode).toBe(200); // leer no pide origen
    }
  });

  it("el equipo lee, pero no crea, edita, borra, ajusta, importa ni exporta; solo cambia el estado", async () => {
    const v = await svc.create(A.tenantId, car({ stockCode: "EQ-1" }));
    const c = await camila();
    expect((await c.get(V)).statusCode).toBe(200);
    expect((await c.get(`${V}/${v.id}`)).statusCode).toBe(200);
    expect(VehicleSettingsInfo.parse((await c.get(S)).json()).settings.enabled).toBe(true);
    for (const [method, url, payload] of ROUTES.filter(([m, u]) => m !== "GET" && !u.endsWith("/status"))) {
      const res = await c.send(method as any, url, payload);
      expect([method, url, res.statusCode]).toEqual([method, url, 403]);
    }
    expect((await c.get(`${V}/export.csv`)).statusCode).toBe(403);
    // nada cambió
    expect((await svc.get(A.tenantId, v.id)).status).toBe("available");
    const st = await c.post(`${V}/${v.id}/status`, { status: "reserved" });
    expect(st.statusCode).toBe(200);
    expect(Vehicle.parse(st.json()).status).toBe("reserved");
    // el estado es lo único: con otros campos el cuerpo se rechaza (strict)
    expect((await c.post(`${V}/${v.id}/status`, { status: "sold", price: 1 })).statusCode).toBe(400);
  });

  it("el equipo solo aparta, libera y vende; devolver lo vendido y ocultar o reponer son del administrador (403)", async () => {
    const c = await camila();
    const a = await valeria();
    const post = async (who: typeof c, id: string, status: string) => who.post(`${V}/${id}/status`, { status });
    const to = async (id: string, status: string) => svc.changeStatus(A.tenantId, id, status);
    const matrix: Array<[string, string, boolean]> = [
      ["available", "reserved", true], ["available", "sold", true], ["available", "hidden", false],
      ["reserved", "available", true], ["reserved", "sold", true], ["reserved", "hidden", false],
      ["sold", "available", false], ["sold", "hidden", false],
      ["hidden", "available", false],
    ];
    for (const [from, target, staffOk] of matrix) {
      const make = async () => {
        const u = await svc.create(A.tenantId, car({ stockCode: `M-${from}-${target}-${Math.random().toString(36).slice(2, 6)}` }));
        if (from !== "available") await to(u.id, from === "sold" || from === "hidden" ? from : "reserved");
        return u;
      };
      const mine = await make();
      const res = await post(c, mine.id, target);
      expect([from, target, res.statusCode]).toEqual([from, target, staffOk ? 200 : 403]);
      if (!staffOk) {
        expect(res.json()).toMatchObject({ error: "forbidden", reason: "vehicle_status_forbidden" });
        expect((await svc.get(A.tenantId, mine.id)).status).toBe(from);
        // el administrador sí puede
        const adm = await make();
        expect([from, target, (await post(a, adm.id, target)).statusCode]).toEqual([from, target, 200]);
      }
    }
    // una transición que el motor no permite sigue siendo 409 para el equipo
    const h = await svc.create(A.tenantId, car({ stockCode: "M-409" }));
    expect((await post(c, h.id, "available")).statusCode).toBe(409);
  });

  it("otro negocio no ve ni toca las unidades de Aurora (404)", async () => {
    const mine = await svc.create(A.tenantId, car({ stockCode: "AUR-1" }));
    const theirs = await svc.create(otherTenant, car({ stockCode: "OTRO-1" }));
    const v = await valeria();
    const list = VehicleList.parse((await v.get(V)).json());
    expect(list.vehicles.map((x) => x.stockCode)).toEqual(["AUR-1"]);
    expect((await v.get(`${V}/${theirs.id}`)).statusCode).toBe(404);
    expect((await v.patch(`${V}/${theirs.id}`, { color: "Rojo" })).statusCode).toBe(404);
    expect((await v.post(`${V}/${theirs.id}/status`, { status: "hidden" })).statusCode).toBe(404);
    expect((await v.del(`${V}/${theirs.id}`)).statusCode).toBe(404);
    expect((await svc.get(otherTenant, theirs.id)).status).toBe("available");
    expect((await v.get(`${V}/${mine.id}`)).statusCode).toBe(200);
    expect((await v.get(`${V}/no-es-uuid`)).statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------------

describe("unidades", () => {
  it("crear, listar con filtros y paginación, leer, editar, cambiar estado y borrar", async () => {
    const v = await valeria();
    const created = await v.post(V, car({ stockCode: "A-1", brand: "Mazda", model: "CX-5", bodyType: "suv", photos: ["https://cdn.ejemplo.cl/1.jpg"] }));
    expect(created.statusCode).toBe(201);
    const id = Vehicle.parse(created.json()).id;
    await v.post(V, car({ stockCode: "A-2", brand: "Kia", model: "Rio" }));
    await v.post(V, car({ stockCode: "A-3", brand: "Kia", model: "Soul" }));

    const all = VehicleList.parse((await v.get(V)).json());
    expect(all.total).toBe(3);
    expect(VehicleList.parse((await v.get(`${V}?query=kia`)).json()).vehicles.map((x) => x.stockCode).sort()).toEqual(["A-2", "A-3"]);
    const page = VehicleList.parse((await v.get(`${V}?limit=1&offset=1`)).json());
    expect(page.vehicles).toHaveLength(1);
    expect(page.total).toBe(3);

    const patched = await v.patch(`${V}/${id}`, { price: 9_990_000, color: "Rojo" });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ price: 9_990_000, color: "Rojo", stockCode: "A-1" });

    expect((await v.post(`${V}/${id}/status`, { status: "sold" })).json().status).toBe("sold");
    expect(VehicleList.parse((await v.get(`${V}?status=sold`)).json()).total).toBe(1);
    // vendido no vuelve a reservado
    const bad = await v.post(`${V}/${id}/status`, { status: "reserved" });
    expect(bad.statusCode).toBe(409);
    expect(bad.json()).toMatchObject({ reason: "vehicle_invalid_transition" });
    // no se borra una disponible
    const notDeletable = await v.del(`${V}/${(await svc.list(A.tenantId, { query: "A-2" })).vehicles[0].id}`);
    expect(notDeletable.statusCode).toBe(409);
    expect(notDeletable.json().reason).toBe("vehicle_not_deletable");
    expect((await v.del(`${V}/${id}`)).statusCode).toBe(204);
    expect((await v.get(`${V}/${id}`)).statusCode).toBe(404);
  });

  it("valida con los contratos y explica los duplicados", async () => {
    const v = await valeria();
    expect((await v.post(V, car({ stockCode: "D-1" }))).statusCode).toBe(201);
    const dup = await v.post(V, car({ stockCode: "d-1" }));
    expect(dup.statusCode).toBe(409);
    expect(dup.json().reason).toBe("vehicle_duplicate_stock");
    const bad = await v.post(V, { ...car(), year: 1800, photos: ["http://inseguro.cl/x.jpg"], extra: 1 });
    expect(bad.statusCode).toBe(400);
    expect((await v.post(V, car({ stockCode: "U-1", condition: "used", mileageKm: null }))).statusCode).toBe(400);
    expect((await v.get(`${V}?limit=9999`)).statusCode).toBe(400);
    expect((await v.get(`${V}?status=otro`)).statusCode).toBe(400);
  });

  it("módulo apagado: se lee, pero toda escritura responde 409 vehicles_disabled", async () => {
    const mine = await svc.create(A.tenantId, car({ stockCode: "M-1" }));
    await admin.query("UPDATE tenants SET modules = '{booking}' WHERE id = $1", [A.tenantId]);
    const v = await valeria();
    expect((await v.get(V)).statusCode).toBe(200);
    expect(VehicleSettingsInfo.parse((await v.get(S)).json()).moduleEnabled).toBe(false);
    for (const [method, url, payload] of [
      ["POST", V, car({ stockCode: "M-2" })],
      ["PATCH", `${V}/${mine.id}`, { color: "Rojo" }],
      ["POST", `${V}/${mine.id}/status`, { status: "hidden" }],
      ["POST", `${V}/import/preview`, { csv: csvOf([goodRow("M-3")]) }],
      ["POST", `${V}/import/apply`, { csv: csvOf([goodRow("M-3")]), mode: "all_or_nothing" }],
      ["PATCH", S, { enabled: true }],
    ] as [string, string, unknown][]) {
      const res = await v.send(method as any, url, payload);
      expect([method, url, res.statusCode, res.json().reason]).toEqual([method, url, 409, "vehicles_disabled"]);
    }
    // el equipo también recibe el 409 al cambiar un estado
    expect((await (await camila()).post(`${V}/${mine.id}/status`, { status: "hidden" })).json().reason).toBe("vehicles_disabled");
  });
});

// ---------------------------------------------------------------------

describe("ajustes", () => {
  it("el administrador cambia los ajustes y el equipo los lee", async () => {
    const v = await valeria();
    const r = await v.patch(S, { showPrices: false, priceDisclaimerEs: "Precio referencial", priceDisclaimerEn: "  " });
    expect(r.statusCode).toBe(200);
    const info = VehicleSettingsInfo.parse(r.json());
    expect(info).toMatchObject({ moduleEnabled: true, currency: "CLP" });
    expect(info.settings).toEqual({ enabled: true, showPrices: false, priceDisclaimerEs: "Precio referencial", priceDisclaimerEn: null });
    expect(VehicleSettingsInfo.parse((await (await camila()).get(S)).json()).settings.showPrices).toBe(false);
    expect((await v.patch(S, { enabled: "si" })).statusCode).toBe(400);
    expect((await v.patch(S, { priceDisclaimerEs: "x".repeat(401) })).statusCode).toBe(400);
    expect((await v.patch(S, { otro: 1 })).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------

describe("importar CSV", () => {
  const preview = (u: Awaited<ReturnType<typeof valeria>>, csv: string, mode?: string) => u.post(`${V}/import/preview`, { csv, ...(mode ? { mode } : {}) });
  const apply = (u: Awaited<ReturnType<typeof valeria>>, csv: string, mode?: string) => u.post(`${V}/import/apply`, { csv, ...(mode ? { mode } : {}) });

  it("la vista previa cuenta y no guarda nada", async () => {
    const v = await valeria();
    const res = await preview(v, csvOf([goodRow("I-1"), goodRow("I-2"), `I-3;Kia;Rio;1800;usado;sedán;bencina;manual;1;1`]));
    expect(res.statusCode).toBe(200);
    const p = VehicleCsvPreviewOut.parse(res.json());
    expect(p).toMatchObject({ total: 3, valid: 2, toCreate: 2, toUpdate: 0, errorCount: 1 });
    expect(p.errors[0]).toMatchObject({ row: 4 });
    expect((await svc.list(A.tenantId)).total).toBe(0);
  });

  it("recorta los errores a los primeros 100 y dice cuántos son", async () => {
    const v = await valeria();
    const rows = Array.from({ length: 130 }, (_, i) => `E-${i};Kia;Rio;1800;usado;sedán;bencina;manual;1;1`);
    const p = VehicleCsvPreviewOut.parse((await preview(v, csvOf(rows))).json());
    expect(p.errors).toHaveLength(MAX_CSV_ERRORS_SHOWN);
    expect(p.errorCount).toBe(130);
    expect(p.total).toBe(130);
  });

  it("aplicar exige el modo", async () => {
    const v = await valeria();
    const res = await apply(v, csvOf([goodRow("M-1")]));
    expect(res.statusCode).toBe(400);
    expect((await apply(v, csvOf([goodRow("M-1")]), "cualquiera")).statusCode).toBe(400);
    expect((await svc.list(A.tenantId)).total).toBe(0);
  });

  it("todo o nada: con un error de fila no se guarda nada; sin errores, se guarda todo", async () => {
    const v = await valeria();
    const bad = VehicleCsvResultOut.parse((await apply(v, csvOf([goodRow("N-1"), `N-2;Kia;Rio;1800;usado;sedán;bencina;manual;1;1`]), "all_or_nothing")).json());
    expect(bad).toMatchObject({ applied: false, created: 0, errorCount: 1 });
    expect((await svc.list(A.tenantId)).total).toBe(0);
    const ok = VehicleCsvResultOut.parse((await apply(v, csvOf([goodRow("N-1"), goodRow("N-3")]), "all_or_nothing")).json());
    expect(ok).toMatchObject({ applied: true, created: 2, updated: 0, errorCount: 0 });
    expect((await svc.list(A.tenantId)).total).toBe(2);
  });

  it("solo las válidas: guarda las buenas e informa las demás; una repetida actualiza", async () => {
    const v = await valeria();
    const r = VehicleCsvResultOut.parse((await apply(v, csvOf([goodRow("V-1"), `V-2;Kia;Rio;1800;usado;sedán;bencina;manual;1;1`, goodRow("V-3")]), "valid_only")).json());
    expect(r).toMatchObject({ applied: true, created: 2, errorCount: 1 });
    const again = VehicleCsvResultOut.parse((await apply(v, "codigo;precio\nV-1;7.000.000", "valid_only")).json());
    expect(again).toMatchObject({ created: 0, updated: 1 });
    expect((await svc.list(A.tenantId, { query: "V-1" })).vehicles[0].price).toBe(7_000_000);
  });

  it("límites: archivo vacío o binario, demasiadas filas, demasiado grande y cuerpo sobre el tope", async () => {
    const v = await valeria();
    const big = await apply(v, "codigo\n" + "x".repeat(2 * 1024 * 1024 + 10), "all_or_nothing");
    expect(big.statusCode).toBe(422);
    expect(big.json().reason).toBe("csv_too_large");
    const rows = await preview(v, "codigo\n" + Array.from({ length: 2001 }, (_, i) => `R-${i}`).join("\n"));
    expect(rows.statusCode).toBe(422);
    expect(rows.json().reason).toBe("csv_too_many_rows");
    const bin = await preview(v, "codigo;marca\n\u0000\u0001;x");
    expect(bin.statusCode).toBe(422);
    expect(bin.json().reason).toBe("csv_invalid");
    // sobre el tope del cuerpo de la ruta (3 MB): 413 con el motivo del CSV
    const huge = await v.send("POST", `${V}/import/preview`, { csv: "a".repeat(3 * 1024 * 1024 + 100) });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().reason).toBe("csv_too_large");
    // un cuerpo mal formado
    expect((await v.post(`${V}/import/preview`, { csv: 5 })).statusCode).toBe(400);
    expect((await v.post(`${V}/import/preview`, {})).statusCode).toBe(400);
    expect((await svc.list(A.tenantId)).total).toBe(0);
  });

  it("un anónimo o el equipo no hacen leer el cuerpo grande: se rechaza antes", async () => {
    const huge = "a".repeat(3 * 1024 * 1024 + 100);
    const anon = await server.app.inject({ method: "POST", url: `${V}/import/preview`, headers: { origin: ORIGIN }, payload: { csv: huge } });
    expect(anon.statusCode).toBe(401);
    const staff = await (await camila()).post(`${V}/import/apply`, { csv: huge, mode: "valid_only" });
    expect(staff.statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------------

describe("exportar CSV", () => {
  it("cabeceras, BOM, solo del negocio y celdas a salvo de fórmulas", async () => {
    await svc.create(A.tenantId, car({ stockCode: "X-1", brand: "=SUMA(A1)", description: "@cmd" }));
    await svc.create(otherTenant, car({ stockCode: "AJENO-1" }));
    const v = await valeria();
    const res = await v.get(`${V}/export.csv`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="inventario-vehiculos.csv"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.rawPayload.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(res.body).toContain("X-1");
    expect(res.body).toContain("'=SUMA(A1)");
    expect(res.body).toContain("'@cmd");
    expect(res.body).not.toContain("AJENO-1");
    expect(res.body).not.toMatch(/;=SUMA/);
  });

  it("lo exportado se vuelve a importar igual", async () => {
    await svc.create(A.tenantId, car({ stockCode: "RT-1", brand: "=Raro", price: 5_000_000 }));
    const v = await valeria();
    const csv = (await v.get(`${V}/export.csv`)).body.replace(/^﻿/, "");
    const p = VehicleCsvPreviewOut.parse((await v.post(`${V}/import/preview`, { csv })).json());
    expect(p).toMatchObject({ total: 1, valid: 1, toUpdate: 1, errorCount: 0 });
  });
});

describe("negocio suspendido", () => {
  it("solo lectura: ni el administrador ni el equipo escriben", async () => {
    const mine = await svc.create(A.tenantId, car({ stockCode: "SU-1" }));
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [A.tenantId]);
    try {
      expect((await (await valeria()).get(V)).statusCode).toBe(200);
      for (const u of [await valeria(), await camila()]) {
        const res = await u.post(`${V}/${mine.id}/status`, { status: "hidden" });
        expect([res.statusCode, res.json().reason]).toEqual([403, "business_suspended"]);
      }
    } finally {
      await admin.query("UPDATE tenants SET status = 'active' WHERE id = $1", [A.tenantId]);
    }
  });
});
