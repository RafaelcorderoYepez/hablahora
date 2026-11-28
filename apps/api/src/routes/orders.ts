import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  MenuCategoryInput,
  MenuCategoryPatch,
  MenuItemInput,
  MenuItemPatch,
  MenuOptionGroupInput,
  MenuOptionGroupPatch,
  MenuOptionInput,
  MenuOptionPatch,
  OrderAcceptingInput,
  OrderListQuery,
  OrderSettingsPatch,
  OrderStatusChangeInput,
  type ErrorReason,
} from "@hablahora/contracts";
import { MerchantError, type OrderResult, type OrderScope, type OrderService, type StaffContext } from "@hablahora/core";
import { z } from "zod";
import { parse } from "./validate.js";

/**
 * Menú y pedidos del negocio (/api/merchant/menu, /orders). Lee todo el equipo; escribe solo merchant_admin,
 * salvo las rutas con `staffCanWrite`: cambiar el estado de un pedido, el interruptor "Recibiendo pedidos" y
 * "agotado hoy". La guardia (sesión, origen, rol, estado del negocio) es la de merchantRoutes.
 *
 * Con el módulo apagado (`tenants.modules` sin 'orders'): se puede leer todo (la carta y el historial siguen
 * ahí) y seguir atendiendo los pedidos ya recibidos (cambiar su estado), pero toda escritura de la carta, de
 * los ajustes que lo encienden o del interruptor responde 409 `orders_disabled`.
 */

const IdParam = z.object({ id: z.uuid() });

export interface OrdersRoutesOptions {
  orders: OrderService;
  /** el negocio y el sitio elegido en la consola (encabezado x-location-id) */
  scope: (req: FastifyRequest) => OrderScope;
  /** el sitio ya resuelto (404 si no es del negocio) y el usuario que actúa */
  staff: (req: FastifyRequest) => Promise<StaffContext>;
}

const staffWrite = { config: { staffCanWrite: true } };

const notFound = (reply: FastifyReply, reason: ErrorReason, message: string) =>
  reply.code(404).send({ error: "not_found", reason, message });

/** Un motivo de OrderFailure → código HTTP, motivo para la consola y texto de respaldo en español. */
const FAILURE: Record<string, [number, string]> = {
  orders_disabled: [409, "El módulo de pedidos no está activo en este negocio"],
  order_not_found: [404, "Pedido no encontrado"],
  order_invalid_transition: [409, "El pedido no puede pasar a ese estado desde el actual"],
  cancel_reason_required: [422, "Indica el motivo de la cancelación"],
};

function failure(reply: FastifyReply, reason: ErrorReason, details?: unknown) {
  const [status, message] = FAILURE[reason] ?? [422, "No se pudo completar la acción"];
  const error = status === 404 ? "not_found" : status === 409 ? "conflict" : "unprocessable";
  return reply.code(status).send({ error, reason, message, ...(details ? { details } : {}) });
}

export function ordersRoutes(app: FastifyInstance, o: OrdersRoutesOptions): void {
  const { orders } = o;

  /** 409 `orders_disabled` si el negocio no tiene el módulo (para las escrituras de la carta). */
  const requireModule = async (req: FastifyRequest) => {
    if (!(await orders.getSettings(o.scope(req))).moduleEnabled) {
      throw new MerchantError("conflict", "El módulo de pedidos no está activo en este negocio", "orders_disabled");
    }
  };

  /** El id de la ruta y el del cuerpo deben coincidir si el cliente manda los dos. */
  const withParent = (body: unknown, key: "itemId" | "groupId", id: string, reply: FastifyReply): Record<string, unknown> | undefined => {
    const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (b[key] !== undefined && b[key] !== id) {
      reply.code(400).send({ error: "invalid_input", message: "Revisa los datos enviados", issues: [{ path: key, message: "No coincide con la ruta" }] });
      return undefined;
    }
    return { ...b, [key]: id };
  };

  // ---------- carta ----------
  app.get("/api/merchant/menu", (req) => orders.getMenu(o.scope(req)));

  app.post("/api/merchant/menu/categories", async (req, reply) => {
    const input = parse(MenuCategoryInput, req.body, reply);
    if (!input) return;
    await requireModule(req);
    return reply.code(201).send(await orders.createCategory(o.scope(req), input));
  });

  app.patch("/api/merchant/menu/categories/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Categoría no encontrada");
    const patch = parse(MenuCategoryPatch, req.body, reply);
    if (!patch) return;
    await requireModule(req);
    return orders.updateCategory(o.scope(req), params.data.id, patch);
  });

  app.delete("/api/merchant/menu/categories/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Categoría no encontrada");
    await requireModule(req);
    await orders.deleteCategory(o.scope(req), params.data.id);
    return reply.code(204).send();
  });

  app.post("/api/merchant/menu/items", async (req, reply) => {
    const input = parse(MenuItemInput, req.body, reply);
    if (!input) return;
    await requireModule(req);
    return reply.code(201).send(await orders.createItem(o.scope(req), input));
  });

  app.patch("/api/merchant/menu/items/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Producto no encontrado");
    const patch = parse(MenuItemPatch, req.body, reply);
    if (!patch) return;
    await requireModule(req);
    return orders.updateItem(o.scope(req), params.data.id, patch);
  });

  app.delete("/api/merchant/menu/items/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Producto no encontrado");
    await requireModule(req);
    await orders.deleteItem(o.scope(req), params.data.id);
    return reply.code(204).send();
  });

  // "Agotado hoy" de un toque: también el equipo
  app.post("/api/merchant/menu/items/:id/sold-out", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Producto no encontrado");
    const input = parse(z.object({ soldOut: z.boolean() }).strict(), req.body, reply);
    if (!input) return;
    await requireModule(req);
    return orders.setSoldOut(o.scope(req), params.data.id, input.soldOut);
  });

  app.post("/api/merchant/menu/items/:id/option-groups", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Producto no encontrado");
    const body = withParent(req.body, "itemId", params.data.id, reply);
    if (!body) return;
    const input = parse(MenuOptionGroupInput, body, reply);
    if (!input) return;
    await requireModule(req);
    return reply.code(201).send(await orders.createOptionGroup(o.scope(req), input));
  });

  app.patch("/api/merchant/menu/option-groups/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Grupo de opciones no encontrado");
    const patch = parse(MenuOptionGroupPatch, req.body, reply);
    if (!patch) return;
    await requireModule(req);
    return orders.updateOptionGroup(o.scope(req), params.data.id, patch);
  });

  app.delete("/api/merchant/menu/option-groups/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Grupo de opciones no encontrado");
    await requireModule(req);
    await orders.deleteOptionGroup(o.scope(req), params.data.id);
    return reply.code(204).send();
  });

  app.post("/api/merchant/menu/option-groups/:id/options", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Grupo de opciones no encontrado");
    const body = withParent(req.body, "groupId", params.data.id, reply);
    if (!body) return;
    const input = parse(MenuOptionInput, body, reply);
    if (!input) return;
    await requireModule(req);
    return reply.code(201).send(await orders.createOption(o.scope(req), input));
  });

  app.patch("/api/merchant/menu/options/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Opción no encontrada");
    const patch = parse(MenuOptionPatch, req.body, reply);
    if (!patch) return;
    await requireModule(req);
    return orders.updateOption(o.scope(req), params.data.id, patch);
  });

  app.delete("/api/merchant/menu/options/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "not_found", "Opción no encontrada");
    await requireModule(req);
    await orders.deleteOption(o.scope(req), params.data.id);
    return reply.code(204).send();
  });

  // ---------- ajustes del sitio ----------
  app.get("/api/merchant/orders/settings", (req) => orders.getSettings(o.scope(req)));

  const putSettings = async (req: FastifyRequest, reply: FastifyReply) => {
    const patch = parse(OrderSettingsPatch, req.body, reply);
    if (!patch) return;
    // el motor responde 409 orders_disabled si se intenta encender sin el módulo
    await orders.updateSettings(o.scope(req), patch);
    return orders.getSettings(o.scope(req));
  };
  app.put("/api/merchant/orders/settings", putSettings);
  app.patch("/api/merchant/orders/settings", putSettings);

  // el interruptor diario "Recibiendo pedidos": también el equipo
  app.post("/api/merchant/orders/accepting", staffWrite, async (req, reply) => {
    const input = parse(OrderAcceptingInput, req.body, reply);
    if (!input) return;
    const result = await orders.setAccepting(await o.staff(req), input.accepting);
    if (!result.ok) return failure(reply, result.reason, result.details);
    return orders.getSettings(o.scope(req));
  });

  // ---------- pedidos ----------
  app.get("/api/merchant/orders", async (req, reply) => {
    // ?status=new&status=ready o ?status=new,ready
    const raw = { ...(req.query as Record<string, unknown>) };
    if (raw.status !== undefined) {
      const parts = (Array.isArray(raw.status) ? raw.status : [raw.status]).flatMap((s) => String(s).split(","));
      raw.status = parts.length === 1 ? parts[0] : parts;
    }
    const q = parse(OrderListQuery, raw, reply);
    if (!q) return;
    const items = await orders.listOrders(o.scope(req), {
      status: q.status,
      from: q.from ? new Date(q.from) : undefined,
      to: q.to ? new Date(q.to) : undefined,
      limit: q.limit,
    });
    return { items };
  });

  // antes de /:id
  app.get("/api/merchant/orders/count", async (req) => ({ count: await orders.newCount(o.scope(req)) }));

  app.get("/api/merchant/orders/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "order_not_found", "Pedido no encontrado");
    const order = await orders.getOrder(o.scope(req), params.data.id);
    return order ?? notFound(reply, "order_not_found", "Pedido no encontrado");
  });

  app.post("/api/merchant/orders/:id/status", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "order_not_found", "Pedido no encontrado");
    const input = parse(OrderStatusChangeInput, req.body, reply);
    if (!input) return;
    const result: OrderResult = await orders.changeStatus(await o.staff(req), params.data.id, input.status, input.reason);
    if (!result.ok) return failure(reply, result.reason, result.details);
    return orders.getOrder(o.scope(req), params.data.id);
  });
}
