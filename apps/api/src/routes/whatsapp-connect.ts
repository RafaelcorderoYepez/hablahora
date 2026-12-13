import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  WhatsAppConnectBody,
  WhatsAppRemindersQuery,
  WhatsAppSiteParams,
  WhatsAppTemplateBody,
  type ErrorReason,
  type WhatsAppConnectResult,
  type WhatsAppReminderItem,
  type WhatsAppSetupInfo,
  type WhatsAppSiteStatus,
  type WhatsAppStatus,
  type WhatsAppTemplateSetting,
} from "@hablahora/contracts";
import {
  WhatsAppConnectError,
  WhatsAppReminderError,
  type ReminderSetting,
  type WhatsAppConnectionService,
  type WhatsAppReminderService,
  type WhatsAppSetup,
} from "@hablahora/core";
import { FixedWindowLimiter } from "../rate-limit.js";
import { whatsappWebhookUrl } from "../whatsapp-setup.js";
import { parse } from "./validate.js";

/**
 * WhatsApp por sitio con la cuenta propia del negocio (/api/merchant/integrations/whatsapp). Lee todo el equipo (estado,
 * plantillas y avisos recientes, sin secretos ni teléfonos); escribir y ver los datos del webhook es de merchant_admin
 * (la guardia ya exige origen de confianza, rol y negocio activo en toda escritura). Sin INTEGRATIONS_KEY solo `status`
 * responde (`configured: false`) y el resto da 409 `whatsapp_not_configured`.
 *
 * Solo `GET /connection/:locationId/setup` devuelve la URL del webhook y el token de verificación: administradores y sin caché.
 * Ningún secreto llega a un log ni a otra respuesta.
 */

const PREFIX = "/api/merchant/integrations/whatsapp";
const CHECK_EVERY_MS = 30_000;
/** Intentos de conectar (cada uno pega a Meta con credenciales ajenas): 5 por minuto y por negocio. */
const CONNECT_MAX_PER_MINUTE = 5;

export interface WhatsAppConnectDeps {
  connections: WhatsAppConnectionService;
  reminders: WhatsAppReminderService;
  /** origen público de la API para armar la URL del webhook; por defecto el de CONSOLE_URL */
  webhookBase?: string;
}

export interface WhatsAppConnectRoutesOptions {
  whatsapp?: WhatsAppConnectDeps;
  consoleURL: string;
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  clock?: () => Date;
}

const send = (reply: FastifyReply, status: number, error: string, reason: ErrorReason, message: string) => reply.code(status).send({ error, reason, message });

const CONNECT_STATUS: Record<Exclude<WhatsAppConnectError["reason"], "invalid_input">, [number, string, ErrorReason]> = {
  location_not_found: [404, "not_found", "location_not_found"],
  encryption_unavailable: [409, "conflict", "whatsapp_encryption_unavailable"],
  invalid_token: [422, "unprocessable", "whatsapp_invalid_token"],
  number_not_found: [422, "unprocessable", "whatsapp_number_not_found"],
  waba_mismatch: [422, "unprocessable", "whatsapp_waba_mismatch"],
  subscribe_failed: [422, "unprocessable", "whatsapp_subscribe_failed"],
  unavailable: [502, "bad_gateway", "whatsapp_unavailable"],
  account_in_use: [409, "conflict", "whatsapp_account_in_use"],
  not_connected: [409, "conflict", "whatsapp_not_connected"],
};

const templateOut = (s: ReminderSetting): WhatsAppTemplateSetting => ({
  event: s.event,
  configured: s.configured,
  templateName: s.templateName,
  language: s.language,
  enabled: s.enabled,
  hoursBefore: s.hoursBefore,
  status: s.status,
  statusCheckedAt: s.statusCheckedAt ? s.statusCheckedAt.toISOString() : null,
});

export function whatsappConnectRoutes(app: FastifyInstance, o: WhatsAppConnectRoutesOptions): void {
  const wa = o.whatsapp;
  const clock = o.clock ?? (() => new Date());
  // una comprobación de plantillas cada 30 s por sitio (en memoria: un proceso)
  const checkLimiter = new FixedWindowLimiter(1, CHECK_EVERY_MS, () => clock().getTime());
  const connectLimiter = new FixedWindowLimiter(CONNECT_MAX_PER_MINUTE, 60_000, () => clock().getTime());
  const base = wa?.webhookBase ?? o.consoleURL;

  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    const notConfigured = (reply: FastifyReply) => send(reply, 409, "conflict", "whatsapp_not_configured", "WhatsApp por sitio no está activado en este servidor");
    const adminOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (req.merchant.role === "merchant_admin") return true;
      reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede ver esto" });
      return false;
    };
    const fail = (err: unknown, reply: FastifyReply) => {
      if (err instanceof WhatsAppConnectError) {
        // Zod ya filtra la forma de los datos: este motivo solo sale si el motor se llama sin pasar por la ruta
        if (err.reason === "invalid_input") return reply.code(400).send({ error: "invalid_input", message: "Revisa los datos enviados" });
        const [status, error, reason] = CONNECT_STATUS[err.reason];
        // el mensaje del motor es fijo; account_in_use no dice de quién es el número
        return send(reply, status, error, reason, err.message);
      }
      if (err instanceof WhatsAppReminderError) {
        if (err.reason === "location_not_found") return send(reply, 404, "not_found", "location_not_found", "Sitio no encontrado");
        if (err.reason === "no_connection") return send(reply, 409, "conflict", "whatsapp_not_connected", err.message);
        if (err.reason === "encryption_unavailable") return send(reply, 409, "conflict", "whatsapp_encryption_unavailable", err.message);
        return reply.code(400).send({ error: "invalid_input", message: err.message });
      }
      throw err;
    };
    /** el sitio debe ser de este negocio (bajo RLS uno ajeno no existe) */
    const siteOf = async (req: FastifyRequest, reply: FastifyReply, locationId: string) => {
      const site = (await wa!.connections.status(req.merchant.tenantId)).find((s) => s.locationId === locationId);
      if (!site) send(reply, 404, "not_found", "location_not_found", "Sitio no encontrado");
      return site;
    };
    const params = (req: FastifyRequest, reply: FastifyReply) => {
      const p = WhatsAppSiteParams.safeParse(req.params);
      if (!p.success) {
        send(reply, 404, "not_found", "location_not_found", "Sitio no encontrado");
        return undefined;
      }
      return p.data.locationId;
    };
    const setupOut = (s: WhatsAppSetup): WhatsAppSetupInfo => ({
      locationId: s.locationId,
      displayNumber: s.displayPhoneNumber,
      verifiedName: s.verifiedName,
      webhookUrl: whatsappWebhookUrl(base, s.webhookPath),
      verifyToken: s.verifyToken,
    });

    inner.get(`${PREFIX}/status`, async (req): Promise<WhatsAppStatus> => {
      if (!wa || !wa.connections.available) return { configured: false };
      const tenantId = req.merchant.tenantId;
      const sites = await wa.connections.status(tenantId);
      const out: WhatsAppSiteStatus[] = [];
      for (const s of sites) {
        const templates = (await wa.reminders.settings(tenantId, s.locationId)).map(templateOut);
        out.push({
          locationId: s.locationId,
          locationName: s.locationName,
          connection: s.connected && s.mode && s.status ? { mode: s.mode, status: s.status, displayNumber: s.displayPhoneNumber, verifiedName: s.verifiedName, lastError: s.lastError } : null,
          templates,
        });
      }
      return { configured: true, sites: out };
    });

    // los datos para pegar en Meta: el único camino que devuelve la URL con su clave y el token de verificación
    inner.get(`${PREFIX}/connection/:locationId/setup`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const locationId = params(req, reply);
      if (!locationId) return;
      if (!(await siteOf(req, reply, locationId))) return;
      try {
        const setup = await wa.connections.readSetup(req.merchant.tenantId, locationId);
        reply.header("cache-control", "no-store");
        return setupOut(setup);
      } catch (err) {
        return fail(err, reply);
      }
    });

    inner.put(`${PREFIX}/connection/:locationId`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      const body = parse(WhatsAppConnectBody, req.body, reply);
      if (!body) return;
      // cada intento consulta a Meta con credenciales que el cliente escribe: se limita por negocio
      if (!connectLimiter.take(req.merchant.tenantId)) {
        reply.header("retry-after", "60");
        return send(reply, 429, "too_many_requests", "whatsapp_connect_rate_limited", "Demasiados intentos de conexión: espera un minuto");
      }
      try {
        const s = await wa.connections.connect(req.merchant.tenantId, locationId, body);
        reply.header("cache-control", "no-store");
        const out: WhatsAppConnectResult = { locationId: s.locationId, displayNumber: s.displayPhoneNumber, verifiedName: s.verifiedName };
        return out;
      } catch (err) {
        return fail(err, reply);
      }
    });

    inner.post(`${PREFIX}/connection/:locationId/rotate-webhook`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      if (!(await siteOf(req, reply, locationId))) return;
      try {
        await wa.connections.rotateWebhook(req.merchant.tenantId, locationId);
      } catch (err) {
        return fail(err, reply);
      }
      return reply.code(204).send();
    });

    inner.delete(`${PREFIX}/connection/:locationId`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      const tenantId = req.merchant.tenantId;
      if (!(await siteOf(req, reply, locationId))) return;
      try {
        await wa.connections.disconnect(tenantId, locationId);
      } catch (err) {
        return fail(err, reply);
      }
      // sin conexión no hay con qué enviar: los avisos quedan apagados (se vuelven a encender a mano al reconectar)
      for (const s of await wa.reminders.settings(tenantId, locationId)) {
        if (s.configured && s.enabled) await wa.reminders.saveSettings(tenantId, locationId, s.event, { enabled: false });
      }
      return reply.code(204).send();
    });

    inner.get(`${PREFIX}/templates/:locationId`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      if (!(await siteOf(req, reply, locationId))) return;
      return (await wa.reminders.settings(req.merchant.tenantId, locationId)).map(templateOut);
    });

    inner.put(`${PREFIX}/templates/:locationId`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      const body = parse(WhatsAppTemplateBody, req.body, reply);
      if (!body) return;
      try {
        const { event, ...input } = body;
        await wa.reminders.saveSettings(req.merchant.tenantId, locationId, event, input);
        return (await wa.reminders.settings(req.merchant.tenantId, locationId)).map(templateOut);
      } catch (err) {
        return fail(err, reply);
      }
    });

    inner.post(`${PREFIX}/templates/:locationId/check`, async (req, reply) => {
      if (!wa) return notConfigured(reply);
      const locationId = params(req, reply);
      if (!locationId) return;
      const tenantId = req.merchant.tenantId;
      const site = await siteOf(req, reply, locationId);
      if (!site) return;
      if (!site.connected || site.mode !== "own") return send(reply, 409, "conflict", "whatsapp_not_connected", "Este sitio no tiene WhatsApp propio conectado");
      if (!checkLimiter.take(`${tenantId}:${locationId}`)) {
        reply.header("retry-after", String(CHECK_EVERY_MS / 1000));
        return send(reply, 429, "too_many_requests", "whatsapp_check_rate_limited", "Ya se comprobó hace poco: espera unos segundos");
      }
      try {
        return (await wa.reminders.checkTemplates(tenantId, locationId)).map(templateOut);
      } catch (err) {
        return fail(err, reply);
      }
    });

    // últimos avisos: sin teléfonos ni nombres, solo el evento, el estado y un motivo fijo
    inner.get(`${PREFIX}/reminders`, async (req, reply): Promise<WhatsAppReminderItem[] | undefined> => {
      if (!wa) {
        notConfigured(reply);
        return;
      }
      const q = WhatsAppRemindersQuery.safeParse(req.query);
      if (!q.success) {
        reply.code(400).send({ error: "invalid_input", message: "Revisa los datos enviados" });
        return;
      }
      if (q.data.locationId && !(await siteOf(req, reply, q.data.locationId))) return;
      const rows = await wa.reminders.recent(req.merchant.tenantId, { locationId: q.data.locationId, limit: q.data.limit });
      return rows.map((r) => ({
        id: r.id,
        locationId: r.locationId,
        event: r.event,
        state: r.state,
        bookingStart: r.bookingStart,
        createdAt: r.createdAt.toISOString(),
        reason: r.lastError ?? r.skipReason,
      }));
    });
  });
}
