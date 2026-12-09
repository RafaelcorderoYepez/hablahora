import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  KnowledgeFileQuery,
  KnowledgeLinkCreate,
  KnowledgeListQuery,
  KnowledgeNoteCreate,
  KnowledgeTextQuery,
  KnowledgeUpdate,
  MAX_KNOWLEDGE_CHARS,
  MAX_KNOWLEDGE_FILE_BYTES,
  type ErrorReason,
} from "@hablahora/contracts";
import { KnowledgeError, knowledge as knowledgeCore, type BackgroundTasks, type KnowledgeService } from "@hablahora/core";
import { z } from "zod";
import { parse } from "./validate.js";

/**
 * Base de conocimiento del negocio (/api/merchant/knowledge). Lee todo el equipo; escribe solo merchant_admin
 * y solo desde las consolas (la guardia de merchantRoutes). Los archivos llegan como cuerpo crudo con su
 * content-type: nunca se guardan ni se sirven de vuelta, solo su texto extraído.
 */

const PREFIX = "/api/merchant/knowledge";
/** los únicos tipos que acepta la subida de archivos (el resto, 415) */
export const KNOWLEDGE_UPLOAD_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
];
/** un texto de 400.000 caracteres en JSON puede pesar más que el 1 MB por defecto de Fastify */
const NOTE_BODY_LIMIT = 2 * 1024 * 1024;

const IdParam = z.object({ id: z.uuid() });

export interface KnowledgeRoutesOptions {
  knowledge: KnowledgeService;
  background: BackgroundTasks;
  /** la guardia de /api/merchant: se corre antes de leer el cuerpo */
  guard: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: "not_found", reason: "knowledge_not_found", message: "Fuente no encontrada" });

/** Nombre del archivo sin ruta ni caracteres de control, de a lo más 160 caracteres (conserva la extensión). */
export function cleanFilename(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (base.length <= 160) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : "";
  return base.slice(0, 160 - ext.length) + ext;
}

export function knowledgeRoutes(app: FastifyInstance, o: KnowledgeRoutesOptions): void {
  const { knowledge, background } = o;
  // todo este módulo pasa por la guardia antes de leer el cuerpo (un anónimo no hace leer 10 MB al servidor)
  app.addHook("onRequest", o.guard);

  // Los cuerpos crudos de los archivos: solo en este contexto, así el resto de las rutas conserva sus parsers.
  // Fastify ya trae uno para text/plain: se reemplaza aquí (y solo aquí) para entregar el Buffer sin decodificar.
  app.removeContentTypeParser("text/plain");
  app.addContentTypeParser(KNOWLEDGE_UPLOAD_TYPES, { parseAs: "buffer", bodyLimit: MAX_KNOWLEDGE_FILE_BYTES }, (_req, body, done) => done(null, body));

  /** Procesa en segundo plano sin que un fallo pueda tumbar el proceso (el servicio ya anota los fallos de la fuente). */
  const inBackground = (req: FastifyRequest, what: string, job: () => Promise<unknown>) => {
    background.track(job().catch((err) => req.log.error({ err }, `knowledge: ${what} falló`)));
  };

  app.get(PREFIX, async (req, reply) => {
    const q = parse(KnowledgeListQuery, req.query, reply);
    if (!q) return;
    const tenantId = req.merchant.tenantId;
    const [items, maxSources] = await Promise.all([knowledge.list(tenantId, { locationId: q.locationId }), knowledge.maxSources(tenantId)]);
    return { items, maxSources };
  });

  app.post(`${PREFIX}/files`, async (req, reply) => {
    const body = req.body;
    // sin cuerpo o con un tipo que no es de los permitidos, Fastify ya respondió 415; esto cubre el cuerpo vacío
    if (!Buffer.isBuffer(body)) throw new KnowledgeError("knowledge_unsupported_type", "formato no soportado (PDF, Word, TXT o Markdown)");
    const q = parse(KnowledgeFileQuery, req.query, reply);
    if (!q) return;
    const filename = cleanFilename(q.filename);
    if (!filename) {
      return reply.code(400).send({ error: "invalid_input", message: "Revisa los datos enviados", issues: [{ path: "filename", message: "Falta el nombre del archivo" }] });
    }
    const mime = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    // los primeros bytes mandan, no el content-type ni el nombre: un archivo que no es lo que dice se rechaza antes de registrarlo
    if (body.length > 0) {
      const kind = knowledgeCore.detectKnowledgeFormat({ filename, mime, bytes: body });
      // un texto no tiene bytes NUL: si los trae, es un binario con nombre de texto
      if ((kind === "txt" || kind === "md" || kind === "html") && body.subarray(0, 8192).includes(0)) {
        throw new KnowledgeError("knowledge_unsupported_type", "formato no soportado (PDF, Word, TXT o Markdown)");
      }
    }
    const source = await knowledge.registerFile(req.merchant.tenantId, {
      title: q.title ?? filename,
      filename,
      mime,
      bytes: body.length,
      locationId: q.locationId,
    });
    inBackground(req, "procesar un archivo", () => knowledge.processFile(req.merchant.tenantId, source.id, body));
    return reply.code(202).send(source);
  });

  app.post(`${PREFIX}/links`, async (req, reply) => {
    const input = parse(KnowledgeLinkCreate, req.body, reply);
    if (!input) return;
    const source = await knowledge.registerLink(req.merchant.tenantId, input);
    inBackground(req, "leer un enlace", () => knowledge.processLink(req.merchant.tenantId, source.id));
    return reply.code(202).send(source);
  });

  app.post(`${PREFIX}/notes`, { bodyLimit: NOTE_BODY_LIMIT }, async (req, reply) => {
    const input = parse(KnowledgeNoteCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await knowledge.createNote(req.merchant.tenantId, input));
  });

  app.get(`${PREFIX}/:id`, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const q = parse(KnowledgeTextQuery, req.query, reply);
    if (!q) return;
    const { tenantId } = req.merchant;
    const source = await knowledge.get(tenantId, params.data.id);
    return { ...source, text: await knowledge.getText(tenantId, params.data.id, q) };
  });

  // el texto completo de una nota, para editarla: solo administradores (la guardia), nunca en caché ni en el log
  app.get(`${PREFIX}/:id/text`, async (req, reply) => {
    if (req.merchant.role !== "merchant_admin") {
      return reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
    }
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const text = await knowledge.getNoteText(req.merchant.tenantId, params.data.id);
    return reply.header("Cache-Control", "no-store").send({ text });
  });

  app.patch(`${PREFIX}/:id`, { bodyLimit: NOTE_BODY_LIMIT }, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const patch = parse(KnowledgeUpdate, req.body, reply);
    if (!patch) return;
    return knowledge.update(req.merchant.tenantId, params.data.id, patch);
  });

  app.post(`${PREFIX}/:id/resync`, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    const { tenantId } = req.merchant;
    const id = params.data.id;
    // 404 si no es del negocio, 422 si no es un enlace, 409 si ya se está leyendo
    const source = await knowledge.beginResync(tenantId, id);
    inBackground(req, "volver a leer un enlace", () => knowledge.processLink(tenantId, id));
    return reply.code(202).send(source);
  });

  app.delete(`${PREFIX}/:id`, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply);
    await knowledge.remove(req.merchant.tenantId, params.data.id);
    return reply.code(204).send();
  });
}

/** KnowledgeError → código HTTP (el motivo viaja tal cual para que la consola lo traduzca). */
const STATUS: Record<KnowledgeError["reason"], number> = {
  knowledge_too_large: 413,
  knowledge_unsupported_type: 415,
  knowledge_url_blocked: 422,
  knowledge_fetch_failed: 422,
  knowledge_empty: 422,
  knowledge_not_found: 404,
};

export const knowledgeErrorStatus = (reason: KnowledgeError["reason"]): number => STATUS[reason];

/**
 * Errores de la base de conocimiento para el manejador de /api/merchant. Devuelve true si respondió.
 * Los errores propios de Fastify al leer el cuerpo (demasiado grande, tipo no admitido) se traducen aquí,
 * solo para estas rutas: el logo sigue con los suyos.
 */
export function knowledgeErrorReply(err: unknown, req: FastifyRequest, reply: FastifyReply): boolean {
  const send = (status: number, error: string, reason: ErrorReason, message: string) => {
    reply.code(status).send({ error, reason, message });
    return true;
  };
  if (err instanceof KnowledgeError) {
    const status = STATUS[err.reason];
    return send(status, status === 413 ? "too_large" : status === 415 ? "unsupported_media_type" : status === 404 ? "not_found" : "unprocessable", err.reason, err.message);
  }
  if (!req.url.split("?")[0].startsWith(PREFIX)) return false;
  const code = (err as { code?: string }).code;
  const status = (err as { statusCode?: number }).statusCode;
  if (code === "FST_ERR_CTP_BODY_TOO_LARGE" || status === 413) {
    const path = req.url.split("?")[0];
    const note = path.endsWith("/notes") || req.method === "PATCH";
    return send(413, "too_large", "knowledge_too_large", note ? `El texto puede tener hasta ${MAX_KNOWLEDGE_CHARS.toLocaleString("es")} caracteres` : "El archivo puede pesar hasta 10 MB");
  }
  if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" || status === 415) {
    return send(415, "unsupported_media_type", "knowledge_unsupported_type", "Formato no soportado (PDF, Word, TXT o Markdown)");
  }
  return false;
}
