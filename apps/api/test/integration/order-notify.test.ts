import { randomUUID } from "node:crypto";
import { MemoryEmailSender, OrderService, type ConversationContext, type EmailSender, type StaffContext } from "@hablahora/core";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { orderNotifier } from "../../src/order-notify.js";
import { AURORA_USERS, seedAuroraUsers } from "../../src/seed-users.js";
import { ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";
import { enableOrders, type TestMenu } from "../../../../test/support/orders.js";

/** Avisos de pedidos: a los administradores cuando llega (o el cliente cancela) y al cliente cuando queda listo o el negocio lo cancela. */

const scope = { tenantId: AURORA.tenant, locationId: AURORA.location };
const staff: StaffContext = { tenantId: AURORA.tenant, locationId: AURORA.location, userId: randomUUID() };
const CLIENT_EMAIL = "cliente.pedidos@example.test";
const warnings: unknown[][] = [];

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let svc: OrderService;
let M: TestMenu;
let sender: EmailSender = new MemoryEmailSender();
const email = new MemoryEmailSender();
const mem = () => email.sent;
const flaky: EmailSender = { send: (m) => sender.send(m) };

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
  svc = new OrderService({
    db: app,
    onChange: orderNotifier({ db: app, authDb, email: flaky, consoleURL: "http://consola.test/", log: { warn: (...a: unknown[]) => void warnings.push(a) } }),
  });
});

afterAll(async () => {
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });
  await authDb.query(`UPDATE "user" SET locale = 'es' WHERE email = $1`, [AURORA_USERS.valeria.email]);
  M = await enableOrders(admin, svc, scope, { tables: ["Mesa 4"] });
  email.sent = [];
  sender = email;
  warnings.length = 0;
});

let n = 0;
/** Una conversación con un cliente (con o sin correo) y el idioma de la conversación. */
async function conv(o: { email?: string | null; locale?: "es" | "en" | null } = {}): Promise<ConversationContext> {
  const k = ++n;
  const [cu] = (
    await admin.query("INSERT INTO customers (tenant_id, phone_e164, email, name) VALUES ($1, $2, $3, 'Ana Pérez') RETURNING id", [
      AURORA.tenant,
      `+5695555${String(1000 + k).padStart(4, "0")}`,
      "email" in o ? o.email : CLIENT_EMAIL,
    ])
  ).rows;
  const [c] = (
    await admin.query("INSERT INTO conversations (tenant_id, location_id, channel, external_id, customer_id, locale) VALUES ($1, $2, 'web', $3, $4, $5) RETURNING id", [
      AURORA.tenant,
      AURORA.location,
      randomUUID(),
      cu.id,
      o.locale ?? null,
    ])
  ).rows;
  return { tenantId: AURORA.tenant, locationId: AURORA.location, conversationId: c.id, channel: "web", customerId: cu.id };
}

const item = (id: string, quantity = 1, optionIds: string[] = []) => ({ itemId: id, quantity, optionIds });
async function place(ctx: ConversationContext, input: Record<string, unknown> = {}) {
  const q = await svc.quote(ctx, { type: "pickup", items: [item(M.margarita, 2, [M.grande])], contactName: "Ana Pérez", notes: "sin albahaca", ...input });
  if (!q.ok) throw new Error(q.reason);
  const r = await svc.confirm(ctx, q.order.id);
  if (!r.ok) throw new Error(r.reason);
  return r.order;
}

describe("aviso al negocio por cada pedido", () => {
  it("un pedido de retiro avisa una sola vez al administrador (no al staff) con lo que necesita el equipo", async () => {
    await place(await conv());
    expect(mem().map((m) => m.to)).toEqual([AURORA_USERS.valeria.email]);
    const [m] = mem();
    expect(m.subject).toContain("nuevo pedido #1");
    for (const text of ["Nuevo pedido #1", "Retiro en el local", "- 2 x Margarita (Grande) — $24.000", "Total: $24.000", "Ana Pérez", "+569", CLIENT_EMAIL, "sin albahaca", "Pago: al retirar"]) {
      expect(m.text, text).toContain(text);
    }
    expect(m.text).toContain("http://consola.test/pedidos");
    expect(m.text).not.toMatch(/Mesa|Dirección:/);
  });

  it("a la mesa lleva la mesa; delivery, la dirección, las referencias y el envío", async () => {
    await place(await conv(), { type: "dine_in", tableName: "Mesa 4", items: [item(M.bebida, 2)] });
    expect(mem()[0].text).toContain("A la mesa");
    expect(mem()[0].text).toContain("Mesa: Mesa 4");
    email.sent = [];
    await place(await conv(), { type: "delivery", deliveryAddress: "Av. Providencia 1234, depto 5", deliveryNotes: "timbre 5", items: [item(M.margarita, 2, [M.mediana])] });
    const text = mem()[0].text;
    expect(text).toContain("Delivery");
    expect(text).toContain("Dirección: Av. Providencia 1234, depto 5");
    expect(text).toContain("Referencias: timbre 5");
    expect(text).toContain("Envío: $2.000");
    expect(text).toContain("Total: $20.000");
  });

  it("la hora pedida sale en la hora local del negocio", async () => {
    const at = new Date(Date.now() + 2 * 3600_000);
    await place(await conv(), { requestedFor: at.toISOString() });
    expect(mem()[0].text).toMatch(/Hora pedida: .*\d{1,2}:\d{2}/);
  });

  it("cotizar (el borrador) no avisa; confirmar sin contacto completo tampoco", async () => {
    const ctx = await conv();
    const q = await svc.quote(ctx, { type: "pickup", items: [item(M.bebida)], contactName: "Ana" });
    expect(q.ok).toBe(true);
    // un cliente sin teléfono ni nombre no puede confirmar
    const sin = await conv();
    await admin.query("UPDATE customers SET phone_e164 = NULL, name = NULL WHERE id = $1", [sin.customerId]);
    const q2 = await svc.quote(sin, { type: "pickup", items: [item(M.bebida)] });
    if (!q2.ok) throw new Error(q2.reason);
    expect((await svc.confirm(sin, q2.order.id)).ok).toBe(false);
    expect(mem()).toEqual([]);
  });

  it("el administrador lo recibe en su idioma", async () => {
    await authDb.query(`UPDATE "user" SET locale = 'en' WHERE email = $1`, [AURORA_USERS.valeria.email]);
    await place(await conv(), { type: "dine_in", tableName: "Mesa 4" });
    const [m] = mem();
    expect(m.subject).toContain("new order #1");
    expect(m.text).toContain("New order #1");
    expect(m.text).toContain("Dine-in");
    expect(m.text).toContain("Customer: Ana Pérez");
    expect(m.text).toContain("Open the orders screen: http://consola.test/pedidos");
  });

  it("si el correo falla, el pedido ya quedó hecho y el fallo se registra", async () => {
    sender = {
      send: async () => {
        throw new Error("Postmark caído");
      },
    };
    const order = await place(await conv());
    expect(order.status).toBe("new");
    expect((await admin.query("SELECT status FROM orders WHERE id = $1", [order.id])).rows[0].status).toBe("new");
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0][0])).toContain("no se pudo enviar el aviso");
  });
});

describe("aviso al cliente", () => {
  it("al quedar listo (y solo entonces): preparando y completado no avisan", async () => {
    const order = await place(await conv({ locale: "es" }));
    email.sent = [];
    expect((await svc.changeStatus(staff, order.id, "preparing")).ok).toBe(true);
    expect(mem()).toEqual([]);
    expect((await svc.changeStatus(staff, order.id, "ready")).ok).toBe(true);
    expect(mem()).toHaveLength(1);
    expect(mem()[0]).toMatchObject({ to: CLIENT_EMAIL });
    expect(mem()[0].subject).toContain("Tu pedido está listo #1");
    expect(mem()[0].text).toContain("Hola, Ana Pérez:");
    expect(mem()[0].text).toContain("Puedes pasar a retirarlo.");
    expect(mem()[0].text).toContain("Total: $24.000");
    email.sent = [];
    expect((await svc.changeStatus(staff, order.id, "completed")).ok).toBe(true);
    expect(mem()).toEqual([]);
  });

  it("el texto depende del tipo (mesa, delivery) y del idioma de la conversación", async () => {
    const mesa = await place(await conv({ locale: "en" }), { type: "dine_in", tableName: "Mesa 4", items: [item(M.bebida)] });
    email.sent = [];
    await svc.changeStatus(staff, mesa.id, "preparing");
    await svc.changeStatus(staff, mesa.id, "ready");
    expect(mem()[0].subject).toContain("Your order is ready #1");
    expect(mem()[0].text).toContain("Hi Ana Pérez,");
    expect(mem()[0].text).toContain("It goes to your table (Mesa 4).");

    const del = await place(await conv({ locale: "es" }), { type: "delivery", deliveryAddress: "Calle 1", items: [item(M.margarita, 2, [M.mediana])] });
    email.sent = [];
    await svc.changeStatus(staff, del.id, "preparing");
    await svc.changeStatus(staff, del.id, "ready");
    expect(mem()[0].text).toContain("Sale en camino a tu dirección.");
  });

  it("si el cliente no dejó correo, nadie recibe nada al quedar listo o al cancelarlo el equipo", async () => {
    const order = await place(await conv({ email: null }));
    email.sent = [];
    await svc.changeStatus(staff, order.id, "preparing");
    await svc.changeStatus(staff, order.id, "ready");
    const second = await place(await conv({ email: null }));
    email.sent = [];
    await svc.changeStatus(staff, second.id, "cancelled", "Se acabó la masa");
    expect(mem()).toEqual([]);
  });

  it("si el equipo lo cancela, el cliente recibe el aviso con el motivo (el negocio no, porque lo hizo el equipo)", async () => {
    const order = await place(await conv());
    email.sent = [];
    expect((await svc.changeStatus(staff, order.id, "cancelled", "Se acabó la masa")).ok).toBe(true);
    expect(mem().map((m) => m.to)).toEqual([CLIENT_EMAIL]);
    expect(mem()[0].subject).toContain("Pedido cancelado #1");
    expect(mem()[0].text).toContain("canceló tu pedido #1");
    expect(mem()[0].text).toContain("Motivo: Se acabó la masa");
  });

  it("si el cliente lo cancela, se avisa a los administradores y no se le escribe de vuelta", async () => {
    const ctx = await conv();
    const order = await place(ctx);
    email.sent = [];
    expect((await svc.cancelByCustomer(ctx, order.id)).ok).toBe(true);
    expect(mem().map((m) => m.to)).toEqual([AURORA_USERS.valeria.email]);
    expect(mem()[0].subject).toContain("canceló su pedido #1");
    expect(mem()[0].text).not.toContain("Motivo");
  });
});
