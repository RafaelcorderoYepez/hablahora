import { createHash } from "node:crypto";
import {
  KNOWLEDGE_MAX_PASSAGE_CHARS,
  KNOWLEDGE_MAX_PASSAGES,
  MAX_KNOWLEDGE_CHARS,
  MAX_KNOWLEDGE_FILE_BYTES,
  MAX_KNOWLEDGE_TITLE_LENGTH,
  type KnowledgeLinkCreate,
  type KnowledgeNoteCreate,
  type KnowledgePassage,
  type KnowledgeSource,
  type KnowledgeText,
  type KnowledgeUpdate,
} from "@hablahora/contracts";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { MerchantError } from "../merchant/common.js";
import { tenantGate } from "../platform/limits.js";
import { chunkText } from "./chunk.js";
import { KnowledgeError } from "./errors.js";
import {
  cleanText,
  detectKnowledgeFormat,
  extractDocument,
  isSupportedUpload,
  type ExtractOptions,
} from "./extract.js";
import { assertFetchableUrl, fetchPublicUrl, type Fetcher } from "./fetch.js";
import { normalizeForIndex, searchTerms } from "./normalize.js";
import { usableSourceSql } from "./usable.js";

// Fuentes de conocimiento del negocio: registrar (rápido, para responder 202), procesar (lento, en
// segundo plano), buscar. Todo pasa por withTenant (RLS). `register*` y `process*` están separados para
// que la API responda de inmediato y el trabajo corra después; no hay estado global.

export interface KnowledgeLogger {
  error(message: string, detail?: unknown): void;
}

export interface KnowledgeServiceOptions {
  db: Db;
  /** descarga de enlaces; por defecto fetchPublicUrl (en tests, uno falso) */
  fetcher?: Fetcher;
  clock?: () => Date;
  /** permite direcciones privadas y cualquier puerto: SOLO desarrollo y tests */
  allowPrivateUrls?: boolean;
  logger?: KnowledgeLogger;
  /** tiempo y memoria del análisis de archivos (por defecto 30 s y 256 MB) */
  parse?: ExtractOptions;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** fallos seguidos al volver a leer un enlace antes de pausar la sincronización automática */
export const MAX_SYNC_FAILURES = 3;
const GENERIC_ERROR = "no se pudo procesar. Inténtalo de nuevo más tarde.";

export interface RegisterFileInput {
  title: string;
  filename: string;
  mime: string | null;
  /** tamaño del archivo, en bytes */
  bytes: number;
  locationId?: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function mapSource(r: any): KnowledgeSource {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    locationId: r.location_id,
    status: r.status,
    error: r.error,
    url: r.url,
    filename: r.filename,
    mime: r.mime,
    sourceBytes: r.source_bytes,
    charCount: r.char_count,
    chunkCount: r.chunk_count,
    autoSync: r.auto_sync,
    lastSyncedAt: iso(r.last_synced_at),
    nextSyncAt: iso(r.next_sync_at),
    syncFailures: r.sync_failures,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

const notFound = () => new MerchantError("not_found", "Fuente no encontrada", "knowledge_not_found");
const notEditable = () => new MerchantError("unprocessable", "Solo las notas se pueden editar", "knowledge_not_editable");
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Título por defecto de un enlace: su dirección sin esquema. */
function defaultLinkTitle(url: string): string {
  const u = new URL(url);
  return clip(`${u.hostname}${u.pathname === "/" ? "" : u.pathname}`, MAX_KNOWLEDGE_TITLE_LENGTH);
}

export class KnowledgeService {
  private db: Db;
  private fetcher: Fetcher;
  private clock: () => Date;
  private allowPrivate: boolean;
  private logger: KnowledgeLogger;
  private parse: ExtractOptions;

  constructor(opts: KnowledgeServiceOptions) {
    this.db = opts.db;
    this.allowPrivate = opts.allowPrivateUrls ?? false;
    this.fetcher = opts.fetcher ?? ((url) => fetchPublicUrl(url, { allowPrivate: this.allowPrivate }));
    this.clock = opts.clock ?? (() => new Date());
    this.logger = opts.logger ?? { error: (m, d) => console.error(m, d) };
    this.parse = opts.parse ?? {};
  }

  // ---------- Altas ----------

  /** Texto pegado: se indexa en el momento y queda listo. */
  async createNote(tenantId: string, input: KnowledgeNoteCreate): Promise<KnowledgeSource> {
    const text = cleanText(input.text);
    if (!text) throw new KnowledgeError("knowledge_empty", "el texto está vacío");
    if (text.length > MAX_KNOWLEDGE_CHARS) throw new KnowledgeError("knowledge_too_large", "el texto es demasiado largo (máximo 400.000 caracteres)");
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      await this.assertCanAdd(tx, tenantId, input.locationId);
      const { rows } = await tx.query(
        `INSERT INTO knowledge_sources (tenant_id, location_id, kind, title, status, created_at, updated_at)
         VALUES ($1, $2, 'note', $3, 'processing', $4, $4) RETURNING id`,
        [tenantId, input.locationId ?? null, input.title.trim(), now],
      );
      const id = rows[0].id as string;
      await this.writeContent(tx, tenantId, id, input.locationId ?? null, text, now, { autoSync: false });
      return this.getIn(tx, id);
    });
  }

  /** Crea la fuente de un archivo en `processing` (la API responde 202); el contenido llega a `processFile`. */
  async registerFile(tenantId: string, input: RegisterFileInput): Promise<KnowledgeSource> {
    if (!Number.isInteger(input.bytes) || input.bytes <= 0) throw new KnowledgeError("knowledge_empty", "el archivo está vacío");
    if (input.bytes > MAX_KNOWLEDGE_FILE_BYTES) throw new KnowledgeError("knowledge_too_large", "el archivo es demasiado grande (máximo 10 MB)");
    if (!isSupportedUpload(input.filename, input.mime)) {
      throw new KnowledgeError("knowledge_unsupported_type", "formato no soportado (PDF, Word, TXT, Markdown o HTML)");
    }
    const title = clip((input.title.trim() || input.filename).trim(), MAX_KNOWLEDGE_TITLE_LENGTH);
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      await this.assertCanAdd(tx, tenantId, input.locationId);
      const { rows } = await tx.query(
        `INSERT INTO knowledge_sources (tenant_id, location_id, kind, title, status, filename, mime, source_bytes, created_at, updated_at)
         VALUES ($1, $2, 'file', $3, 'processing', $4, $5, $6, $7, $7) RETURNING *`,
        [tenantId, input.locationId ?? null, title, clip(input.filename, 255), input.mime ? clip(input.mime, 120) : null, input.bytes, now],
      );
      return mapSource(rows[0]);
    });
  }

  /** Crea la fuente de un enlace en `processing`; la dirección se valida aquí (esquema, usuario, puerto, IP escrita). */
  async registerLink(tenantId: string, input: KnowledgeLinkCreate): Promise<KnowledgeSource> {
    let url: URL;
    try {
      url = new URL(input.url.trim());
    } catch {
      throw new KnowledgeError("knowledge_url_blocked", "la dirección no es válida");
    }
    assertFetchableUrl(url, this.allowPrivate);
    url.hash = "";
    const href = url.href;
    const title = clip((input.title?.trim() || defaultLinkTitle(href)).trim(), MAX_KNOWLEDGE_TITLE_LENGTH);
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      await this.assertCanAdd(tx, tenantId, input.locationId);
      const { rows } = await tx.query(
        `INSERT INTO knowledge_sources (tenant_id, location_id, kind, title, status, url, auto_sync, created_at, updated_at)
         VALUES ($1, $2, 'link', $3, 'processing', $4, $5, $6, $6) RETURNING *`,
        [tenantId, input.locationId ?? null, title, href, input.autoSync ?? true, now],
      );
      return mapSource(rows[0]);
    });
  }

  /** Límite del plan (se aplica en el motor, con un candado por negocio para que dos altas a la vez no lo pasen) y sitio válido. */
  private async assertCanAdd(tx: Tx, tenantId: string, locationId: string | null | undefined): Promise<void> {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 19))", [tenantId]);
    const gate = await tenantGate(tx, tenantId);
    if (!gate) throw notFound();
    if (gate.maxKnowledgeSources != null) {
      const { rows } = await tx.query("SELECT count(*)::int AS n FROM knowledge_sources");
      if (rows[0].n >= gate.maxKnowledgeSources) {
        throw new MerchantError(
          "conflict",
          `El plan ${gate.planName} permite ${gate.maxKnowledgeSources} fuentes de conocimiento`,
          "plan_limit_knowledge",
          { plan: gate.planName, max: gate.maxKnowledgeSources },
        );
      }
    }
    if (locationId) await this.assertLocation(tx, locationId);
  }

  /** El sitio tiene que ser del negocio (la consulta pasa por RLS). */
  private async assertLocation(tx: Tx, locationId: string): Promise<void> {
    const { rows } = await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId]);
    if (!rows[0]) throw new MerchantError("not_found", "Sitio no encontrado", "location_not_found");
  }

  // ---------- Procesamiento ----------

  /** Extrae, fragmenta e indexa un archivo ya registrado. No lanza por errores del archivo: la fuente queda `failed` con su motivo. */
  async processFile(tenantId: string, sourceId: string, bytes: Uint8Array): Promise<KnowledgeSource | null> {
    const src = await this.load(tenantId, sourceId);
    if (src.kind !== "file") throw new MerchantError("unprocessable", "La fuente no es un archivo", "knowledge_unsupported_type");
    try {
      const kind = detectKnowledgeFormat({ filename: src.filename, mime: src.mime, bytes });
      const doc = await extractDocument(kind, bytes, src.mime, this.parse);
      return await this.store(tenantId, src, doc.text);
    } catch (err) {
      return this.fail(tenantId, src, err);
    }
  }

  /** Descarga, extrae e indexa un enlace (la primera vez, al volver a leerlo o desde la tarea diaria). */
  async processLink(tenantId: string, sourceId: string): Promise<KnowledgeSource | null> {
    const src = await this.load(tenantId, sourceId);
    if (src.kind !== "link" || !src.url) throw new MerchantError("unprocessable", "La fuente no es un enlace", "knowledge_unsupported_type");
    try {
      const page = await this.fetcher(src.url);
      const kind = detectKnowledgeFormat({ filename: null, mime: page.mime, bytes: page.bytes });
      const doc = await extractDocument(kind, page.bytes, page.mime, this.parse);
      // el título que puso el sistema se reemplaza por el de la página; uno escrito por el negocio no se toca
      const title = !src.lastSyncedAt && doc.title && src.title === defaultLinkTitle(src.url) ? clip(doc.title, MAX_KNOWLEDGE_TITLE_LENGTH) : undefined;
      return await this.store(tenantId, src, doc.text, title);
    } catch (err) {
      return this.fail(tenantId, src, err);
    }
  }

  /** Marca un enlace para volver a leerlo (responder 202). Una fuente lista sigue buscable mientras tanto. */
  async beginResync(tenantId: string, id: string): Promise<KnowledgeSource> {
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT * FROM knowledge_sources WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) throw notFound();
      if (rows[0].kind !== "link") throw new MerchantError("unprocessable", "Solo los enlaces se pueden volver a leer", "knowledge_unsupported_type");
      if (rows[0].status === "ready") return mapSource(rows[0]);
      if (rows[0].status === "processing") {
        throw new MerchantError("conflict", "La fuente ya se está leyendo", "knowledge_processing");
      }
      const upd = await tx.query(
        "UPDATE knowledge_sources SET status = 'processing', error = NULL, updated_at = $2 WHERE id = $1 RETURNING *",
        [id, now],
      );
      return mapSource(upd.rows[0]);
    });
  }

  /** Vuelve a leer un enlace ahora. Si el contenido no cambió (content_hash), no se reindexa. */
  async resync(tenantId: string, id: string): Promise<KnowledgeSource | null> {
    await this.beginResync(tenantId, id);
    return this.processLink(tenantId, id);
  }

  private async load(tenantId: string, id: string): Promise<KnowledgeSource> {
    return withTenant(this.db, tenantId, (tx) => this.getIn(tx, id));
  }

  /** Guarda el texto extraído y deja la fuente `ready`. null si la borraron mientras se procesaba. */
  private async store(tenantId: string, src: KnowledgeSource, rawText: string, newTitle?: string): Promise<KnowledgeSource | null> {
    const text = cleanText(rawText);
    if (!text) throw new KnowledgeError("knowledge_empty", "no tiene texto que se pueda leer");
    if (text.length > MAX_KNOWLEDGE_CHARS) throw new KnowledgeError("knowledge_too_large", "el texto es demasiado largo (máximo 400.000 caracteres)");
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT * FROM knowledge_sources WHERE id = $1 FOR UPDATE", [src.id]);
      const cur = rows[0];
      if (!cur) return null;
      const hash = createHash("sha256").update(text).digest("hex");
      const sync = { autoSync: cur.auto_sync || cur.sync_failures >= MAX_SYNC_FAILURES, title: newTitle };
      if (cur.kind === "link" && cur.content_hash === hash && cur.chunk_count > 0) {
        // mismo contenido: no se reindexa, solo se anota que se leyó
        await this.finish(tx, src.id, cur.char_count, cur.chunk_count, hash, now, sync);
      } else {
        await this.writeContent(tx, tenantId, src.id, cur.location_id, text, now, sync);
      }
      return this.getIn(tx, src.id);
    });
  }

  /** Reemplaza los fragmentos de una fuente (en la transacción de quien llama) y la deja `ready`. */
  private async writeContent(
    tx: Tx,
    tenantId: string,
    sourceId: string,
    locationId: string | null,
    text: string,
    now: Date,
    sync: { autoSync: boolean; title?: string },
  ): Promise<void> {
    const chunks = chunkText(text);
    await tx.query("DELETE FROM knowledge_chunks WHERE source_id = $1", [sourceId]);
    if (chunks.length) {
      await tx.query(
        `INSERT INTO knowledge_chunks (tenant_id, source_id, location_id, position, char_start, text, norm)
         SELECT $1, $2, $3, u.p, u.s, u.t, u.n
           FROM unnest($4::int[], $5::int[], $6::text[], $7::text[]) AS u(p, s, t, n)`,
        [
          tenantId,
          sourceId,
          locationId,
          chunks.map((c) => c.position),
          chunks.map((c) => c.start),
          chunks.map((c) => c.text),
          chunks.map((c) => normalizeForIndex(c.text)),
        ],
      );
    }
    const hash = createHash("sha256").update(text).digest("hex");
    await this.finish(tx, sourceId, text.length, chunks.length, hash, now, sync);
  }

  private async finish(
    tx: Tx,
    sourceId: string,
    chars: number,
    chunks: number,
    hash: string,
    now: Date,
    sync: { autoSync: boolean; title?: string },
  ): Promise<void> {
    await tx.query(
      `UPDATE knowledge_sources
          SET status = 'ready', error = NULL, char_count = $2, chunk_count = $3, content_hash = $4,
              auto_sync = CASE WHEN kind = 'link' THEN $5 ELSE false END, sync_failures = 0,
              last_synced_at = $6,
              next_sync_at = CASE WHEN kind = 'link' AND $5 THEN $7::timestamptz END,
              title = COALESCE($8, title), updated_at = $6
        WHERE id = $1`,
      [sourceId, chars, chunks, hash, sync.autoSync, now, new Date(now.getTime() + DAY_MS), sync.title ?? null],
    );
  }

  /** La fuente queda `failed` con un motivo para el negocio. Un enlace con sincronización automática se pausa a los 3 fallos. */
  private async fail(tenantId: string, src: KnowledgeSource, err: unknown): Promise<KnowledgeSource | null> {
    let message: string;
    if (err instanceof KnowledgeError) {
      message = err.message;
    } else {
      message = GENERIC_ERROR;
      this.logger.error("knowledge: error inesperado al procesar una fuente", { sourceId: src.id, kind: src.kind, err });
    }
    const now = this.clock();
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query(
        `UPDATE knowledge_sources
            SET status = 'failed', error = $2, updated_at = $3,
                sync_failures = CASE WHEN kind = 'link' AND auto_sync THEN sync_failures + 1 ELSE sync_failures END,
                auto_sync = CASE WHEN kind = 'link' AND auto_sync AND sync_failures + 1 >= $4 THEN false ELSE auto_sync END,
                next_sync_at = CASE WHEN kind = 'link' AND auto_sync AND sync_failures + 1 < $4 THEN $5::timestamptz END
          WHERE id = $1 RETURNING *`,
        [src.id, clip(message, 500), now, MAX_SYNC_FAILURES, new Date(now.getTime() + DAY_MS)],
      );
      return rows[0] ? mapSource(rows[0]) : null;
    });
  }

  // ---------- Tareas periódicas (sin tenant: solo ids y un conteo) ----------

  /** Enlaces que ya toca volver a leer (función SECURITY DEFINER: no deja pasar nada más que (tenant, id)). */
  async dueSources(limit = 20): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.query("SELECT tenant_id, id FROM knowledge_sources_due($1, $2)", [this.clock(), limit]);
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }

  /** Fuentes atascadas en `processing` por más de `minutes` pasan a `failed`. Devuelve cuántas. */
  async expireStuck(minutes = 10): Promise<number> {
    const { rows } = await this.db.query("SELECT knowledge_expire_stuck($1, $2) AS n", [this.clock(), minutes]);
    return rows[0].n;
  }

  /** Vuelve a leer, de a una, los enlaces que ya tocan. Un fallo de uno no frena a los demás. */
  async syncDue(limit = 20): Promise<number> {
    const due = await this.dueSources(limit);
    for (const d of due) {
      try {
        await this.processLink(d.tenantId, d.id);
      } catch (err) {
        this.logger.error("knowledge: no se pudo volver a leer un enlace", { sourceId: d.id, err });
      }
    }
    return due.length;
  }

  // ---------- Consulta y edición ----------

  /** Fuentes del negocio, las más nuevas primero. Con `locationId`: las que valen para ese sitio (las suyas y las de toda la empresa). */
  async list(tenantId: string, opts: { locationId?: string | null } = {}): Promise<KnowledgeSource[]> {
    return withTenant(this.db, tenantId, async (tx) => {
      if (opts.locationId) await this.assertLocation(tx, opts.locationId);
      const { rows } = opts.locationId
        ? await tx.query("SELECT * FROM knowledge_sources WHERE location_id IS NULL OR location_id = $1 ORDER BY created_at DESC, id", [opts.locationId])
        : await tx.query("SELECT * FROM knowledge_sources ORDER BY created_at DESC, id");
      return rows.map(mapSource);
    });
  }

  /** Fuentes que permite el plan (null = sin límite). */
  async maxSources(tenantId: string): Promise<number | null> {
    return withTenant(this.db, tenantId, async (tx) => (await tenantGate(tx, tenantId))?.maxKnowledgeSources ?? null);
  }

  async get(tenantId: string, id: string): Promise<KnowledgeSource> {
    return this.load(tenantId, id);
  }

  private async getIn(tx: Tx, id: string): Promise<KnowledgeSource> {
    const { rows } = await tx.query("SELECT * FROM knowledge_sources WHERE id = $1", [id]);
    if (!rows[0]) throw notFound();
    return mapSource(rows[0]);
  }

  /** Una página del texto extraído, rearmado desde los fragmentos sin el solape. `offset` y `limit` son caracteres. */
  async getText(tenantId: string, id: string, opts: { offset?: number; limit?: number } = {}): Promise<KnowledgeText> {
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const limit = Math.min(100_000, Math.max(1, Math.floor(opts.limit ?? 20_000)));
    return withTenant(this.db, tenantId, async (tx) => {
      const src = await this.getIn(tx, id);
      const total = src.charCount;
      if (offset >= total) return { text: "", offset, total };
      const { rows } = await tx.query(
        `SELECT char_start, text FROM knowledge_chunks
          WHERE source_id = $1 AND char_start < $3
            AND position >= COALESCE((SELECT max(position) FROM knowledge_chunks WHERE source_id = $1 AND char_start <= $2), 0)
          ORDER BY position`,
        [id, offset, offset + limit],
      );
      if (!rows.length) return { text: "", offset, total };
      const first = rows[0].char_start as number;
      let cursor = first;
      let out = "";
      for (const r of rows) {
        const start = r.char_start as number;
        const t = r.text as string;
        if (start > cursor || start + t.length <= cursor) continue; // (no ocurre: los fragmentos cubren todo el texto)
        out += t.slice(cursor - start);
        cursor = start + t.length;
      }
      return { text: out.slice(offset - first, offset - first + limit), offset, total };
    });
  }

  /**
   * Texto completo de una nota, rearmado desde sus fragmentos sin el solape (para editarla). Solo las notas: un
   * archivo o un enlace se revisa con `getText`, pero no se edita.
   */
  async getNoteText(tenantId: string, id: string): Promise<string> {
    return withTenant(this.db, tenantId, async (tx) => {
      const src = await this.getIn(tx, id);
      if (src.kind !== "note") throw notEditable();
      const { rows } = await tx.query("SELECT char_start, text FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [id]);
      let cursor = 0;
      let out = "";
      for (const r of rows) {
        const start = r.char_start as number;
        const t = r.text as string;
        if (start > cursor || start + t.length <= cursor) continue; // (no ocurre: los fragmentos cubren todo el texto)
        out += t.slice(cursor - start);
        cursor = start + t.length;
      }
      return out;
    });
  }

  /**
   * Título, alcance y, solo en una nota, su texto. Cambiar el alcance mueve también los fragmentos; cambiar el texto
   * los reemplaza (DELETE + INSERT en la misma transacción: quien busca ve el texto viejo o el nuevo, nunca una fuente
   * vacía). La fila de la fuente se bloquea (`FOR UPDATE`), así que dos ediciones de la misma fuente se serializan.
   * Un texto igual al guardado (mismo hash) no toca nada.
   */
  async update(tenantId: string, id: string, patch: KnowledgeUpdate): Promise<KnowledgeSource> {
    let text: string | undefined;
    if (patch.text !== undefined) {
      text = cleanText(patch.text);
      if (!text) throw new KnowledgeError("knowledge_empty", "el texto está vacío");
      if (text.length > MAX_KNOWLEDGE_CHARS) throw new KnowledgeError("knowledge_too_large", "el texto es demasiado largo (máximo 400.000 caracteres)");
    }
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query("SELECT kind, location_id, content_hash FROM knowledge_sources WHERE id = $1 FOR UPDATE", [id]);
      const cur = rows[0];
      if (!cur) throw notFound();
      if (text !== undefined && cur.kind !== "note") throw notEditable();
      let locationId = cur.location_id as string | null;
      if (patch.locationId !== undefined) {
        if (patch.locationId) await this.assertLocation(tx, patch.locationId);
        locationId = patch.locationId;
        await tx.query("UPDATE knowledge_sources SET location_id = $2, updated_at = $3 WHERE id = $1", [id, patch.locationId, this.clock()]);
        await tx.query("UPDATE knowledge_chunks SET location_id = $2 WHERE source_id = $1", [id, patch.locationId]);
      }
      if (patch.title !== undefined) {
        await tx.query("UPDATE knowledge_sources SET title = $2, updated_at = $3 WHERE id = $1", [id, patch.title.trim(), this.clock()]);
      }
      if (text !== undefined && createHash("sha256").update(text).digest("hex") !== cur.content_hash) {
        await this.writeContent(tx, tenantId, id, locationId, text, this.clock(), { autoSync: false });
      }
      return this.getIn(tx, id);
    });
  }

  /** Borra la fuente y, en cascada, sus fragmentos. */
  async remove(tenantId: string, id: string): Promise<void> {
    await withTenant(this.db, tenantId, async (tx) => {
      const { rowCount } = await tx.query("DELETE FROM knowledge_sources WHERE id = $1", [id]);
      if (!rowCount) throw notFound();
    });
  }

  // ---------- Búsqueda ----------

  /**
   * ¿Hay algo que buscar para este sitio? (alguna fuente utilizable del sitio o de toda la empresa: lista, o un enlace
   * que ya se había leído y cuya relectura falló; ver usable.ts)
   */
  async hasReadySources(tenantId: string, locationId: string): Promise<boolean> {
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT EXISTS (SELECT 1 FROM knowledge_sources WHERE ${usableSourceSql("knowledge_sources")} AND (location_id IS NULL OR location_id = $1)) AS ok`,
        [locationId],
      );
      return rows[0].ok as boolean;
    });
  }

  /**
   * Busca en las fuentes utilizables (ver usable.ts) del sitio y de la empresa. Los términos (solo letras y dígitos) se combinan
   * con OR y prefijo, en español e inglés, y se ordenan por ts_rank_cd. Busca por palabras con sus raíces,
   * no por sentido. La consulta solo lleva los términos saneados, siempre como parámetro.
   */
  async search(tenantId: string, locationId: string, query: string, opts: { limit?: number } = {}): Promise<KnowledgePassage[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    // `tok:*` (prefijo) desde 3 letras; las de 2 van exactas para no abarcar media lengua
    const tsquery = terms.map((t) => (t.length >= 3 ? `${t}:*` : t)).join(" | ");
    const limit = Math.min(KNOWLEDGE_MAX_PASSAGES, Math.max(1, Math.floor(opts.limit ?? KNOWLEDGE_MAX_PASSAGES)));
    return withTenant(this.db, tenantId, async (tx) => {
      const { rows } = await tx.query(
        `WITH q AS (SELECT to_tsquery('spanish'::regconfig, $2) AS es, to_tsquery('english'::regconfig, $2) AS en)
         SELECT c.source_id, s.title, c.text,
                ts_rank_cd(c.tsv_es, q.es) + ts_rank_cd(c.tsv_en, q.en) AS rank
           FROM knowledge_chunks c
           JOIN knowledge_sources s ON s.id = c.source_id AND ${usableSourceSql("s")}
           CROSS JOIN q
          WHERE c.tenant_id = $1
            AND (c.location_id IS NULL OR c.location_id = $3)
            AND (c.tsv_es @@ q.es OR c.tsv_en @@ q.en)
          ORDER BY rank DESC, c.position, c.id
          LIMIT $4`,
        [tenantId, tsquery, locationId, limit],
      );
      return rows.map((r) => ({
        source: r.title as string,
        sourceId: r.source_id as string,
        text: clip(r.text as string, KNOWLEDGE_MAX_PASSAGE_CHARS),
      }));
    });
  }
}
