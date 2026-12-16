import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { EmailReminderBody, EmailReminderSiteParams, EmailRemindersQuery, type EmailReminderItem, type EmailReminderSetting } from "@hablahora/contracts";
import { EmailReminderError, type EmailReminderService } from "@hablahora/core";
import { parse } from "./validate.js";

/**
 * Recordatorios de citas por correo (/api/merchant/email-reminders). Lee todo el equipo (el ajuste y los avisos recientes,
 * sin correos ni nombres); escribir es de merchant_admin (la guardia ya exige origen de confianza, rol y negocio activo en
 * toda escritura). El sitio debe ser del negocio: bajo RLS uno ajeno no existe (404).
 */

const PREFIX = "/api/merchant/email-reminders";

export interface EmailReminderRoutesOptions {
  reminders: EmailReminderService;
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

const settingOut = (s: EmailReminderSetting): EmailReminderSetting => ({ configured: s.configured, enabled: s.enabled, hoursBefore: s.hoursBefore });
const notFound = (reply: FastifyReply) => reply.code(404).send({ error: "not_found", reason: "location_not_found", message: "Sitio no encontrado" });

export function emailReminderRoutes(app: FastifyInstance, o: EmailReminderRoutesOptions): void {
  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    const fail = (err: unknown, reply: FastifyReply) => {
      if (err instanceof EmailReminderError) {
        if (err.reason === "location_not_found") return notFound(reply);
        return reply.code(400).send({ error: "invalid_input", message: err.message });
      }
      throw err;
    };
    const params = (req: FastifyRequest, reply: FastifyReply) => {
      const p = EmailReminderSiteParams.safeParse(req.params);
      if (!p.success) {
        notFound(reply);
        return undefined;
      }
      return p.data.locationId;
    };

    inner.get(`${PREFIX}/:locationId`, async (req, reply) => {
      const locationId = params(req, reply);
      if (!locationId) return;
      try {
        return settingOut(await o.reminders.settings(req.merchant.tenantId, locationId));
      } catch (err) {
        return fail(err, reply);
      }
    });

    inner.put(`${PREFIX}/:locationId`, async (req, reply) => {
      const locationId = params(req, reply);
      if (!locationId) return;
      const body = parse(EmailReminderBody, req.body, reply);
      if (!body) return;
      try {
        return settingOut(await o.reminders.saveSettings(req.merchant.tenantId, locationId, body));
      } catch (err) {
        return fail(err, reply);
      }
    });

    // últimos avisos: sin correos ni nombres, solo el estado y un motivo fijo
    inner.get(PREFIX, async (req, reply): Promise<EmailReminderItem[] | undefined> => {
      const q = EmailRemindersQuery.safeParse(req.query);
      if (!q.success) {
        reply.code(400).send({ error: "invalid_input", message: "Revisa los datos enviados" });
        return;
      }
      if (q.data.locationId) {
        try {
          await o.reminders.settings(req.merchant.tenantId, q.data.locationId);
        } catch (err) {
          fail(err, reply);
          return;
        }
      }
      const rows = await o.reminders.recent(req.merchant.tenantId, { locationId: q.data.locationId, limit: q.data.limit });
      return rows.map((r) => ({
        id: r.id,
        locationId: r.locationId,
        state: r.state,
        bookingStart: r.bookingStart,
        createdAt: r.createdAt.toISOString(),
        reason: r.lastError ?? r.skipReason,
      }));
    });
  });
}
