import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  MESSENGER_SELECTION_ID,
  MessengerSelectBody,
  MessengerSiteBody,
  type ErrorReason,
  type MessengerCallbackReason,
  type MessengerSelection,
  type MessengerStatus,
} from "@hablahora/contracts";
import { MessengerConnectError, type FacebookPage, type FacebookPagesClient, type MessengerConnectService } from "@hablahora/core";
import { z } from "zod";
import type { Identity } from "../identity.js";
import type { MetaOAuthState } from "../meta-oauth.js";
import type { PendingSelections } from "../messenger-selection.js";
import { parse } from "./validate.js";

/**
 * Conexión de Messenger por sitio (/api/merchant/integrations/messenger) con Facebook Login. Lee todo el equipo (`status`);
 * el resto es de merchant_admin. Sin la configuración del servidor (falta META_APP_ID u otra variable de Meta) solo `status`
 * responde (`configured: false`) y el resto da 409 `messenger_not_configured`.
 *
 * Como Instagram y Google: el callback es la única ruta fuera de la guardia (Facebook redirige el navegador con la cookie
 * de la sesión) y cualquier falla vuelve a la consola con un motivo de una lista cerrada, sin repetir nada de lo recibido.
 * Ni los códigos ni los tokens llegan jamás a un log o a una respuesta.
 *
 * Una persona puede autorizar varias páginas: con una se conecta directo; con varias el callback guarda una selección
 * pendiente (en memoria, cifrada, 10 min, de un solo uso, ligada a negocio y usuario) y manda a la consola a elegir.
 */

const PREFIX = "/api/merchant/integrations/messenger";
const CallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(1024).optional(),
  error: z.string().max(200).optional(),
  error_reason: z.string().max(200).optional(),
});
const SelectionParams = z.object({ id: z.string().regex(MESSENGER_SELECTION_ID) });

export interface MessengerConnectDeps {
  service: MessengerConnectService;
  client: FacebookPagesClient;
  oauth: MetaOAuthState;
  selections: PendingSelections;
  redirectUri: string;
}

export interface MessengerConnectRoutesOptions {
  messenger?: MessengerConnectDeps;
  consoleURL: string;
  trustedOrigins: string[];
  /** la guardia de /api/merchant (sesión, origen de las escrituras, rol, estado del negocio) */
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** la sesión sin guardia (el callback decide qué responder cuando falla) */
  identify: (req: FastifyRequest) => Promise<Identity | null>;
}

const send = (reply: FastifyReply, status: number, error: string, reason: ErrorReason, message: string) => reply.code(status).send({ error, reason, message });

const notConfigured = (reply: FastifyReply) =>
  send(reply, 409, "conflict", "messenger_not_configured", "La conexión con Messenger no está activada en este servidor");

const STATUS: Record<MessengerConnectError["reason"], [number, string, ErrorReason]> = {
  location_not_found: [404, "not_found", "location_not_found"],
  not_connected: [409, "conflict", "messenger_not_connected"],
  account_in_use: [409, "conflict", "messenger_account_in_use"],
  subscribe_failed: [503, "unavailable", "messenger_subscribe_failed"],
  // solo del callback; si llegaran a una ruta JSON, serían un fallo de Facebook
  no_pages: [503, "unavailable", "messenger_subscribe_failed"],
  exchange_failed: [503, "unavailable", "messenger_subscribe_failed"],
};

export function messengerConnectRoutes(app: FastifyInstance, o: MessengerConnectRoutesOptions): void {
  const msgr = o.messenger;
  const trusted = new Set(o.trustedOrigins);
  const consoleBack = (params: Record<string, string>) => `${o.consoleURL}/integraciones?${new URLSearchParams(params)}`;
  const fail = (reply: FastifyReply, reason: MessengerCallbackReason) =>
    reply.header("cache-control", "no-store").redirect(consoleBack({ messenger: "error", reason }), 302);

  /** Conecta la página y devuelve la respuesta del callback (éxito o motivo cerrado). */
  const connectPage = async (req: FastifyRequest, reply: FastifyReply, tenantId: string, locationId: string, page: FacebookPage) => {
    try {
      await msgr!.service.select(tenantId, locationId, page);
    } catch (err) {
      if (err instanceof MessengerConnectError && (err.reason === "account_in_use" || err.reason === "subscribe_failed" || err.reason === "location_not_found")) {
        return fail(reply, err.reason);
      }
      req.log.warn({ tenantId, err: err instanceof Error ? err.name : "error" }, "messenger: no se pudo conectar la página");
      return fail(reply, "exchange_failed");
    }
    return reply.header("cache-control", "no-store").redirect(consoleBack({ messenger: "ok" }), 302);
  };

  // ---------- callback (sin guardia: la sesión viene en la cookie y se verifica aquí) ----------
  app.get(`${PREFIX}/callback`, { config: { selfAuth: true } }, async (req, reply) => {
    if (!msgr) return fail(reply, "not_configured");
    const q = CallbackQuery.safeParse(req.query);
    if (!q.success) return fail(reply, "invalid_state");
    if (q.data.error) return fail(reply, q.data.error === "access_denied" ? "denied" : "provider_error");
    const identity = await o.identify(req);
    if (!identity) return fail(reply, "no_session");
    const b = identity.business;
    // solo un administrador de un negocio activo conecta páginas (la misma regla que la guardia para escribir)
    if (!b || b.role !== "merchant_admin" || b.status !== "active") return fail(reply, "forbidden");
    // el state debe ser el que se firmó para ESTE negocio y ESTE usuario (y para Messenger: uno de Instagram no vale)
    const state = msgr.oauth.consume(q.data.state, { tenantId: b.tenantId, userId: identity.user.id });
    if (!state.ok) return fail(reply, state.reason);
    if (!q.data.code) return fail(reply, "invalid_state");
    const code = q.data.code.replace(/#_$/, "");
    let pages: FacebookPage[];
    try {
      pages = await msgr.service.complete(b.tenantId, state.locationId, code, msgr.redirectUri);
    } catch (err) {
      if (err instanceof MessengerConnectError && err.reason === "location_not_found") return fail(reply, "location_not_found");
      if (!(err instanceof MessengerConnectError)) {
        req.log.warn({ tenantId: b.tenantId, err: err instanceof Error ? err.name : "error" }, "messenger: no se pudo completar la conexión");
      }
      return fail(reply, "exchange_failed");
    }
    if (pages.length === 0) return fail(reply, "no_pages");
    if (pages.length === 1) return connectPage(req, reply, b.tenantId, state.locationId, pages[0]);
    const selection = msgr.selections.create({ tenantId: b.tenantId, userId: identity.user.id, locationId: state.locationId }, pages);
    return reply.header("cache-control", "no-store").redirect(consoleBack({ messenger: "select", selection }), 302);
  });

  // ---------- el resto, detrás de la guardia (corre antes de leer cuerpos) ----------
  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    const adminOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (req.merchant.role === "merchant_admin") return true;
      reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
      return false;
    };
    /** Las rutas que crean o consumen algo exigen además un origen de confianza (también cuando falta la cabecera). */
    const trustedOrigin = (req: FastifyRequest, reply: FastifyReply): boolean => {
      const origin = req.headers.origin;
      if ((origin !== undefined && !trusted.has(String(origin))) || req.headers["sec-fetch-site"] === "cross-site") {
        reply.code(403).send({ error: "forbidden_origin", message: "Origen no permitido" });
        return false;
      }
      return true;
    };
    const reply409 = (err: unknown, reply: FastifyReply) => {
      if (!(err instanceof MessengerConnectError)) throw err;
      const [status, error, reason] = STATUS[err.reason];
      return send(reply, status, error, reason, err.message);
    };
    const gone = (reply: FastifyReply) => send(reply, 404, "not_found", "messenger_selection_expired", "La selección no existe o venció");

    inner.get(`${PREFIX}/status`, async (req): Promise<MessengerStatus> => {
      if (!msgr) return { configured: false };
      return { configured: true, sites: await msgr.service.status(req.merchant.tenantId) };
    });

    inner.post(`${PREFIX}/connect`, async (req, reply) => {
      if (!msgr) return notConfigured(reply);
      if (!adminOnly(req, reply) || !trustedOrigin(req, reply)) return;
      if (req.merchant.status !== "active") return send(reply, 403, "forbidden", "business_suspended", "El negocio está suspendido");
      const body = parse(MessengerSiteBody, req.body, reply);
      if (!body) return;
      // el sitio debe ser de este negocio (bajo RLS: uno ajeno no existe)
      if (!(await msgr.service.siteExists(req.merchant.tenantId, body.locationId))) {
        return send(reply, 404, "not_found", "location_not_found", "Sitio no encontrado");
      }
      const state = msgr.oauth.issue(req.merchant.tenantId, req.merchantUserId, body.locationId);
      reply.header("cache-control", "no-store");
      return { url: msgr.client.authorizeUrl({ redirectUri: msgr.redirectUri, state }) };
    });

    // las páginas entre las que elegir: solo ids y nombres, y solo para quien inició el flujo
    inner.get(`${PREFIX}/selection/:id`, async (req, reply): Promise<MessengerSelection | undefined> => {
      if (!msgr) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const params = SelectionParams.safeParse(req.params);
      if (!params.success) return gone(reply);
      const found = msgr.selections.peek(params.data.id, { tenantId: req.merchant.tenantId, userId: req.merchantUserId });
      if (!found) return gone(reply);
      const locationName = await msgr.service.siteName(req.merchant.tenantId, found.locationId);
      if (locationName === null) return gone(reply);
      reply.header("cache-control", "no-store");
      return { locationId: found.locationId, locationName, pages: found.pages };
    });

    inner.post(`${PREFIX}/select`, async (req, reply) => {
      if (!msgr) return notConfigured(reply);
      if (!adminOnly(req, reply) || !trustedOrigin(req, reply)) return;
      if (req.merchant.status !== "active") return send(reply, 403, "forbidden", "business_suspended", "El negocio está suspendido");
      const body = parse(MessengerSelectBody, req.body, reply);
      if (!body) return;
      const owner = { tenantId: req.merchant.tenantId, userId: req.merchantUserId };
      const taken = msgr.selections.take(body.selectionId, owner, body.pageId);
      if (!taken.ok) return taken.reason === "page_not_found" ? send(reply, 404, "not_found", "messenger_page_not_found", "Esa página no está entre las autorizadas") : gone(reply);
      try {
        const r = await msgr.service.select(owner.tenantId, taken.locationId, taken.page);
        reply.header("cache-control", "no-store");
        return { pageName: r.pageName };
      } catch (err) {
        return reply409(err, reply);
      }
    });

    // cancelar la elección: descarta la selección (solo la del propio usuario; no revela nada si no existe)
    inner.delete(`${PREFIX}/selection/:id`, async (req, reply) => {
      if (!msgr) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const params = SelectionParams.safeParse(req.params);
      if (params.success) msgr.selections.discard(params.data.id, { tenantId: req.merchant.tenantId, userId: req.merchantUserId });
      return reply.code(204).send();
    });

    inner.post(`${PREFIX}/disconnect`, async (req, reply) => {
      if (!msgr) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const body = parse(MessengerSiteBody, req.body, reply);
      if (!body) return;
      try {
        await msgr.service.disconnect(req.merchant.tenantId, body.locationId);
      } catch (err) {
        return reply409(err, reply);
      }
      return reply.code(204).send();
    });
  });
}
