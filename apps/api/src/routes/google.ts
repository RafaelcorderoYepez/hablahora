import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  GoogleLinkPatch,
  GoogleLinkPut,
  type ErrorReason,
  type GoogleCallbackReason,
  type GoogleStatus,
} from "@hablahora/contracts";
import { GoogleIntegrationError, type BackgroundTasks, type GoogleIntegrationService } from "@hablahora/core";
import { z } from "zod";
import { FixedWindowLimiter } from "../rate-limit.js";
import { googleAuthUrl, type GoogleOAuthState } from "../google-oauth.js";
import type { Identity } from "../identity.js";
import { parse } from "./validate.js";

/**
 * Integración con Google Calendar (/api/merchant/integrations/google). Lee todo el equipo (`status`); el resto
 * es de merchant_admin. Sin la configuración del servidor (`google` ausente) solo `status` responde
 * (`configured: false`) y el resto da 409 `google_not_configured`.
 *
 * El callback del OAuth es la única ruta que no pasa por la guardia: Google redirige el navegador del usuario con
 * la cookie de su sesión (por el origen de la consola), y cualquier falla vuelve a la consola con un motivo de una
 * lista cerrada, sin repetir nada de lo recibido.
 */

const PREFIX = "/api/merchant/integrations/google";
const ResourceParam = z.object({ resourceId: z.uuid() });
const CallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(1024).optional(),
  error: z.string().max(200).optional(),
});

export interface GoogleRoutesDeps {
  service: GoogleIntegrationService;
  oauth: GoogleOAuthState;
  clientId: string;
  redirectUri: string;
  authUrl?: string;
}

export interface GoogleRoutesOptions {
  google?: GoogleRoutesDeps;
  consoleURL: string;
  trustedOrigins: string[];
  background: BackgroundTasks;
  /** la guardia de /api/merchant (sesión, origen de las escrituras, rol, estado del negocio) */
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** la sesión sin guardia (el callback decide qué responder cuando falla) */
  identify: (req: FastifyRequest) => Promise<Identity | null>;
  clock?: () => Date;
}

const send = (reply: FastifyReply, status: number, error: string, reason: ErrorReason, message: string) =>
  reply.code(status).send({ error, reason, message });

const notConfigured = (reply: FastifyReply) =>
  send(reply, 409, "conflict", "google_not_configured", "La integración con Google Calendar no está activada en este servidor");

const STATUS: Record<GoogleIntegrationError["reason"], [number, string, ErrorReason]> = {
  not_found: [404, "not_found", "not_found"],
  google_not_connected: [409, "conflict", "google_not_connected"],
  google_auth_revoked: [409, "conflict", "google_auth_revoked"],
  google_calendar_not_found: [422, "unprocessable", "google_calendar_not_found"],
  google_calendar_read_only: [422, "unprocessable", "google_calendar_read_only"],
  google_unavailable: [503, "unavailable", "google_unavailable"],
  // solo del callback; si llegaran a una ruta JSON, serían un fallo de Google
  no_refresh_token: [503, "unavailable", "google_unavailable"],
  missing_scopes: [503, "unavailable", "google_unavailable"],
  exchange_failed: [503, "unavailable", "google_unavailable"],
};

/** GoogleIntegrationError → respuesta de la API. Devuelve true si respondió. */
export function googleErrorReply(err: unknown, reply: FastifyReply): boolean {
  if (!(err instanceof GoogleIntegrationError)) return false;
  const [status, error, reason] = STATUS[err.reason];
  reply.code(status).send({ error, reason, message: err.message });
  return true;
}

export function googleRoutes(app: FastifyInstance, o: GoogleRoutesOptions): void {
  const g = o.google;
  const trusted = new Set(o.trustedOrigins);
  const clock = o.clock ?? (() => new Date());
  // una pasada manual por minuto por negocio (en memoria: un proceso)
  const syncLimiter = new FixedWindowLimiter(1, 60_000, () => clock().getTime());

  const consoleBack = (params: Record<string, string>) => `${o.consoleURL}/integraciones?${new URLSearchParams(params)}`;
  const fail = (reply: FastifyReply, reason: GoogleCallbackReason) =>
    reply.header("cache-control", "no-store").redirect(consoleBack({ google: "error", reason }), 302);

  // ---------- callback (sin guardia: la sesión viene en la cookie y se verifica aquí) ----------
  app.get(`${PREFIX}/callback`, { config: { selfAuth: true } }, async (req, reply) => {
    if (!g) return fail(reply, "not_configured");
    const q = CallbackQuery.safeParse(req.query);
    if (!q.success) return fail(reply, "invalid_state");
    if (q.data.error) return fail(reply, q.data.error === "access_denied" ? "denied" : "provider_error");
    const identity = await o.identify(req);
    if (!identity) return fail(reply, "no_session");
    const b = identity.business;
    // solo un administrador de un negocio activo conecta cuentas (la misma regla que la guardia para escribir)
    if (!b || b.role !== "merchant_admin" || b.status !== "active") return fail(reply, "forbidden");
    // el state debe ser el que se firmó para ESTE negocio y ESTE usuario: un código ajeno no sirve
    const state = g.oauth.consume(q.data.state, { tenantId: b.tenantId, userId: identity.user.id });
    if (!state.ok) return fail(reply, state.reason);
    if (!q.data.code) return fail(reply, "invalid_state");
    try {
      await g.service.completeConnection(b.tenantId, q.data.code, g.redirectUri);
    } catch (err) {
      if (err instanceof GoogleIntegrationError) {
        if (err.reason === "no_refresh_token") return fail(reply, "no_refresh_token");
        if (err.reason === "missing_scopes") return fail(reply, "missing_scopes");
      }
      req.log.warn({ tenantId: b.tenantId, err: err instanceof Error ? err.name : "error" }, "google: no se pudo completar la conexión");
      return fail(reply, "exchange_failed");
    }
    return reply.header("cache-control", "no-store").redirect(consoleBack({ google: "ok" }), 302);
  });

  // ---------- el resto, detrás de la guardia (corre antes de leer cuerpos) ----------
  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    /** Lo que la guardia deja pasar en lecturas pero es solo del administrador. */
    const adminOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (req.merchant.role === "merchant_admin") return true;
      reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
      return false;
    };

    inner.get(`${PREFIX}/status`, async (req): Promise<GoogleStatus> => {
      if (!g) return { configured: false };
      return g.service.status(req.merchant.tenantId);
    });

    // GET y POST: crea un state, así que además de la guardia se exige un origen de confianza si viene la cabecera
    const connect = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!g) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const origin = req.headers.origin;
      if ((origin !== undefined && !trusted.has(String(origin))) || req.headers["sec-fetch-site"] === "cross-site") {
        return reply.code(403).send({ error: "forbidden_origin", message: "Origen no permitido" });
      }
      if (req.merchant.status !== "active") {
        return send(reply, 403, "forbidden", "business_suspended", "El negocio está suspendido");
      }
      const state = g.oauth.issue(req.merchant.tenantId, req.merchantUserId);
      reply.header("cache-control", "no-store");
      return { url: googleAuthUrl({ clientId: g.clientId, redirectUri: g.redirectUri, state, authUrl: g.authUrl }) };
    };
    inner.get(`${PREFIX}/connect`, connect);
    inner.post(`${PREFIX}/connect`, connect);

    inner.get(`${PREFIX}/calendars`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      return { calendars: await g.service.listCalendars(req.merchant.tenantId) };
    });

    /** El vínculo ya está guardado: se importa y se espeja enseguida, sin esperar al trabajo periódico. */
    const kick = (req: FastifyRequest, tenantId: string, resourceId: string) => {
      o.background.track(
        g!.service
          .linkId(tenantId, resourceId)
          .then((id) => (id ? g!.service.syncLinkNow(tenantId, id) : null))
          .catch((err) => req.log.error({ err: err instanceof Error ? err.name : "error" }, "google: la sincronización inicial falló")),
      );
    };

    inner.put(`${PREFIX}/links/:resourceId`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      const params = ResourceParam.safeParse(req.params);
      if (!params.success) return send(reply, 404, "not_found", "not_found", "Recurso no encontrado");
      const input = parse(GoogleLinkPut, req.body, reply);
      if (!input) return;
      const { tenantId } = req.merchant;
      const link = await g.service.link(tenantId, params.data.resourceId, input);
      kick(req, tenantId, params.data.resourceId);
      return link;
    });

    inner.patch(`${PREFIX}/links/:resourceId`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      const params = ResourceParam.safeParse(req.params);
      if (!params.success) return send(reply, 404, "not_found", "not_found", "Recurso no encontrado");
      const patch = parse(GoogleLinkPatch, req.body, reply);
      if (!patch) return;
      const { tenantId } = req.merchant;
      const link = await g.service.updateLink(tenantId, params.data.resourceId, patch);
      kick(req, tenantId, params.data.resourceId);
      return link;
    });

    inner.delete(`${PREFIX}/links/:resourceId`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      const params = ResourceParam.safeParse(req.params);
      if (!params.success) return send(reply, 404, "not_found", "not_found", "Recurso no encontrado");
      if (!(await g.service.unlink(req.merchant.tenantId, params.data.resourceId))) {
        return send(reply, 404, "not_found", "not_found", "Ese recurso no está vinculado a un calendario");
      }
      return reply.code(204).send();
    });

    inner.post(`${PREFIX}/disconnect`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      if (!(await g.service.disconnect(req.merchant.tenantId))) {
        return send(reply, 409, "conflict", "google_not_connected", "No hay una cuenta de Google conectada");
      }
      return reply.code(204).send();
    });

    inner.post(`${PREFIX}/sync`, async (req, reply) => {
      if (!g) return notConfigured(reply);
      const { tenantId } = req.merchant;
      const status = await g.service.status(tenantId);
      if (!status.connected) return send(reply, 409, "conflict", "google_not_connected", "No hay una cuenta de Google conectada");
      if (status.status !== "ok") return send(reply, 409, "conflict", "google_auth_revoked", "Google revocó el acceso: vuelve a conectar la cuenta");
      if (!syncLimiter.take(tenantId)) {
        return send(reply, 429, "too_many_requests", "google_sync_rate_limited", "Ya se sincronizó hace poco: espera un minuto");
      }
      return g.service.syncNow(tenantId);
    });
  });
}
