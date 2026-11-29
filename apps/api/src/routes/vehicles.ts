import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  MAX_CSV_ERRORS_SHOWN,
  VehicleCsvApplyInput,
  VehicleCsvPreviewInput,
  VehicleListQuery,
  VehicleInput,
  VehiclePatch,
  VehicleSettingsPatch,
  VehicleStatusChange,
} from "@hablahora/contracts";
import { MerchantError, VehicleStatusForbidden, type VehicleService } from "@hablahora/core";
import { z } from "zod";
import { parse } from "./validate.js";

/**
 * Inventario de vehículos (/api/merchant/vehicles, /vehicle-settings). Lee todo el equipo; escribe solo
 * merchant_admin, salvo `POST /vehicles/:id/status` (`staffCanWrite`): el equipo cambia el estado y nada más.
 * La guardia (sesión, origen de confianza, rol, estado del negocio) es la de merchantRoutes.
 *
 * El inventario es de todo el negocio: ignora el sitio elegido en la consola. Con el módulo apagado se puede
 * leer lo que hubiera, pero toda escritura (y la vista previa del CSV) responde 409 `vehicles_disabled`.
 */

const IdParam = z.object({ id: z.uuid() });

/** Una importación de hasta 2 MB de CSV; el JSON que lo envuelve puede crecer al escapar comillas y saltos. */
export const CSV_BODY_LIMIT = 3 * 1024 * 1024;

export interface VehiclesRoutesOptions {
  vehicles: VehicleService;
  /** la guardia de merchantRoutes; en las importaciones corre antes de leer el cuerpo */
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", reason: "vehicle_not_found", message: "Vehículo no encontrado" });

const withErrors = <T extends { errors: unknown[] }>(r: T) => ({ ...r, errors: r.errors.slice(0, MAX_CSV_ERRORS_SHOWN), errorCount: r.errors.length });

export function vehiclesRoutes(app: FastifyInstance, o: VehiclesRoutesOptions): void {
  const { vehicles } = o;
  const tenant = (req: FastifyRequest) => req.merchant.tenantId;

  /** 409 `vehicles_disabled` si el negocio no tiene el módulo (para lo que no pasa por el motor de escritura). */
  const requireModule = async (req: FastifyRequest) => {
    if (!(await vehicles.getSettings(tenant(req))).moduleEnabled) {
      throw new MerchantError("conflict", "El módulo de vehículos no está activo en este negocio", "vehicles_disabled");
    }
  };

  // ---------- ajustes ----------
  app.get("/api/merchant/vehicle-settings", async (req) => vehicles.getSettings(tenant(req)));

  const putSettings = async (req: FastifyRequest, reply: FastifyReply) => {
    const patch = parse(VehicleSettingsPatch, req.body, reply);
    if (!patch) return;
    await vehicles.updateSettings(tenant(req), patch);
    return vehicles.getSettings(tenant(req));
  };
  app.put("/api/merchant/vehicle-settings", putSettings);
  app.patch("/api/merchant/vehicle-settings", putSettings);

  // ---------- CSV (antes de /vehicles/:id) ----------
  app.get("/api/merchant/vehicles/export.csv", async (req, reply) => {
    if (req.merchant.role !== "merchant_admin") {
      return reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede exportar el inventario" });
    }
    const csv = await vehicles.exportCsv(tenant(req));
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="inventario-vehiculos.csv"')
      .header("cache-control", "no-store")
      .send(csv);
  });

  // la guardia corre antes de leer el cuerpo: un anónimo no hace leer 3 MB al servidor
  const importRoute = { bodyLimit: CSV_BODY_LIMIT, onRequest: o.guard };

  app.post("/api/merchant/vehicles/import/preview", importRoute, async (req, reply) => {
    const input = parse(VehicleCsvPreviewInput, req.body, reply);
    if (!input) return;
    await requireModule(req);
    return withErrors(await vehicles.previewCsv(tenant(req), input.csv));
  });

  app.post("/api/merchant/vehicles/import/apply", importRoute, async (req, reply) => {
    const input = parse(VehicleCsvApplyInput, req.body, reply);
    if (!input) return;
    return withErrors(await vehicles.applyCsv(tenant(req), input.csv, { mode: input.mode }));
  });

  // ---------- unidades ----------
  app.get("/api/merchant/vehicles", async (req, reply) => {
    const q = parse(VehicleListQuery, req.query, reply);
    if (!q) return;
    return vehicles.list(tenant(req), q);
  });

  app.get("/api/merchant/vehicles/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    return vehicles.get(tenant(req), params.data.id);
  });

  app.post("/api/merchant/vehicles", async (req, reply) => {
    const input = parse(VehicleInput, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await vehicles.create(tenant(req), input));
  });

  app.patch("/api/merchant/vehicles/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const patch = parse(VehiclePatch, req.body, reply);
    if (!patch) return;
    return vehicles.update(tenant(req), params.data.id, patch);
  });

  app.delete("/api/merchant/vehicles/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    await vehicles.remove(tenant(req), params.data.id);
    return reply.code(204).send();
  });

  // el equipo (staff) aparta, libera o vende una unidad; lo demás es del administrador
  app.post("/api/merchant/vehicles/:id/status", { config: { staffCanWrite: true } }, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const input = parse(VehicleStatusChange, req.body, reply);
    if (!input) return;
    try {
      return await vehicles.changeStatus(tenant(req), params.data.id, input.status, { staff: req.merchant.role !== "merchant_admin" });
    } catch (err) {
      // solo el administrador devuelve lo vendido, oculta o repone lo oculto (VEHICLE_STAFF_TRANSITIONS)
      if (err instanceof VehicleStatusForbidden) {
        return reply.code(403).send({ error: "forbidden", reason: "vehicle_status_forbidden", message: err.message });
      }
      throw err;
    }
  });
}
