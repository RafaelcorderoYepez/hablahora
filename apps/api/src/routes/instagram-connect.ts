import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { InstagramSiteBody, type ErrorReason, type InstagramCallbackReason, type InstagramStatus } from "@hablahora/contracts";
import { InstagramConnectError, type InstagramAccountClient, type InstagramConnectService } from "@hablahora/core";
import { z } from "zod";
import type { Identity } from "../identity.js";
import type { MetaOAuthState } from "../meta-oauth.js";
import { parse } from "./validate.js";

/**
 * Conexión de Instagram por sitio (/api/merchant/integrations/instagram). Lee todo el equipo (`status`); el resto es de
 * merchant_admin. Sin la configuración del servidor (`instagram` ausente: falta META_APP_ID u otra variable) solo `status`
 * responde (`configured: false`) y el resto da 409 `instagram_not_configured`.
 *
 * Igual que Google: el callback es la única ruta fuera de la guardia (Meta redirige el navegador del usuario con la
 * cookie de su sesión, por el origen de la consola) y cualquier falla vuelve a la consola con un motivo de una lista
 * cerrada, sin repetir nada de lo recibido. Ni los códigos ni los tokens llegan jamás a un log o a una respuesta.
 */

const PREFIX = "/api/merchant/integrations/instagram";
const CallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(1024).optional(),
  error: z.string().max(200).optional(),
  error_reason: z.string().max(200).optional(),
});

export interface InstagramConnectDeps {
  service: InstagramConnectService;
  client: InstagramAccountClient;
  oauth: MetaOAuthState;
  redirectUri: string;
}

export interface InstagramConnectRoutesOptions {
  instagram?: InstagramConnectDeps;
  consoleURL: string;
  trustedOrigins: string[];
  /** la guardia de /api/merchant (sesión, origen de las escrituras, rol, estado del negocio) */
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** la sesión sin guardia (el callback decide qué responder cuando falla) */
  identify: (req: FastifyRequest) => Promise<Identity | null>;
}

const send = (reply: FastifyReply, status: number, error: string, reason: ErrorReason, message: string) =>
  reply.code(status).send({ error, reason, message });

const notConfigured = (reply: FastifyReply) =>
  send(reply, 409, "conflict", "instagram_not_configured", "La conexión con Instagram no está activada en este servidor");

const STATUS: Record<InstagramConnectError["reason"], [number, string, ErrorReason]> = {
  location_not_found: [404, "not_found", "location_not_found"],
  not_connected: [409, "conflict", "instagram_not_connected"],
  needs_reconnect: [409, "conflict", "instagram_needs_reconnect"],
  refresh_too_early: [409, "conflict", "instagram_refresh_too_early"],
  refresh_failed: [409, "conflict", "instagram_refresh_failed"],
  unavailable: [503, "unavailable", "instagram_unavailable"],
  // solo del callback; si llegaran a una ruta JSON, serían un fallo de Instagram
  not_professional: [503, "unavailable", "instagram_unavailable"],
  account_in_use: [503, "unavailable", "instagram_unavailable"],
  exchange_failed: [503, "unavailable", "instagram_unavailable"],
  subscribe_failed: [503, "unavailable", "instagram_unavailable"],
};

export function instagramConnectRoutes(app: FastifyInstance, o: InstagramConnectRoutesOptions): void {
  const ig = o.instagram;
  const trusted = new Set(o.trustedOrigins);
  const consoleBack = (params: Record<string, string>) => `${o.consoleURL}/integraciones?${new URLSearchParams(params)}`;
  const fail = (reply: FastifyReply, reason: InstagramCallbackReason) =>
    reply.header("cache-control", "no-store").redirect(consoleBack({ instagram: "error", reason }), 302);

  // ---------- callback (sin guardia: la sesión viene en la cookie y se verifica aquí) ----------
  app.get(`${PREFIX}/callback`, { config: { selfAuth: true } }, async (req, reply) => {
    if (!ig) return fail(reply, "not_configured");
    const q = CallbackQuery.safeParse(req.query);
    if (!q.success) return fail(reply, "invalid_state");
    if (q.data.error) return fail(reply, q.data.error === "access_denied" ? "denied" : "provider_error");
    const identity = await o.identify(req);
    if (!identity) return fail(reply, "no_session");
    const b = identity.business;
    // solo un administrador de un negocio activo conecta cuentas (la misma regla que la guardia para escribir)
    if (!b || b.role !== "merchant_admin" || b.status !== "active") return fail(reply, "forbidden");
    // el state debe ser el que se firmó para ESTE negocio y ESTE usuario: un código ajeno no sirve
    const state = ig.oauth.consume(q.data.state, { tenantId: b.tenantId, userId: identity.user.id });
    if (!state.ok) return fail(reply, state.reason);
    if (!q.data.code) return fail(reply, "invalid_state");
    // Meta puede añadir "#_" al final del código en la redirección; no forma parte del código
    const code = q.data.code.replace(/#_$/, "");
    try {
      await ig.service.complete(b.tenantId, state.locationId, code, ig.redirectUri);
    } catch (err) {
      if (err instanceof InstagramConnectError) {
        if (err.reason === "not_professional" || err.reason === "account_in_use" || err.reason === "subscribe_failed" || err.reason === "location_not_found") {
          return fail(reply, err.reason);
        }
      } else {
        req.log.warn({ tenantId: b.tenantId, err: err instanceof Error ? err.name : "error" }, "instagram: no se pudo completar la conexión");
      }
      return fail(reply, "exchange_failed");
    }
    return reply.header("cache-control", "no-store").redirect(consoleBack({ instagram: "ok" }), 302);
  });

  // ---------- el resto, detrás de la guardia (corre antes de leer cuerpos) ----------
  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    const adminOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (req.merchant.role === "merchant_admin") return true;
      reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
      return false;
    };

    /** InstagramConnectError → respuesta de la API. */
    const reply409 = (err: unknown, reply: FastifyReply) => {
      if (!(err instanceof InstagramConnectError)) throw err;
      const [status, error, reason] = STATUS[err.reason];
      return send(reply, status, error, reason, err.message);
    };

    inner.get(`${PREFIX}/status`, async (req): Promise<InstagramStatus> => {
      if (!ig) return { configured: false };
      return { configured: true, sites: await ig.service.status(req.merchant.tenantId) };
    });

    // solo POST: crea un state, así que además de la guardia se exige un origen de confianza si viene la cabecera
    inner.post(`${PREFIX}/connect`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const origin = req.headers.origin;
      if ((origin !== undefined && !trusted.has(String(origin))) || req.headers["sec-fetch-site"] === "cross-site") {
        return reply.code(403).send({ error: "forbidden_origin", message: "Origen no permitido" });
      }
      if (req.merchant.status !== "active") return send(reply, 403, "forbidden", "business_suspended", "El negocio está suspendido");
      const body = parse(InstagramSiteBody, req.body, reply);
      if (!body) return;
      // el sitio debe ser de este negocio (bajo RLS: uno ajeno no existe)
      if (!(await ig.service.siteExists(req.merchant.tenantId, body.locationId))) {
        return send(reply, 404, "not_found", "location_not_found", "Sitio no encontrado");
      }
      const state = ig.oauth.issue(req.merchant.tenantId, req.merchantUserId, body.locationId);
      reply.header("cache-control", "no-store");
      return { url: ig.client.authorizeUrl({ redirectUri: ig.redirectUri, state }) };
    });

    inner.post(`${PREFIX}/disconnect`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      const body = parse(InstagramSiteBody, req.body, reply);
      if (!body) return;
      try {
        await ig.service.disconnect(req.merchant.tenantId, body.locationId);
      } catch (err) {
        return reply409(err, reply);
      }
      return reply.code(204).send();
    });

    inner.post(`${PREFIX}/refresh`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      const body = parse(InstagramSiteBody, req.body, reply);
      if (!body) return;
      try {
        await ig.service.refreshSite(req.merchant.tenantId, body.locationId);
      } catch (err) {
        return reply409(err, reply);
      }
      return reply.code(204).send();
    });
  });
}
