import { randomUUID } from "node:crypto";
import {
  MAX_MENU_CATEGORIES,
  MAX_MENU_PRICE,
  MenuTree,
  Order,
  OrderCount,
  OrderDetail,
  OrderList,
  OrderSettingsInfo,
} from "@hablahora/contracts";
import { createBusinessRecords, MemoryEmailSender, OrderService } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";
import { enableOrders, ORDER_TABLES, type TestMenu } from "../../../../test/support/orders.js";

/**
 * API del menú y de los pedidos (/api/merchant/menu, /orders): permisos por rol, guardia de origen, aislamiento
 * entre negocios y sitios, validación estricta, máquina de estados por HTTP y módulo apagado.
 */

type Biz = { tenantId: string; locationId: string };

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let svc: OrderService; // para preparar datos, como lo haría el chat
let P: TestMenu; // Aurora Providencia
let N: TestMenu; // Aurora Norte (mismo negocio, otro sitio)
let other: Biz & { menu: TestMenu }; // otro negocio
const A: Biz = { tenantId: AURORA.tenant, locationId: AURORA.location };
const AN: Biz = { tenantId: AURORA.tenant, locationId: AURORA_NORTE.location };
const NORTE = AURORA_NORTE.location;
const unknownId = () => randomUUID();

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
  svc = new OrderService({ db: app });
  server = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN] } });
  const [{ id: typeId }] = (await admin.query("SELECT id FROM business_types WHERE key = 'restaurante'")).rows;
  const r = await createBusinessRecords(admin, {
    name: "Otro restaurante rutas",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `ped-rutas-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    businessTypeId: typeId,
  });
  other = { ...r, menu: null as never };
});

afterAll(async () => {
  const id = other.tenantId;
  for (const table of [...ORDER_TABLES, "conversations", "customers", "service_resources", "services", "booking_policies", "availability_rules", "resources", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin); // también borra los pedidos y la carta de Aurora
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: A.tenantId, slug: AURORA.slug });
  for (const table of ORDER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [other.tenantId]);
  await admin.query("DELETE FROM conversations WHERE tenant_id = $1", [other.tenantId]);
  P = await enableOrders(admin, svc, A, {});
  N = await enableOrders(admin, svc, AN, { items: [{ name: "Pizza Norte" }] });
  other.menu = await enableOrders(admin, svc, other, { items: [{ name: "Plato del otro negocio" }] });
});

/** Consola con sesión; `site` fija x-location-id; `origin: null` = sin cabecera. */
async function login(who: keyof typeof AURORA_USERS) {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD)).statusCode).toBe(200);
  const send = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown, o: { site?: string; origin?: string | null } = {}) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }), ...(o.site ? { "x-location-id": o.site } : {}) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    send,
    get: (url: string, site?: string) => send("GET", url, undefined, { site }),
    post: (url: string, payload: unknown = {}, site?: string) => send("POST", url, payload, { site }),
    patch: (url: string, payload: unknown, site?: string) => send("PATCH", url, payload, { site }),
    put: (url: string, payload: unknown, site?: string) => send("PUT", url, payload, { site }),
    del: (url: string, site?: string) => send("DELETE", url, undefined, { site }),
  };
}
const valeria = () => login("valeria"); // merchant_admin
const camila = () => login("camila"); // merchant_staff

let seq = 0;
/** Un pedido confirmado (estado `new`) de un sitio, hecho como lo haría el chat. */
async function placeOrder(b: Biz, menu: TestMenu) {
  const n = ++seq;
  const { rows: cu } = await admin.query(
    "INSERT INTO customers (tenant_id, phone_e164, email, name) VALUES ($1, $2, $3, 'Ana Pérez') RETURNING id",
    [b.tenantId, `+569${String(30000000 + n)}`, `cliente${n}-${randomUUID().slice(0, 6)}@x.test`],
  );
  const { rows: cv } = await admin.query(
    "INSERT INTO conversations (tenant_id, location_id, channel, external_id, customer_id) VALUES ($1, $2, 'web', $3, $4) RETURNING id",
    [b.tenantId, b.locationId, randomUUID(), cu[0].id],
  );
  const ctx = { tenantId: b.tenantId, locationId: b.locationId, conversationId: cv[0].id as string, channel: "web" as const, customerId: cu[0].id as string };
  const q = await svc.quote(ctx, { type: "pickup", items: [{ itemId: menu.margarita, quantity: 2, optionIds: [menu.grande, menu.queso] }] });
  if (!q.ok) throw new Error(`quote falló: ${q.reason}`);
  const c = await svc.confirm(ctx, q.order.id);
  if (!c.ok) throw new Error(`confirm falló: ${c.reason}`);
  return { order: c.order, ctx, draftOnly: q.order };
}
const draftOf = async (b: Biz, menu: TestMenu) => {
  const { rows: cv } = await admin.query(
    "INSERT INTO conversations (tenant_id, location_id, channel, external_id) VALUES ($1, $2, 'web', $3) RETURNING id",
    [b.tenantId, b.locationId, randomUUID()],
  );
  const { rows: cu } = await admin.query(
    "INSERT INTO customers (tenant_id, phone_e164, name) VALUES ($1, $2, 'Borrador') RETURNING id",
    [b.tenantId, `+569${String(40000000 + ++seq)}`],
  );
  await admin.query("UPDATE conversations SET customer_id = $2 WHERE id = $1", [cv[0].id, cu[0].id]);
  const q = await svc.quote({ tenantId: b.tenantId, locationId: b.locationId, conversationId: cv[0].id, channel: "web", customerId: cu[0].id }, { type: "pickup", items: [{ itemId: menu.bebida, quantity: 1, optionIds: [] }] });
  if (!q.ok) throw new Error(`quote falló: ${q.reason}`);
  return q.order;
};

const M = "/api/merchant/menu";
const O = "/api/merchant/orders";

// ---------------------------------------------------------------------

describe("permisos", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const ROUTES: [string, string, unknown?][] = [
    ["GET", M],
    ["POST", `${M}/categories`, { name: "X" }],
    ["PATCH", `${M}/categories/${id}`, { name: "X" }],
    ["DELETE", `${M}/categories/${id}`],
    ["POST", `${M}/items`, { categoryId: id, name: "X", price: 1 }],
    ["PATCH", `${M}/items/${id}`, { name: "X" }],
    ["DELETE", `${M}/items/${id}`],
    ["POST", `${M}/items/${id}/sold-out`, { soldOut: true }],
    ["POST", `${M}/items/${id}/option-groups`, { name: "X" }],
    ["PATCH", `${M}/option-groups/${id}`, { name: "X" }],
    ["DELETE", `${M}/option-groups/${id}`],
    ["POST", `${M}/option-groups/${id}/options`, { name: "X" }],
    ["PATCH", `${M}/options/${id}`, { name: "X" }],
    ["DELETE", `${M}/options/${id}`],
    ["GET", `${O}/settings`],
    ["PUT", `${O}/settings`, { prepMinutes: 10 }],
    ["PATCH", `${O}/settings`, { prepMinutes: 10 }],
    ["POST", `${O}/accepting`, { accepting: true }],
    ["GET", O],
    ["GET", `${O}/count`],
    ["GET", `${O}/${id}`],
    ["POST", `${O}/${id}/status`, { status: "preparing" }],
  ];

  it("anónimo: 401 en todas las rutas", async () => {
    for (const [method, url, payload] of ROUTES) {
      const res = await server.app.inject({ method: method as any, url, headers: { origin: ORIGIN }, ...(payload ? { payload: payload as any } : {}) });
      expect([method, url, res.statusCode]).toEqual([method, url, 401]);
    }
  });

  it("guardia de origen: las escrituras desde otro origen o sin origen se rechazan (también las del equipo)", async () => {
    for (const who of [valeria, camila]) {
      const u = await who();
      for (const origin of ["https://malo.example", null]) {
        for (const [method, url, payload] of ROUTES.filter(([m]) => m !== "GET")) {
          const res = await u.send(method as any, url, payload, { origin });
          expect([method, url, res.statusCode, res.json().error]).toEqual([method, url, 403, "forbidden_origin"]);
        }
      }
      expect((await u.get(M)).statusCode).toBe(200); // leer no pide origen
    }
  });

  it("el equipo lee la carta, los ajustes y los pedidos, pero no edita la carta ni los ajustes", async () => {
    const { order } = await placeOrder(A, P);
    const c = await camila();
    expect((await c.get(M)).statusCode).toBe(200);
    expect(OrderSettingsInfo.parse((await c.get(`${O}/settings`)).json()).settings.enabled).toBe(true);
    expect((await c.get(O)).statusCode).toBe(200);
    expect((await c.get(`${O}/count`)).statusCode).toBe(200);
    expect((await c.get(`${O}/${order.id}`)).statusCode).toBe(200);
    const forbidden = ROUTES.filter(([m, u]) => m !== "GET" && !u.endsWith("/sold-out") && !u.endsWith("/accepting") && !u.endsWith("/status"));
    for (const [method, url, payload] of forbidden) {
      const res = await c.send(method as any, url, payload);
      expect([method, url, res.statusCode]).toEqual([method, url, 403]);
    }
    // nada cambió
    expect(MenuTree.parse((await c.get(M)).json()).categories[0].items.map((i) => i.name)).toContain("Margarita");
  });

  it("el equipo puede cambiar estados, el interruptor y 'agotado hoy'", async () => {
    const { order } = await placeOrder(A, P);
    const c = await camila();
    const sold = await c.post(`${M}/items/${P.bebida}/sold-out`, { soldOut: true });
    expect(sold.statusCode).toBe(200);
    expect(sold.json()).toMatchObject({ id: P.bebida, soldOut: true });
    expect((await c.post(`${M}/items/${P.bebida}/sold-out`, { soldOut: false })).json().soldOut).toBe(false);
    const acc = await c.post(`${O}/accepting`, { accepting: false });
    expect(acc.statusCode).toBe(200);
    expect(OrderSettingsInfo.parse(acc.json()).settings.accepting).toBe(false);
    const st = await c.post(`${O}/${order.id}/status`, { status: "preparing" });
    expect(st.statusCode).toBe(200);
    expect(OrderDetail.parse(st.json()).status).toBe("preparing");
  });
});

// ---------------------------------------------------------------------

describe("carta", () => {
  it("el administrador arma la carta completa y la ve (también lo inactivo)", async () => {
    const v = await valeria();
    const cat = await v.post(`${M}/categories`, { name: "Postres", nameEn: "Desserts", sortOrder: 9 });
    expect(cat.statusCode).toBe(201);
    const catId = cat.json().id;
    const item = await v.post(`${M}/items`, { categoryId: catId, name: "Flan", price: 3500, isActive: false });
    expect(item.statusCode).toBe(201);
    expect(item.json()).toMatchObject({ name: "Flan", price: 3500, isActive: false, soldOut: false, optionGroups: [] });
    const group = await v.post(`${M}/items/${item.json().id}/option-groups`, { name: "Salsa", minSelect: 0, maxSelect: 2 });
    expect(group.statusCode).toBe(201);
    expect(group.json()).toMatchObject({ itemId: item.json().id, minSelect: 0, maxSelect: 2, options: [] });
    const opt = await v.post(`${M}/option-groups/${group.json().id}/options`, { name: "Caramelo", priceDelta: 500 });
    expect(opt.statusCode).toBe(201);
    expect(opt.json()).toMatchObject({ groupId: group.json().id, priceDelta: 500, isActive: true });

    const tree = MenuTree.parse((await v.get(M)).json());
    const postres = tree.categories.find((c) => c.id === catId)!;
    expect(postres.items[0].optionGroups[0].options[0].name).toBe("Caramelo");
    expect(postres.items[0].isActive).toBe(false); // lo inactivo también se ve en la consola

    // cambios
    expect((await v.patch(`${M}/categories/${catId}`, { isActive: false })).json().isActive).toBe(false);
    expect((await v.patch(`${M}/items/${item.json().id}`, { price: 4000, soldOut: true })).json()).toMatchObject({ price: 4000, soldOut: true });
    expect((await v.patch(`${M}/option-groups/${group.json().id}`, { minSelect: 1, maxSelect: 1 })).json()).toMatchObject({ minSelect: 1, maxSelect: 1 });
    expect((await v.patch(`${M}/options/${opt.json().id}`, { priceDelta: 0, isActive: false })).json()).toMatchObject({ priceDelta: 0, isActive: false });

    // bajas: 204; borrar la categoría se lleva sus productos
    expect((await v.del(`${M}/options/${opt.json().id}`)).statusCode).toBe(204);
    expect((await v.del(`${M}/options/${opt.json().id}`)).statusCode).toBe(404);
    expect((await v.del(`${M}/option-groups/${group.json().id}`)).statusCode).toBe(204);
    expect((await v.del(`${M}/items/${item.json().id}`)).statusCode).toBe(204);
    expect((await v.del(`${M}/categories/${catId}`)).statusCode).toBe(204);
    expect(MenuTree.parse((await v.get(M)).json()).categories.some((c) => c.id === catId)).toBe(false);
  });

  it("validación estricta: campos desconocidos, ids, precios, tamaños y mínimos/máximos", async () => {
    const v = await valeria();
    const bad = async (res: Awaited<ReturnType<typeof v.post>>, status: number, path?: string) => {
      expect(res.statusCode).toBe(status);
      if (status === 400) {
        expect(res.json().error).toBe("invalid_input");
        if (path) expect(res.json().issues.map((i: { path: string }) => i.path)).toContain(path);
      }
    };
    await bad(await v.post(`${M}/categories`, { name: "X", extra: 1 }), 400);
    await bad(await v.post(`${M}/categories`, { name: "   " }), 400, "name");
    await bad(await v.post(`${M}/categories`, { name: "x".repeat(81) }), 400, "name");
    await bad(await v.post(`${M}/categories`, { name: "X", sortOrder: -1 }), 400, "sortOrder");
    await bad(await v.post(`${M}/items`, { categoryId: P.categoryId, name: "X", price: -1 }), 400, "price");
    await bad(await v.post(`${M}/items`, { categoryId: P.categoryId, name: "X", price: MAX_MENU_PRICE + 1 }), 400, "price");
    await bad(await v.post(`${M}/items`, { categoryId: P.categoryId, name: "X", price: 10.5 }), 400, "price");
    await bad(await v.post(`${M}/items`, { categoryId: "no-es-uuid", name: "X", price: 1 }), 400, "categoryId");
    await bad(await v.post(`${M}/items`, { categoryId: P.categoryId, name: "X", price: 1, description: "d".repeat(501) }), 400, "description");
    await bad(await v.post(`${M}/items`, { categoryId: P.categoryId, name: "X" }), 400, "price");
    expect((await v.post(`${M}/items`, { categoryId: P.categoryId, name: "Tope", price: MAX_MENU_PRICE })).statusCode).toBe(201);
    await bad(await v.post(`${M}/items/${P.bebida}/option-groups`, { name: "G", minSelect: 3, maxSelect: 2 }), 400, "maxSelect");
    await bad(await v.post(`${M}/items/${P.bebida}/option-groups`, { name: "G", maxSelect: 0 }), 400, "maxSelect");
    await bad(await v.post(`${M}/items/${P.bebida}/option-groups`, { name: "G", maxSelect: 21 }), 400, "maxSelect");
    await bad(await v.post(`${M}/items/${P.bebida}/option-groups`, { name: "G", itemId: unknownId() }), 400, "itemId"); // no coincide con la ruta
    await bad(await v.post(`${M}/option-groups/${P.mediana}/options`, { name: "O", groupId: unknownId() }), 400, "groupId");
    await bad(await v.post(`${M}/option-groups/${P.mediana}/options`, { name: "O", priceDelta: -5 }), 400, "priceDelta");
    await bad(await v.patch(`${M}/items/${P.bebida}`, { sortOrder: "uno" }), 400, "sortOrder");
    await bad(await v.patch(`${M}/items/${P.bebida}`, { desconocido: true }), 400);
    await bad(await v.patch(`${M}/options/${P.queso}`, { groupId: unknownId() }), 400); // no se mueve una opción de grupo

    // el máximo no puede quedar bajo el mínimo guardado: lo revisa el motor (422)
    const groups = MenuTree.parse((await v.get(M)).json()).categories[0].items.find((i) => i.id === P.margarita)!.optionGroups;
    const extras = groups.find((g) => g.name === "Extras")!; // 0..2
    const tam = groups.find((g) => g.name === "Tamaño")!; // 1..1
    const r = await v.patch(`${M}/option-groups/${extras.id}`, { maxSelect: 1, minSelect: 0 });
    expect(r.statusCode).toBe(200);
    const low = await v.patch(`${M}/option-groups/${tam.id}`, { minSelect: 2 });
    expect(low.statusCode).toBe(422);
    expect(low.json()).toMatchObject({ error: "unprocessable", reason: "invalid_order" });
    expect((await v.get(M)).json().categories[0].items.find((i: { id: string }) => i.id === P.margarita).optionGroups.find((g: { id: string }) => g.id === tam.id).minSelect).toBe(1);
  });

  it("ids mal formados y objetos que no existen: 404 con motivo; categoría inexistente al crear un producto: 404", async () => {
    const v = await valeria();
    for (const [method, url, payload] of [
      ["PATCH", `${M}/categories/no-es-uuid`, { name: "X" }],
      ["DELETE", `${M}/items/123`],
      ["POST", `${M}/items/xx/sold-out`, { soldOut: true }],
      ["POST", `${M}/items/xx/option-groups`, { name: "G" }],
      ["PATCH", `${M}/options/xx`, { name: "G" }],
    ] as [string, string, unknown?][]) {
      const res = await v.send(method as any, url, payload);
      expect([method, url, res.statusCode, res.json().reason]).toEqual([method, url, 404, "not_found"]);
    }
    for (const [method, url, payload] of [
      ["PATCH", `${M}/categories/${unknownId()}`, { name: "X" }],
      ["DELETE", `${M}/categories/${unknownId()}`],
      ["PATCH", `${M}/items/${unknownId()}`, { name: "X" }],
      ["DELETE", `${M}/items/${unknownId()}`],
      ["POST", `${M}/items/${unknownId()}/option-groups`, { name: "G" }],
      ["PATCH", `${M}/option-groups/${unknownId()}`, { name: "G" }],
      ["POST", `${M}/option-groups/${unknownId()}/options`, { name: "O" }],
      ["DELETE", `${M}/options/${unknownId()}`],
    ] as [string, string, unknown?][]) {
      const res = await v.send(method as any, url, payload);
      expect([method, url, res.statusCode]).toEqual([method, url, 404]);
    }
    expect((await v.post(`${M}/items`, { categoryId: unknownId(), name: "X", price: 1 })).statusCode).toBe(404);
    expect((await v.patch(`${M}/items/${P.bebida}`, { categoryId: unknownId() })).statusCode).toBe(404);
  });

  it("el tamaño de la carta tiene tope (409 menu_limit_reached)", async () => {
    const v = await valeria();
    const have = (await admin.query("SELECT count(*)::int AS n FROM menu_categories WHERE location_id = $1", [A.locationId])).rows[0].n;
    for (let i = have; i < MAX_MENU_CATEGORIES; i++) {
      await admin.query("INSERT INTO menu_categories (tenant_id, location_id, name) VALUES ($1, $2, $3)", [A.tenantId, A.locationId, `Cat ${i}`]);
    }
    const res = await v.post(`${M}/categories`, { name: "Una más" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "menu_limit_reached" });
    // el otro sitio tiene su propio cupo
    expect((await v.post(`${M}/categories`, { name: "En Norte" }, NORTE)).statusCode).toBe(201);
  });
});

// ---------------------------------------------------------------------

describe("aislamiento entre negocios y sitios", () => {
  it("la carta es del sitio elegido; otro sitio u otro negocio no se ve ni se toca", async () => {
    const v = await valeria();
    const names = (tree: unknown) => MenuTree.parse(tree).categories.flatMap((c) => c.items.map((i) => i.name));
    expect(names((await v.get(M)).json())).toContain("Margarita");
    expect(names((await v.get(M)).json())).not.toContain("Pizza Norte");
    expect(names((await v.get(M, NORTE)).json())).toEqual(expect.arrayContaining(["Pizza Norte"]));
    expect(names((await v.get(M, NORTE)).json())).not.toContain("Margarita");
    expect(names((await v.get(M)).json())).not.toContain("Plato del otro negocio");

    const foreign: [string, string, unknown?][] = [
      ["PATCH", `${M}/categories/${other.menu.categoryId}`, { name: "Hackeada" }],
      ["DELETE", `${M}/categories/${other.menu.categoryId}`],
      ["PATCH", `${M}/items/${other.menu.margarita}`, { price: 1 }],
      ["DELETE", `${M}/items/${other.menu.margarita}`],
      ["POST", `${M}/items/${other.menu.margarita}/sold-out`, { soldOut: true }],
      ["POST", `${M}/items/${other.menu.margarita}/option-groups`, { name: "G" }],
      ["POST", `${M}/items`, { categoryId: other.menu.categoryId, name: "X", price: 1 }],
      ["PATCH", `${M}/options/${other.menu.queso}`, { priceDelta: 1 }],
      ["DELETE", `${M}/options/${other.menu.queso}`],
      ["POST", `${M}/option-groups/${(await admin.query("SELECT group_id FROM menu_options WHERE id = $1", [other.menu.queso])).rows[0].group_id}/options`, { name: "O" }],
      // y los de Aurora Norte, estando en Providencia
      ["PATCH", `${M}/categories/${N.categoryId}`, { name: "Hackeada" }],
      ["PATCH", `${M}/items/${N.margarita}`, { price: 1 }],
      ["DELETE", `${M}/items/${N.margarita}`],
      ["POST", `${M}/items/${N.bebida}/sold-out`, { soldOut: true }],
      ["DELETE", `${M}/options/${N.queso}`],
      ["POST", `${M}/items`, { categoryId: N.categoryId, name: "X", price: 1 }],
    ];
    for (const [method, url, payload] of foreign) {
      const res = await v.send(method as any, url, payload);
      expect([method, url, res.statusCode]).toEqual([method, url, 404]);
    }
    // el personal tampoco puede marcar agotado un producto ajeno
    const c = await camila();
    expect((await c.post(`${M}/items/${other.menu.bebida}/sold-out`, { soldOut: true })).statusCode).toBe(404);
    expect((await c.post(`${M}/items/${N.bebida}/sold-out`, { soldOut: true })).statusCode).toBe(404);

    const after = (await admin.query("SELECT name, price, sold_out FROM menu_items WHERE id = ANY($1) ORDER BY name", [[other.menu.margarita, N.margarita, N.bebida, other.menu.bebida]])).rows;
    expect(after.every((r) => !r.sold_out && r.name !== "X")).toBe(true);
    expect((await admin.query("SELECT 1 FROM menu_categories WHERE id = $1 AND name = 'Hackeada'", [other.menu.categoryId])).rowCount).toBe(0);

    // eligiendo Norte, lo de Norte se edita y lo de Providencia ya no
    expect((await v.patch(`${M}/items/${N.margarita}`, { price: 1234 }, NORTE)).json().price).toBe(1234);
    expect((await v.patch(`${M}/items/${P.margarita}`, { price: 1 }, NORTE)).statusCode).toBe(404);
  });

  it("los pedidos son del sitio elegido; otro sitio u otro negocio: 404", async () => {
    const mine = (await placeOrder(A, P)).order;
    const norte = (await placeOrder(AN, N)).order;
    const foreign = (await placeOrder(other, other.menu)).order;
    const v = await valeria();
    const ids = async (site?: string) => OrderList.parse((await v.get(O, site)).json()).items.map((o) => o.id);
    expect(await ids()).toEqual([mine.id]);
    expect(await ids(NORTE)).toEqual([norte.id]);
    expect(OrderCount.parse((await v.get(`${O}/count`)).json())).toEqual({ count: 1 });
    expect((await v.get(`${O}/${norte.id}`)).statusCode).toBe(404);
    expect((await v.get(`${O}/${norte.id}`, NORTE)).statusCode).toBe(200);
    for (const id of [foreign.id, norte.id]) {
      expect((await v.get(`${O}/${id}`)).json()).toMatchObject({ error: "not_found", reason: "order_not_found" });
      const st = await v.post(`${O}/${id}/status`, { status: "preparing" });
      expect(st.statusCode).toBe(404);
      expect(st.json().reason).toBe("order_not_found");
    }
    const c = await camila();
    expect((await c.post(`${O}/${foreign.id}/status`, { status: "cancelled", reason: "x" })).statusCode).toBe(404);
    expect((await admin.query("SELECT status FROM orders WHERE id = ANY($1) ORDER BY id", [[foreign.id, norte.id]])).rows.every((r) => r.status === "new")).toBe(true);
  });

  it("un x-location-id de otro negocio se rechaza como en el resto de las rutas", async () => {
    const v = await valeria();
    for (const [method, url, payload] of [
      ["GET", M],
      ["GET", `${O}/settings`],
      ["GET", O],
      ["GET", `${O}/count`],
      ["POST", `${M}/categories`, { name: "X" }],
      ["PUT", `${O}/settings`, { prepMinutes: 5 }],
      ["POST", `${O}/accepting`, { accepting: false }],
    ] as [string, string, unknown?][]) {
      const res = await v.send(method as any, url, payload, { site: other.locationId });
      expect([method, url, res.statusCode, res.json().reason]).toEqual([method, url, 404, "no_location"]);
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM menu_categories WHERE name = 'X'")).rows[0].n).toBe(0);
  });
});

// ---------------------------------------------------------------------

describe("ajustes del sitio", () => {
  it("sin fila: valores por defecto (todo apagado)", async () => {
    await admin.query("DELETE FROM order_settings WHERE location_id = $1", [NORTE]);
    const v = await valeria();
    const res = await v.get(`${O}/settings`, NORTE);
    expect(res.statusCode).toBe(200);
    expect(OrderSettingsInfo.parse(res.json())).toEqual({
      settings: { enabled: false, accepting: false, allowedTypes: ["pickup"], prepMinutes: 20, deliveryFee: 0, deliveryMinOrder: 0, deliveryAreas: null, maxOrderTotal: null },
      moduleEnabled: true,
      currency: "CLP",
    });
    expect(Object.keys((await admin.query("SELECT * FROM order_settings WHERE location_id = $1", [NORTE])).rows)).toHaveLength(0); // leer no crea la fila
  });

  it("el administrador cambia los ajustes (PUT y PATCH, parciales); el resultado vuelve completo", async () => {
    const v = await valeria();
    const put = await v.put(`${O}/settings`, { prepMinutes: 45, allowedTypes: ["pickup", "delivery"], deliveryFee: 1500, deliveryAreas: "  Ñuñoa  ", maxOrderTotal: 80000 });
    expect(put.statusCode).toBe(200);
    expect(OrderSettingsInfo.parse(put.json()).settings).toMatchObject({ enabled: true, prepMinutes: 45, allowedTypes: ["pickup", "delivery"], deliveryFee: 1500, deliveryAreas: "Ñuñoa", maxOrderTotal: 80000 });
    const patch = await v.patch(`${O}/settings`, { maxOrderTotal: null, deliveryAreas: "" });
    expect(patch.json().settings).toMatchObject({ maxOrderTotal: null, deliveryAreas: null, prepMinutes: 45 });
    // apagar el sitio apaga también el interruptor diario
    const off = await v.put(`${O}/settings`, { enabled: false });
    expect(off.json().settings).toMatchObject({ enabled: false, accepting: false });
    // es por sitio
    expect((await v.get(`${O}/settings`, NORTE)).json().settings.enabled).toBe(true);
  });

  it("validación estricta", async () => {
    const v = await valeria();
    for (const body of [
      { desconocido: 1 },
      { allowedTypes: [] },
      { allowedTypes: ["pickup", "pickup"] },
      { allowedTypes: ["drone"] },
      { prepMinutes: 481 },
      { prepMinutes: -1 },
      { deliveryFee: -1 },
      { deliveryFee: MAX_MENU_PRICE + 1 },
      { maxOrderTotal: 0 },
      { enabled: "si" },
      { deliveryAreas: "x".repeat(1001) },
    ]) {
      const res = await v.put(`${O}/settings`, body);
      expect([JSON.stringify(body), res.statusCode, res.json().error]).toEqual([JSON.stringify(body), 400, "invalid_input"]);
    }
  });

  it("'Recibiendo pedidos': solo si el sitio está habilitado; validación del cuerpo", async () => {
    const c = await camila();
    expect((await c.post(`${O}/accepting`, { accepting: "x" })).statusCode).toBe(400);
    expect((await c.post(`${O}/accepting`, { accepting: true, otro: 1 })).statusCode).toBe(400);
    expect((await c.post(`${O}/accepting`, { accepting: false })).json().settings.accepting).toBe(false);
    expect((await c.post(`${O}/accepting`, { accepting: true })).json().settings.accepting).toBe(true);
    // un sitio sin ajustes habilitados no recibe pedidos por mucho que se pida
    await admin.query("DELETE FROM order_settings WHERE location_id = $1", [NORTE]);
    const res = await c.post(`${O}/accepting`, { accepting: true }, NORTE);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "conflict", reason: "orders_disabled" });
  });
});

// ---------------------------------------------------------------------

describe("módulo apagado (tenants.modules sin 'orders')", () => {
  it("se lee todo y se siguen atendiendo los pedidos recibidos; no se edita la carta ni se enciende nada", async () => {
    const { order } = await placeOrder(A, P);
    const second = (await placeOrder(A, P)).order;
    await admin.query("UPDATE tenants SET modules = '{booking}' WHERE id = $1", [A.tenantId]);
    try {
      const v = await valeria();
      const c = await camila();
      // lecturas
      expect((await v.get("/api/merchant/business")).json().modules).toEqual(["booking"]);
      expect((await v.get(M)).statusCode).toBe(200);
      expect(OrderSettingsInfo.parse((await v.get(`${O}/settings`)).json()).moduleEnabled).toBe(false);
      expect(OrderList.parse((await v.get(O)).json()).items).toHaveLength(2);
      expect((await v.get(`${O}/count`)).json()).toEqual({ count: 2 });
      expect((await v.get(`${O}/${order.id}`)).statusCode).toBe(200);
      // pedidos ya recibidos: siguen su camino
      expect((await c.post(`${O}/${order.id}/status`, { status: "preparing" })).statusCode).toBe(200);
      expect((await v.post(`${O}/${second.id}/status`, { status: "cancelled", reason: "Cierre" })).statusCode).toBe(200);
      // escrituras de la carta y del interruptor: 409 orders_disabled
      const writes: [string, string, unknown][] = [
        ["POST", `${M}/categories`, { name: "X" }],
        ["PATCH", `${M}/categories/${P.categoryId}`, { name: "X" }],
        ["DELETE", `${M}/categories/${P.categoryId}`, undefined],
        ["POST", `${M}/items`, { categoryId: P.categoryId, name: "X", price: 1 }],
        ["PATCH", `${M}/items/${P.bebida}`, { price: 1 }],
        ["POST", `${M}/items/${P.bebida}/option-groups`, { name: "G" }],
        ["DELETE", `${M}/options/${P.queso}`, undefined],
        ["PUT", `${O}/settings`, { enabled: true }],
        ["PUT", `${O}/settings`, { prepMinutes: 10 }], // el sitio sigue "habilitado": primero hay que apagarlo
      ];
      for (const [method, url, payload] of writes) {
        const res = await v.send(method as any, url, payload);
        expect([method, url, res.statusCode, res.json().reason]).toEqual([method, url, 409, "orders_disabled"]);
      }
      for (const res of [await c.post(`${M}/items/${P.bebida}/sold-out`, { soldOut: true }), await c.post(`${O}/accepting`, { accepting: true })]) {
        expect([res.statusCode, res.json().reason]).toEqual([409, "orders_disabled"]);
      }
      // lo único que se puede hacer en ajustes: apagarlo
      const off = await v.put(`${O}/settings`, { enabled: false, accepting: false });
      expect(off.statusCode).toBe(200);
      expect(off.json().settings.enabled).toBe(false);
      expect((await admin.query("SELECT count(*)::int AS n FROM menu_categories WHERE name = 'X'")).rows[0].n).toBe(0);
    } finally {
      await admin.query("UPDATE tenants SET modules = '{booking,orders}' WHERE id = $1", [A.tenantId]);
    }
  });

  it("negocio suspendido o dado de baja: la consola ya no escribe (suspendido) o no entra (baja)", async () => {
    const { order } = await placeOrder(A, P);
    for (const status of ["suspended", "closed"] as const) {
      await admin.query("UPDATE tenants SET status = $2 WHERE id = $1", [A.tenantId, status]);
      try {
        const v = await valeria();
        const c = await camila();
        const read = await v.get(O);
        expect(read.statusCode).toBe(status === "suspended" ? 200 : 403);
        const st = await c.post(`${O}/${order.id}/status`, { status: "preparing" });
        expect([st.statusCode, st.json().reason]).toEqual([403, status === "suspended" ? "business_suspended" : "business_closed"]);
        expect((await v.post(`${M}/categories`, { name: "X" })).statusCode).toBe(403);
        expect((await c.post(`${O}/accepting`, { accepting: false })).statusCode).toBe(403);
      } finally {
        await admin.query("UPDATE tenants SET status = 'active' WHERE id = $1", [A.tenantId]);
      }
    }
  });
});

// ---------------------------------------------------------------------

describe("pedidos", () => {
  it("lista y detalle: más recientes primero, con ítems congelados e historial; los borradores no aparecen", async () => {
    const first = (await placeOrder(A, P)).order;
    const second = (await placeOrder(A, P)).order;
    const draft = await draftOf(A, P);
    const v = await valeria();
    const list = OrderList.parse((await v.get(O)).json());
    expect(list.items.map((o) => o.id)).toEqual([second.id, first.id]);
    expect(list.items.every((o) => o.status === "new" && o.number !== null)).toBe(true);
    expect((await v.get(`${O}/${draft.id}`)).statusCode).toBe(404);

    const detail = OrderDetail.parse((await v.get(`${O}/${first.id}`)).json());
    expect(detail).toMatchObject({ id: first.id, status: "new", type: "pickup", currency: "CLP" });
    // 2 x (9000 + 3000 grande + 1000 queso), calculado por el motor
    expect(detail.items[0]).toMatchObject({ quantity: 2, unitPrice: 13000, lineTotal: 26000 });
    expect(detail.total).toBe(26000);
    expect(detail.events.map((e) => e.event)).toEqual(["placed"]);
    expect(Order.parse(list.items[0]).items).toHaveLength(1);
  });

  it("filtros por estado (uno, repetido o con comas) y por fecha; rangos y tamaño acotados", async () => {
    const a = (await placeOrder(A, P)).order;
    const b = (await placeOrder(A, P)).order;
    const c = (await placeOrder(A, P)).order;
    const v = await valeria();
    await v.post(`${O}/${b.id}/status`, { status: "preparing" });
    await v.post(`${O}/${c.id}/status`, { status: "cancelled", reason: "Sin stock" });
    const ids = async (qs: string) => OrderList.parse((await v.get(`${O}?${qs}`)).json()).items.map((o) => o.id);
    expect(await ids("status=new")).toEqual([a.id]);
    expect(await ids("status=preparing")).toEqual([b.id]);
    expect((await ids("status=new&status=preparing")).sort()).toEqual([a.id, b.id].sort());
    expect((await ids("status=new,cancelled")).sort()).toEqual([a.id, c.id].sort());
    expect(await ids("limit=1")).toHaveLength(1);

    const hour = 3_600_000;
    const from = new Date(Date.now() - hour).toISOString();
    const to = new Date(Date.now() + hour).toISOString();
    expect(await ids(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).toHaveLength(3);
    expect(await ids(`from=${encodeURIComponent(to)}`)).toEqual([]);
    expect(await ids(`to=${encodeURIComponent(from)}`)).toEqual([]);

    for (const qs of [
      "status=draft",
      "status=nada",
      "limit=0",
      "limit=201",
      "limit=abc",
      "from=ayer",
      "otro=1",
      `from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`,
      `from=${encodeURIComponent("2026-01-01T00:00:00Z")}&to=${encodeURIComponent("2026-06-01T00:00:00Z")}`, // más de 93 días
    ]) {
      const res = await v.get(`${O}?${qs}`);
      expect([qs, res.statusCode, res.json().error]).toEqual([qs, 400, "invalid_input"]);
    }
    expect((await v.get(`${O}?from=${encodeURIComponent("2026-01-01T00:00:00Z")}&to=${encodeURIComponent("2026-03-31T00:00:00Z")}`)).statusCode).toBe(200);
  });

  it("contador de nuevos: solo `new` del sitio; baja al atender", async () => {
    const v = await valeria();
    expect((await v.get(`${O}/count`)).json()).toEqual({ count: 0 });
    const a = (await placeOrder(A, P)).order;
    await placeOrder(A, P);
    await placeOrder(AN, N);
    await draftOf(A, P); // un borrador no cuenta
    expect(OrderCount.parse((await v.get(`${O}/count`)).json()).count).toBe(2);
    expect((await v.get(`${O}/count`, NORTE)).json().count).toBe(1);
    await v.post(`${O}/${a.id}/status`, { status: "preparing" });
    expect((await v.get(`${O}/count`)).json().count).toBe(1);
  });

  it("máquina de estados por HTTP: sin saltos ni retrocesos, cancelar pide motivo, queda el actor", async () => {
    const { order } = await placeOrder(A, P);
    const v = await valeria();
    const c = await camila();
    const status = (who: typeof v, body: unknown, id = order.id) => who.post(`${O}/${id}/status`, body);

    // saltos y estados que el equipo no puede pedir
    for (const to of ["ready", "completed"]) {
      const res = await status(c, { status: to });
      expect([to, res.statusCode, res.json().error, res.json().reason]).toEqual([to, 409, "conflict", "order_invalid_transition"]);
    }
    for (const body of [{ status: "new" }, { status: "draft" }, { status: "otro" }, {}, { status: "preparing", extra: 1 }, { to: "preparing" }]) {
      expect([JSON.stringify(body), (await status(c, body)).statusCode]).toEqual([JSON.stringify(body), 400]);
    }
    // cancelar exige motivo (400 por la validación del cuerpo, antes de tocar nada)
    const noReason = await status(c, { status: "cancelled" });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json().issues.map((i: { path: string }) => i.path)).toContain("reason");
    expect((await status(c, { status: "cancelled", reason: "  " })).statusCode).toBe(400);
    expect((await status(c, { status: "cancelled", reason: "x".repeat(301) })).statusCode).toBe(400);
    expect((await admin.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("new");

    // camino feliz, ya sea por el equipo o por el administrador
    expect(OrderDetail.parse((await status(c, { status: "preparing" })).json())).toMatchObject({ status: "preparing" });
    expect((await status(v, { status: "preparing" })).json().reason).toBe("order_invalid_transition"); // no retrocede ni repite
    expect((await status(v, { status: "ready" })).json().status).toBe("ready");
    const done = OrderDetail.parse((await status(c, { status: "completed" })).json());
    expect(done.status).toBe("completed");
    expect(done.events.map((e) => e.event)).toEqual(["placed", "preparing", "ready", "completed"]);
    const camilaId = (await authDb.query(`SELECT id FROM "user" WHERE email = $1`, [AURORA_USERS.camila.email])).rows[0].id;
    expect(done.events[1].actor).toBe(`staff:${camilaId}`);
    expect(done.events.slice(1).every((e) => e.actor.startsWith("staff:"))).toBe(true);
    // completado: terminal
    for (const to of ["cancelled", "preparing"]) {
      const res = await status(v, { status: to, reason: "tarde" });
      expect([to, res.statusCode, res.json().reason]).toEqual([to, 409, "order_invalid_transition"]);
    }
  });

  it("cancelar guarda el motivo desde cualquier estado activo; un cancelado no vuelve", async () => {
    const v = await valeria();
    const a = (await placeOrder(A, P)).order;
    const b = (await placeOrder(A, P)).order;
    const cc = (await placeOrder(A, P)).order;
    await v.post(`${O}/${b.id}/status`, { status: "preparing" });
    await v.post(`${O}/${cc.id}/status`, { status: "preparing" });
    await v.post(`${O}/${cc.id}/status`, { status: "ready" });
    for (const id of [a.id, b.id, cc.id]) {
      const res = await v.post(`${O}/${id}/status`, { status: "cancelled", reason: "  Sin ingredientes  " });
      expect(res.statusCode).toBe(200);
      expect(OrderDetail.parse(res.json())).toMatchObject({ status: "cancelled", cancelReason: "Sin ingredientes" });
      expect(res.json().events.at(-1)).toMatchObject({ event: "cancelled", payload: { reason: "Sin ingredientes" } });
      expect((await v.post(`${O}/${id}/status`, { status: "preparing" })).json().reason).toBe("order_invalid_transition");
    }
  });

  it("ids mal formados o inexistentes: 404 order_not_found", async () => {
    const v = await valeria();
    for (const id of ["no-es-uuid", "123", unknownId()]) {
      for (const res of [await v.get(`${O}/${id}`), await v.post(`${O}/${id}/status`, { status: "preparing" })]) {
        expect([id, res.statusCode, res.json().reason]).toEqual([id, 404, "order_not_found"]);
      }
    }
  });
});

// ---------------------------------------------------------------------

describe("negocio", () => {
  it("GET /business expone los módulos del negocio", async () => {
    const v = await valeria();
    expect((await v.get("/api/merchant/business")).json().modules).toEqual(["booking", "orders"]);
  });
});
