import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  INSTAGRAM_SELECTION_ID,
  InstagramSelectBody,
  InstagramSiteBody,
  type ErrorReason,
  type InstagramCallbackReason,
  type InstagramSelection,
  type InstagramStatus,
} from "@hablahora/contracts";
import { InstagramConnectError, type InstagramAssignedAccount, type InstagramUnifiedClient, type InstagramConnectService } from "@hablahora/core";
import { z } from "zod";
import type { Identity } from "../identity.js";
import type { MetaOAuthState } from "../meta-oauth.js";
import type { PendingSelections } from "../messenger-selection.js";
import { parse } from "./validate.js";

/**
 * Conexión de Instagram por sitio (/api/merchant/integrations/instagram) con Unified Login (diálogo de Facebook con
 * `config_id`). Lee todo el equipo (`status`); el resto es de merchant_admin. Sin la configuración del servidor (`instagram`
 * ausente: falta META_APP_ID, META_IG_CONFIG_ID u otra variable) solo `status` responde (`configured: false`) y el resto da
 * 409 `instagram_not_configured`.
 *
 * Como Google y Messenger: el callback es la única ruta fuera de la guardia (Meta redirige el navegador del usuario con la
 * cookie de su sesión, por el origen de la consola) y cualquier falla vuelve a la consola con un motivo de una lista
 * cerrada, sin repetir nada de lo recibido. Ni los códigos ni los tokens llegan jamás a un log o a una respuesta.
 *
 * Una persona puede compartir varias cuentas: con una se conecta directo; con varias el callback guarda una selección
 * pendiente (en memoria, cifrada, 10 min, de un solo uso, ligada a negocio y usuario) y manda a la consola a elegir.
 */

const PREFIX = "/api/merchant/integrations/instagram";
const CallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(1024).optional(),
  error: z.string().max(200).optional(),
  error_reason: z.string().max(200).optional(),
});
const SelectionParams = z.object({ id: z.string().regex(INSTAGRAM_SELECTION_ID) });

export interface InstagramConnectDeps {
  service: InstagramConnectService;
  client: InstagramUnifiedClient;
  oauth: MetaOAuthState;
  selections: PendingSelections;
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

type AccountChoice = Parameters<InstagramConnectService["select"]>[2];
/** La cuenta con su token → el elemento que guarda la selección (el vencimiento va como ISO) y de vuelta. */
const itemOf = (a: InstagramAssignedAccount) => ({ id: a.id, name: a.username, token: a.token, expiresAt: a.tokenExpiresAt?.toISOString() ?? null });
const choiceOf = (a: InstagramAssignedAccount | { id: string; name: string; token: string; expiresAt?: string | null }): AccountChoice =>
  "username" in a ? a : { id: a.id, username: a.name, token: a.token, tokenExpiresAt: a.expiresAt ?? null };

const send = (reply: FastifyReply, status: number, error: string, reason: ErrorReason, message: string) => reply.code(status).send({ error, reason, message });

const notConfigured = (reply: FastifyReply) =>
  send(reply, 409, "conflict", "instagram_not_configured", "La conexión con Instagram no está activada en este servidor");

/** Los motivos que pueden llegar a una ruta JSON (los de `complete`, `no_accounts` y `exchange_failed`, solo salen en el callback). */
const STATUS: Partial<Record<InstagramConnectError["reason"], [number, string, ErrorReason]>> = {
  location_not_found: [404, "not_found", "location_not_found"],
  not_connected: [409, "conflict", "instagram_not_connected"],
  account_in_use: [409, "conflict", "instagram_account_in_use"],
  subscribe_failed: [503, "unavailable", "instagram_subscribe_failed"],
};

export function instagramConnectRoutes(app: FastifyInstance, o: InstagramConnectRoutesOptions): void {
  const ig = o.instagram;
  const trusted = new Set(o.trustedOrigins);
  const consoleBack = (params: Record<string, string>) => `${o.consoleURL}/integraciones?${new URLSearchParams(params)}`;
  const fail = (reply: FastifyReply, reason: InstagramCallbackReason) =>
    reply.header("cache-control", "no-store").redirect(consoleBack({ instagram: "error", reason }), 302);

  /** Conecta la cuenta y devuelve la respuesta del callback (éxito o motivo cerrado). */
  const connectAccount = async (req: FastifyRequest, reply: FastifyReply, tenantId: string, locationId: string, account: AccountChoice) => {
    try {
      await ig!.service.select(tenantId, locationId, account);
    } catch (err) {
      if (err instanceof InstagramConnectError && (err.reason === "account_in_use" || err.reason === "subscribe_failed" || err.reason === "location_not_found")) {
        return fail(reply, err.reason);
      }
      req.log.warn({ tenantId, err: err instanceof Error ? err.name : "error" }, "instagram: no se pudo conectar la cuenta");
      return fail(reply, "exchange_failed");
    }
    return reply.header("cache-control", "no-store").redirect(consoleBack({ instagram: "ok" }), 302);
  };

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
    // el state debe ser el que se firmó para ESTE negocio y ESTE usuario (y para Instagram: uno de Messenger no vale)
    const state = ig.oauth.consume(q.data.state, { tenantId: b.tenantId, userId: identity.user.id });
    if (!state.ok) return fail(reply, state.reason);
    if (!q.data.code) return fail(reply, "invalid_state");
    const code = q.data.code.replace(/#_$/, "");
    let accounts: InstagramAssignedAccount[];
    try {
      accounts = await ig.service.complete(b.tenantId, state.locationId, code, ig.redirectUri);
    } catch (err) {
      if (err instanceof InstagramConnectError && err.reason === "location_not_found") return fail(reply, "location_not_found");
      if (!(err instanceof InstagramConnectError)) {
        req.log.warn({ tenantId: b.tenantId, err: err instanceof Error ? err.name : "error" }, "instagram: no se pudo completar la conexión");
      }
      return fail(reply, "exchange_failed");
    }
    if (accounts.length === 0) return fail(reply, "no_accounts");
    if (accounts.length === 1) return connectAccount(req, reply, b.tenantId, state.locationId, choiceOf(accounts[0]));
    const selection = ig.selections.create({ tenantId: b.tenantId, userId: identity.user.id, locationId: state.locationId }, accounts.map(itemOf));
    if (!selection) return fail(reply, "exchange_failed"); // servidor lleno de selecciones: "inténtalo de nuevo en unos minutos"
    return reply.header("cache-control", "no-store").redirect(consoleBack({ instagram: "select", selection }), 302);
  });

  // ---------- el resto, detrás de la guardia (corre antes de leer cuerpos) ----------
  app.register(async (inner) => {
    inner.addHook("onRequest", o.guard);

    // la guardia ya exige origen de confianza, rol de administrador y negocio no suspendido en toda escritura (POST/DELETE);
    // aquí solo se protegen las lecturas de la selección, que la guardia deja pasar a cualquier miembro
    const adminOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (req.merchant.role === "merchant_admin") return true;
      reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
      return false;
    };
    const reply409 = (err: unknown, reply: FastifyReply) => {
      if (!(err instanceof InstagramConnectError)) throw err;
      const [status, error, reason] = STATUS[err.reason] ?? [503, "unavailable", "instagram_subscribe_failed"];
      return send(reply, status, error, reason as ErrorReason, err.message);
    };
    const gone = (reply: FastifyReply) => send(reply, 404, "not_found", "instagram_selection_expired", "La selección no existe o venció");

    inner.get(`${PREFIX}/status`, async (req): Promise<InstagramStatus> => {
      if (!ig) return { configured: false };
      return { configured: true, sites: await ig.service.status(req.merchant.tenantId) };
    });

    inner.post(`${PREFIX}/connect`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      const origin = req.headers.origin;
      if ((origin !== undefined && !trusted.has(String(origin))) || req.headers["sec-fetch-site"] === "cross-site") {
        return reply.code(403).send({ error: "forbidden_origin", message: "Origen no permitido" });
      }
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

    // las cuentas entre las que elegir: solo ids y nombres, y solo para quien inició el flujo
    inner.get(`${PREFIX}/selection/:id`, async (req, reply): Promise<InstagramSelection | undefined> => {
      if (!ig) return notConfigured(reply);
      if (!adminOnly(req, reply)) return;
      const params = SelectionParams.safeParse(req.params);
      if (!params.success) return gone(reply);
      const found = ig.selections.peek(params.data.id, { tenantId: req.merchant.tenantId, userId: req.merchantUserId });
      if (!found) return gone(reply);
      const locationName = await ig.service.siteName(req.merchant.tenantId, found.locationId);
      if (locationName === null) return gone(reply);
      reply.header("cache-control", "no-store");
      return { locationId: found.locationId, locationName, accounts: found.pages };
    });

    inner.post(`${PREFIX}/select`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      const body = parse(InstagramSelectBody, req.body, reply);
      if (!body) return;
      const owner = { tenantId: req.merchant.tenantId, userId: req.merchantUserId };
      const taken = ig.selections.take(body.selectionId, owner, body.accountId);
      if (!taken.ok) return taken.reason === "page_not_found" ? send(reply, 404, "not_found", "instagram_account_not_found", "Esa cuenta no está entre las compartidas") : gone(reply);
      try {
        const r = await ig.service.select(owner.tenantId, taken.locationId, choiceOf(taken.page));
        ig.selections.finish(body.selectionId, owner); // se gasta solo tras conectar bien
        reply.header("cache-control", "no-store");
        return { username: r.username };
      } catch (err) {
        ig.selections.release(body.selectionId, owner); // account_in_use, suscripción o base: se puede elegir otra o reintentar
        return reply409(err, reply);
      }
    });

    // cancelar la elección: descarta la selección (solo la del propio usuario; no revela nada si no existe)
    inner.delete(`${PREFIX}/selection/:id`, async (req, reply) => {
      if (!ig) return notConfigured(reply);
      const params = SelectionParams.safeParse(req.params);
      if (params.success) ig.selections.discard(params.data.id, { tenantId: req.merchant.tenantId, userId: req.merchantUserId });
      return reply.code(204).send();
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
  });
}
