import { BusinessType, PlatformBusiness } from "@hablahora/contracts";
import { AgentRunner, MemoryEmailSender, getAgentSettings, withTenant } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/** Rubros como datos de la plataforma: CRUD, alta de negocios con su rubro y atomicidad. */

const OWNER = (n: string) => ({ name: `Dueño ${n}`, email: `dueno-${n}@rubros-hh.test` });

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
const authEmail = new MemoryEmailSender();

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: authEmail,
  });
  auth = created.auth;
  authDb = created.pool;
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], consoleURL: ORIGIN, serverModel: "x" } });
});

afterAll(async () => {
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });
  authEmail.sent = [];
});

afterEach(async () => {
  await admin.query("DROP TRIGGER IF EXISTS falla_a_proposito ON services");
  await admin.query("DROP FUNCTION IF EXISTS falla_a_proposito()");
  // negocios creados en el test (el seed del Salón Aurora no es de este dominio)
  const { rows } = await admin.query("SELECT id, auth_organization_id FROM tenants WHERE name LIKE 'Rubros HH %'");
  for (const t of rows) {
    for (const table of ["service_resources", "services", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t.id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [t.id]);
    await authDb.query("DELETE FROM organization WHERE id = $1", [t.auth_organization_id]);
  }
  await admin.query("DELETE FROM business_types WHERE key LIKE 'prueba-%'");
  await authDb.query(`DELETE FROM "user" WHERE email LIKE '%@rubros-hh.test'`);
});

const as = async (who: keyof typeof AURORA_USERS) => {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const write = (method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown, origin: string | null = ORIGIN) =>
    server.app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload: payload as any } : {}),
      headers: { cookie: b.cookie, ...(origin ? { origin } : {}) },
    });
  return { ...b, write };
};

const typeId = async (key: string) => (await admin.query("SELECT id FROM business_types WHERE key = $1", [key])).rows[0].id as string;

const baseType = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  nameEs: "Prueba",
  nameEn: "Test",
  bookingModel: "staff",
  staffLabel: { es: { one: "Perito", other: "Peritos" }, en: { one: "Expert", other: "Experts" } },
  agentInstructionsEs: "Pregunta el motivo.",
  agentInstructionsEn: null,
  defaults: {
    hours: { weekdays: [1, 2], start: "10:00", end: "14:00" },
    policies: { slotIntervalMin: 30, minLeadTimeMin: 30, maxAdvanceDays: 30, cancelCutoffMin: 60, autoConfirm: false },
    chat: { palette: "rojo" },
    services: [
      { name: "Peritaje", nameEn: "Appraisal", description: "Revisión.", descriptionEn: "Review.", durationMin: 40, bufferAfterMin: 10, price: { CLP: 12000, USD: 1500 } },
    ],
  },
  ...over,
});

describe("API de rubros", () => {
  it("solo la plataforma, y las escrituras solo desde un origen de confianza", async () => {
    expect((await server.app.inject({ url: "/api/platform/business-types" })).statusCode).toBe(401);
    const valeria = await as("valeria");
    expect((await valeria.get("/api/platform/business-types")).statusCode).toBe(403);
    expect((await valeria.write("POST", "/api/platform/business-types", baseType("prueba-a"))).statusCode).toBe(403);
    const p = await as("platformAdmin");
    expect((await p.write("POST", "/api/platform/business-types", baseType("prueba-a"), null)).statusCode).toBe(403);
    expect((await p.write("POST", "/api/platform/business-types", baseType("prueba-a"), "http://malo.test")).statusCode).toBe(403);
    expect((await admin.query("SELECT 1 FROM business_types WHERE key = 'prueba-a'")).rowCount).toBe(0);
  });

  it("listado con negocios por rubro; crear, repetir clave, modificar, desactivar y borrar", async () => {
    const p = await as("platformAdmin");
    const list = (await p.get("/api/platform/business-types")).json().map((t: unknown) => BusinessType.parse(t));
    expect(list.map((t: BusinessType) => t.key)).toEqual(
      expect.arrayContaining(["salon", "barberia", "clinica", "estetica", "tecnologia", "restaurante", "hotel-servicios"]),
    );
    // otros archivos de tests comparten la base: se compara con el conteo real (incluye al Salón Aurora)
    const salon = await admin.query("SELECT count(*)::int AS n FROM tenants WHERE business_type_id = $1", [await typeId("salon")]);
    expect(list.find((t: BusinessType) => t.key === "salon")!.businesses).toBeGreaterThanOrEqual(1);
    expect(salon.rows[0].n).toBeGreaterThanOrEqual(1);

    const created = await p.write("POST", "/api/platform/business-types", baseType("prueba-a"));
    expect(created.statusCode).toBe(201);
    const t = BusinessType.parse(created.json());
    expect(t).toMatchObject({ key: "prueba-a", isActive: true, businesses: 0, staffLabel: { es: { one: "Perito" } } });

    const dup = await p.write("POST", "/api/platform/business-types", baseType("prueba-a"));
    expect(dup.statusCode).toBe(409);
    expect(dup.json().reason).toBe("type_key_taken");

    // modificar: la clave no cambia aunque venga otra
    const put = await p.write("PUT", `/api/platform/business-types/${t.id}`, baseType("prueba-otra", { nameEs: "Prueba 2", isActive: false }));
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ key: "prueba-a", nameEs: "Prueba 2", isActive: false });
    expect((await p.write("PUT", "/api/platform/business-types/00000000-0000-4000-8000-000000000999", baseType("x"))).statusCode).toBe(404);

    // un rubro inactivo no sirve para altas nuevas
    const rejected = await p.write("POST", "/api/platform/businesses", { name: "Rubros HH inactivo", businessTypeId: t.id, owner: OWNER("inactivo") });
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().reason).toBe("type_inactive");
    expect((await admin.query("SELECT 1 FROM tenants WHERE name = 'Rubros HH inactivo'")).rowCount).toBe(0);

    expect((await p.write("DELETE", `/api/platform/business-types/${t.id}`)).statusCode).toBe(204);
    expect((await p.write("DELETE", `/api/platform/business-types/${t.id}`)).statusCode).toBe(404);
  });

  it("datos inválidos: 400 con el detalle", async () => {
    const p = await as("platformAdmin");
    const bad = async (over: Record<string, unknown>) => p.write("POST", "/api/platform/business-types", baseType("prueba-b", over));
    const defaults = baseType("x").defaults;
    const res = await bad({ defaults: { ...defaults, hours: { weekdays: [1, 1], start: "18:00", end: "09:00" } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.map((i: { path: string }) => i.path)).toEqual(expect.arrayContaining(["defaults.hours.weekdays", "defaults.hours.end"]));
    expect((await bad({ key: "Mayúsculas" })).statusCode).toBe(400);
    expect((await bad({ unknown: 1 })).statusCode).toBe(400); // estricto
    expect((await bad({ defaults: { ...defaults, services: [{ ...defaults.services[0], durationMin: 2 }] } })).statusCode).toBe(400);
    expect((await bad({ defaults: { ...defaults, services: [{ ...defaults.services[0], price: { CLP: -1, USD: 0 } }] } })).statusCode).toBe(400);
    // con profesionales no lleva mesas; con mesas, al menos una
    expect((await bad({ defaults: { ...defaults, tables: [{ name: "Mesa", capacityMin: 1, capacityMax: 2 }] } })).statusCode).toBe(400);
    expect((await bad({ bookingModel: "table" })).statusCode).toBe(400);
    expect((await bad({ bookingModel: "table", defaults: { ...defaults, tables: [{ name: "Mesa", capacityMin: 5, capacityMax: 2 }] } })).statusCode).toBe(400);
    expect(
      (await bad({ bookingModel: "table", defaults: { ...defaults, tables: [{ name: "Mesa", capacityMin: 1, capacityMax: 2, count: 101 }] } })).statusCode,
    ).toBe(400);
    const rules = (r: unknown) => ({ ...defaults, services: [{ ...defaults.services[0], durationRules: r }] });
    expect((await bad({ bookingModel: "table", defaults: { ...rules([{ partyMax: 4, minutes: 60 }, { partyMax: 2, minutes: 90 }]), tables: [{ name: "M", capacityMin: 1, capacityMax: 2 }] } })).statusCode).toBe(400);
    expect((await admin.query("SELECT 1 FROM business_types WHERE key = 'prueba-b'")).rowCount).toBe(0);
  });

  it("páginas ocultas: por defecto ninguna; se guardan, se cambian y se leen", async () => {
    const p = await as("platformAdmin");
    // sin el campo: lista vacía (rubros y clientes de antes)
    const plain = await p.write("POST", "/api/platform/business-types", baseType("prueba-h0"));
    expect(plain.statusCode).toBe(201);
    expect(plain.json().hiddenPages).toEqual([]);
    expect((await admin.query("SELECT hidden_pages FROM business_types WHERE key = 'prueba-h0'")).rows[0].hidden_pages).toEqual([]);

    const created = await p.write("POST", "/api/platform/business-types", baseType("prueba-h1", { hiddenPages: ["metrics", "knowledge"] }));
    expect(created.statusCode).toBe(201);
    const t = BusinessType.parse(created.json());
    expect(t.hiddenPages).toEqual(["metrics", "knowledge"]);
    const listed = (await p.get("/api/platform/business-types")).json().find((x: BusinessType) => x.key === "prueba-h1");
    expect(listed.hiddenPages).toEqual(["metrics", "knowledge"]);

    const put = await p.write("PUT", `/api/platform/business-types/${t.id}`, baseType("prueba-h1", { hiddenPages: ["metrics", "policies", "knowledge"] }));
    expect(put.statusCode).toBe(200);
    expect(put.json().hiddenPages).toEqual(["metrics", "policies", "knowledge"]);
    const cleared = await p.write("PUT", `/api/platform/business-types/${t.id}`, baseType("prueba-h1"));
    expect(cleared.json().hiddenPages).toEqual([]);
  });

  it("páginas ocultas inválidas: 400 (desconocida, repetida, no lista); el CHECK de la base también las rechaza", async () => {
    const p = await as("platformAdmin");
    const bad = (hiddenPages: unknown) => p.write("POST", "/api/platform/business-types", baseType("prueba-h2", { hiddenPages }));
    expect((await bad(["agenda"])).statusCode).toBe(400); // lo esencial no se oculta
    expect((await bad(["metrics", "metrics"])).statusCode).toBe(400);
    expect((await bad(["hours"])).statusCode).toBe(400); // el chat las necesita: no se ocultan
    expect((await bad(["webChat"])).statusCode).toBe(400);
    expect((await bad("metrics")).statusCode).toBe(400);
    expect((await bad([null])).statusCode).toBe(400);
    expect((await admin.query("SELECT 1 FROM business_types WHERE key = 'prueba-h2'")).rowCount).toBe(0);

    // la base no confía en la API
    const insert = (pages: string) =>
      admin.query(
        `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults, hidden_pages)
         VALUES ('prueba-sql', 'x', 'x', 'staff', '{}'::jsonb, '{}'::jsonb, ${pages})`,
      );
    await expect(insert("ARRAY['agenda']")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("ARRAY['metrics','metrics']")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("ARRAY['metrics', NULL]::text[]")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("ARRAY['hours']")).rejects.toMatchObject({ code: "23514" });
    await expect(insert("ARRAY['metrics','webChat']")).rejects.toMatchObject({ code: "23514" });
    await insert("ARRAY['metrics','policies']");
    expect((await admin.query("SELECT hidden_pages FROM business_types WHERE key = 'prueba-sql'")).rows[0].hidden_pages).toEqual(["metrics", "policies"]);
  });

  it("la migración 0021 quita 'hours' y 'webChat' de los rubros existentes y deja el CHECK de 3 valores", async () => {
    const sql = readFileSync(new URL("../../../../packages/db/migrations/0021_paginas-ocultables.sql", import.meta.url), "utf8");
    // se vuelve al estado anterior a 0021 (CHECK de 5 valores) con un rubro que traía valores viejos, y se reaplica el archivo
    await admin.query("ALTER TABLE business_types DROP CONSTRAINT business_types_hidden_pages_check");
    try {
      await admin.query(
        `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults, hidden_pages)
         VALUES ('prueba-mig', 'x', 'x', 'staff', '{}'::jsonb, '{}'::jsonb, ARRAY['hours','metrics','webChat','policies'])`,
      );
      await admin.query(sql.replace("DROP CONSTRAINT", "DROP CONSTRAINT IF EXISTS"));
      expect((await admin.query("SELECT hidden_pages FROM business_types WHERE key = 'prueba-mig'")).rows[0].hidden_pages).toEqual(["metrics", "policies"]);
      await expect(admin.query("UPDATE business_types SET hidden_pages = ARRAY['hours'] WHERE key = 'prueba-mig'")).rejects.toMatchObject({ code: "23514" });
    } finally {
      await admin.query("DELETE FROM business_types WHERE key = 'prueba-mig'");
    }
  });

  it("un rubro con negocios no se borra: se desactiva", async () => {
    const p = await as("platformAdmin");
    const res = await p.write("DELETE", `/api/platform/business-types/${await typeId("salon")}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe("type_in_use");
  });
});

describe("alta de negocios con rubro", () => {
  const create = async (name: string, key: string, body: Record<string, unknown> = {}) => {
    const p = await as("platformAdmin");
    const res = await p.write("POST", "/api/platform/businesses", {
      name: `Rubros HH ${name}`,
      businessTypeId: await typeId(key),
      owner: OWNER(name),
      ...body,
    });
    expect(res.statusCode, res.body).toBe(201);
    return PlatformBusiness.parse(res.json());
  };

  it("con profesionales, en pesos y en dólares: horario, políticas, chat, agente y servicios del rubro", async () => {
    const cl = await create("tec-cl", "tecnologia");
    expect(cl.businessType).toMatchObject({ key: "tecnologia", name: "Servicios de Tecnología", nameEn: "Technology services" });
    const services = await admin.query("SELECT name, price, resource_kind, duration_min FROM services WHERE tenant_id = $1 ORDER BY name", [cl.id]);
    expect(services.rows).toEqual([
      { name: "Diagnóstico técnico", price: 25000, resource_kind: "staff", duration_min: 60 },
      { name: "Instalación y configuración", price: 45000, resource_kind: "staff", duration_min: 120 },
      { name: "Reunión de asesoría", price: null, resource_kind: "staff", duration_min: 30 },
      { name: "Soporte remoto", price: 20000, resource_kind: "staff", duration_min: 45 },
    ]);
    const staff = await admin.query("SELECT name, kind FROM resources WHERE tenant_id = $1", [cl.id]);
    expect(staff.rows).toEqual([{ name: "Dueño tec-cl", kind: "staff" }]);
    const links = await admin.query("SELECT count(*)::int AS n FROM service_resources WHERE tenant_id = $1", [cl.id]);
    expect(links.rows[0].n).toBe(4);
    const rules = await admin.query("SELECT weekday, start_time::text FROM availability_rules WHERE tenant_id = $1 ORDER BY weekday", [cl.id]);
    expect(rules.rows.map((r) => r.weekday)).toEqual([1, 2, 3, 4, 5]);
    expect(rules.rows[0].start_time).toBe("09:00:00");
    const loc = await admin.query("SELECT chat_settings, chat_enabled, agent_instructions, agent_instructions_en FROM locations WHERE tenant_id = $1", [cl.id]);
    expect(loc.rows[0]).toMatchObject({ chat_enabled: false, chat_settings: { palette: "pacifico" } });
    expect(loc.rows[0].agent_instructions).toContain("remota");
    expect(loc.rows[0].agent_instructions_en).toContain("remote");

    const us = await create("tec-us", "tecnologia", { country: "US" });
    const usd = await admin.query("SELECT name, price FROM services WHERE tenant_id = $1 AND price IS NOT NULL ORDER BY name", [us.id]);
    expect(usd.rows).toEqual([
      { name: "Diagnóstico técnico", price: 3000 },
      { name: "Instalación y configuración", price: 5500 },
      { name: "Soporte remoto", price: 2500 },
    ]);
  });

  it("con mesas (restaurante): 5 mesas con su capacidad, servicios por mesa con duración según el grupo y políticas", async () => {
    const r = await create("resto", "restaurante");
    const tables = await admin.query(
      "SELECT name, kind, capacity_min, capacity_max, sort_order FROM resources WHERE tenant_id = $1 ORDER BY sort_order",
      [r.id],
    );
    expect(tables.rows).toEqual([
      { name: "Mesa 1", kind: "table", capacity_min: 1, capacity_max: 2, sort_order: 1 },
      { name: "Mesa 2", kind: "table", capacity_min: 1, capacity_max: 2, sort_order: 2 },
      { name: "Mesa 3", kind: "table", capacity_min: 2, capacity_max: 4, sort_order: 3 },
      { name: "Mesa 4", kind: "table", capacity_min: 2, capacity_max: 4, sort_order: 4 },
      { name: "Mesa 5", kind: "table", capacity_min: 4, capacity_max: 6, sort_order: 5 },
    ]);
    const svc = await admin.query(
      "SELECT name, resource_kind, duration_min, buffer_after_min, duration_rules, price FROM services WHERE tenant_id = $1 ORDER BY name",
      [r.id],
    );
    expect(svc.rows).toEqual([
      { name: "Mesa almuerzo", resource_kind: "table", duration_min: 90, buffer_after_min: 15, duration_rules: [{ party_max: 2, min: 75 }, { party_max: 6, min: 105 }], price: null },
      { name: "Mesa cena", resource_kind: "table", duration_min: 120, buffer_after_min: 15, duration_rules: [{ party_max: 2, min: 90 }, { party_max: 6, min: 135 }], price: null },
    ]);
    const links = await admin.query("SELECT count(*)::int AS n FROM service_resources WHERE tenant_id = $1", [r.id]);
    expect(links.rows[0].n).toBe(10);
    const pol = await admin.query("SELECT slot_interval_min, max_party_size, pacing_max_covers, auto_confirm FROM booking_policies WHERE tenant_id = $1", [r.id]);
    expect(pol.rows).toEqual([{ slot_interval_min: 15, max_party_size: 6, pacing_max_covers: 20, auto_confirm: true }]);
    const days = await admin.query("SELECT weekday FROM availability_rules WHERE tenant_id = $1 ORDER BY weekday", [r.id]);
    expect(days.rows.map((d) => d.weekday)).toEqual([0, 2, 3, 4, 5, 6]);
    // las mesas quedan en el sitio (trigger de resource_locations)
    const rl = await admin.query("SELECT count(*)::int AS n FROM resource_locations WHERE tenant_id = $1", [r.id]);
    expect(rl.rows[0].n).toBe(5);
  });

  it("un rubro con datos dañados no crea nada: ni negocio ni organización ni cuenta", async () => {
    const p = await as("platformAdmin");
    await admin.query(
      `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults)
       VALUES ('prueba-mala', 'Mala', 'Bad', 'staff', '{"es":{"one":"a","other":"b"},"en":{"one":"a","other":"b"}}', '{"hours": 3}')`,
    );
    const res = await p.write("POST", "/api/platform/businesses", {
      name: "Rubros HH mala",
      businessTypeId: await typeId("prueba-mala"),
      owner: OWNER("mala"),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().reason).toBe("type_invalid");
    expect((await admin.query("SELECT 1 FROM tenants WHERE name = 'Rubros HH mala'")).rowCount).toBe(0);
    expect((await authDb.query(`SELECT 1 FROM "user" WHERE email = $1`, [OWNER("mala").email])).rowCount).toBe(0);
    // el listado la sigue mostrando para poder corregirla
    const list = (await p.get("/api/platform/business-types")).json();
    expect(list.some((t: { key: string }) => t.key === "prueba-mala")).toBe(true);
  });

  it("si falla al aplicar el rubro, no queda el negocio, ni la organización, ni la cuenta nueva (atomicidad)", async () => {
    const p = await as("platformAdmin");
    const bad = baseType("prueba-falla", {
      defaults: { ...baseType("x").defaults, services: [{ name: "Falla", nameEn: "Fail", description: "", descriptionEn: "", durationMin: 30, price: null }] },
    });
    expect((await p.write("POST", "/api/platform/business-types", bad)).statusCode).toBe(201);
    // el tipo es válido; lo que falla es la base, en medio de la transacción
    await admin.query(`
      CREATE FUNCTION falla_a_proposito() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.name = 'Falla' THEN RAISE EXCEPTION 'falla a propósito'; END IF; RETURN NEW; END $$`);
    await admin.query("CREATE TRIGGER falla_a_proposito BEFORE INSERT ON services FOR EACH ROW EXECUTE FUNCTION falla_a_proposito()");

    const orgsBefore = (await authDb.query("SELECT count(*)::int AS n FROM organization")).rows[0].n;
    const res = await p.write("POST", "/api/platform/businesses", {
      name: "Rubros HH atomico",
      businessTypeId: await typeId("prueba-falla"),
      owner: OWNER("atomico"),
    });
    expect(res.statusCode).toBe(500);
    expect((await admin.query("SELECT 1 FROM tenants WHERE name = 'Rubros HH atomico'")).rowCount).toBe(0);
    expect((await admin.query("SELECT 1 FROM locations WHERE name = 'Rubros HH atomico'")).rowCount).toBe(0);
    expect((await authDb.query("SELECT count(*)::int AS n FROM organization")).rows[0].n).toBe(orgsBefore);
    expect((await authDb.query(`SELECT 1 FROM organization WHERE name = 'Rubros HH atomico'`)).rowCount).toBe(0);
    expect((await authDb.query(`SELECT 1 FROM "user" WHERE email = $1`, [OWNER("atomico").email])).rowCount).toBe(0);
    expect(authEmail.lastTo(OWNER("atomico").email)).toBeUndefined();
  });
});

describe("el rubro en el negocio", () => {
  it("GET /api/merchant/business trae el rubro y cómo se llama a quien atiende", async () => {
    const v = await as("valeria");
    const res = await v.get("/api/merchant/business");
    expect(res.statusCode).toBe(200);
    expect(res.json().businessType).toEqual({
      key: "salon",
      name: "Salón de belleza",
      nameEn: "Hair salon",
      bookingModel: "staff",
      staffLabel: { es: { one: "Estilista", other: "Estilistas" }, en: { one: "Stylist", other: "Stylists" } },
      hiddenPages: [],
    });
  });

  it("la configuración del negocio trae las páginas que su rubro oculta", async () => {
    const p = await as("platformAdmin");
    const res = await p.write("POST", "/api/platform/business-types", baseType("prueba-menu", { hiddenPages: ["metrics", "knowledge"] }));
    expect(res.statusCode).toBe(201);
    const { id } = res.json();
    const original = (await admin.query("SELECT business_type_id FROM tenants WHERE id = $1", [AURORA.tenant])).rows[0].business_type_id;
    await admin.query("UPDATE tenants SET business_type_id = $2 WHERE id = $1", [AURORA.tenant, id]);
    try {
      const v = await as("valeria");
      expect((await v.get("/api/merchant/business")).json().businessType.hiddenPages).toEqual(["metrics", "knowledge"]);
    } finally {
      await admin.query("UPDATE tenants SET business_type_id = $2 WHERE id = $1", [AURORA.tenant, original]);
    }
  });

  it("módulos del rubro: se editan por la API; errores claros (desconocido, sin reservas, repetidos)", async () => {
    const p = await as("platformAdmin");
    const created = await p.write("POST", "/api/platform/business-types", baseType("prueba-mod", { modules: ["booking", "orders"] }));
    expect(created.statusCode).toBe(201);
    expect(created.json().modules).toEqual(["booking", "orders"]);
    const id = created.json().id;
    expect((await p.write("PUT", `/api/platform/business-types/${id}`, baseType("prueba-mod", { modules: ["booking"] }))).json().modules).toEqual(["booking"]);
    expect((await p.get("/api/platform/business-types")).json().find((t: { key: string }) => t.key === "prueba-mod").modules).toEqual(["booking"]);
    // sin indicar: solo reservas
    expect((await p.write("PUT", `/api/platform/business-types/${id}`, baseType("prueba-mod"))).json().modules).toEqual(["booking"]);
    for (const modules of [[], ["orders"], ["booking", "orders", "orders"], ["booking", "pedidos"]]) {
      const res = await p.write("PUT", `/api/platform/business-types/${id}`, baseType("prueba-mod", { modules }));
      expect([JSON.stringify(modules), res.statusCode, res.json().error]).toEqual([JSON.stringify(modules), 400, "invalid_input"]);
      expect(res.json().issues[0].path).toMatch(/^modules/);
    }
    expect((await p.write("PUT", `/api/platform/business-types/${id}`, baseType("prueba-mod", { modules: ["orders"] }))).json().issues[0].message).toBe("El módulo de reservas es obligatorio");
    expect((await p.get("/api/platform/business-types")).json().find((t: { key: string }) => t.key === "prueba-mod").modules).toEqual(["booking"]);
  });

  it("el prompt del agente nombra el rubro del negocio", async () => {
    const settings = await withTenant(app, AURORA.tenant, (tx) => getAgentSettings(tx, AURORA.location));
    expect(settings?.businessType).toBe("Salón de belleza");
    const runner = new AgentRunner({ db: app, bookings: undefined as never, llm: undefined as never, model: "x" });
    const prompt = runner.systemPrompt({ channel: "web" } as never, settings!);
    expect(prompt.map((b) => b.text).join("\n")).toContain("Información del negocio (Salón de belleza):");
  });
});
