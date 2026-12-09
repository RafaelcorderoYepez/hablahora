import { z } from "zod";
import { Id } from "./common.js";

// ---------- Base de conocimiento ----------
// Fuentes (archivos, enlaces y texto pegado) que el agente busca. Solo se guarda el texto extraído.

/** Topes por fuente (los usa el motor; las consolas los muestran). */
export const MAX_KNOWLEDGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_KNOWLEDGE_HTML_BYTES = 2 * 1024 * 1024;
/** texto extraído, en caracteres */
export const MAX_KNOWLEDGE_CHARS = 400_000;
export const MAX_KNOWLEDGE_URL_LENGTH = 2048;
export const MAX_KNOWLEDGE_TITLE_LENGTH = 160;
/** fragmentos: tamaño objetivo y solape, en caracteres */
export const KNOWLEDGE_CHUNK_SIZE = 800;
export const KNOWLEDGE_CHUNK_OVERLAP = 100;
/** resultados de una búsqueda y largo máximo de cada pasaje */
export const KNOWLEDGE_MAX_PASSAGES = 5;
export const KNOWLEDGE_MAX_PASSAGE_CHARS = 1200;

export const KnowledgeKind = z.enum(["file", "link", "note"]);
export type KnowledgeKind = z.infer<typeof KnowledgeKind>;

export const KnowledgeStatus = z.enum(["processing", "ready", "failed"]);
export type KnowledgeStatus = z.infer<typeof KnowledgeStatus>;

export const KnowledgeSource = z.object({
  id: Id,
  kind: KnowledgeKind,
  title: z.string(),
  /** null = vale para todos los sitios de la empresa */
  locationId: Id.nullable(),
  status: KnowledgeStatus,
  /** motivo comprensible para el negocio cuando falló */
  error: z.string().nullable(),
  url: z.string().nullable(),
  filename: z.string().nullable(),
  mime: z.string().nullable(),
  sourceBytes: z.number().int().nullable(),
  charCount: z.number().int(),
  chunkCount: z.number().int(),
  autoSync: z.boolean(),
  lastSyncedAt: z.iso.datetime().nullable(),
  nextSyncAt: z.iso.datetime().nullable(),
  /** fallos seguidos al volver a leer un enlace (con 3 se pausa) */
  syncFailures: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type KnowledgeSource = z.infer<typeof KnowledgeSource>;

const Title = z.string().trim().min(1, "Escribe el título").max(MAX_KNOWLEDGE_TITLE_LENGTH);

/** http o https, sin usuario ni clave en la dirección (no se guardan credenciales). */
export const KnowledgeUrl = z
  .string()
  .trim()
  .min(1)
  .max(MAX_KNOWLEDGE_URL_LENGTH)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === "https:" || u.protocol === "http:") && u.username === "" && u.password === "" && u.hostname !== "";
    } catch {
      return false;
    }
  }, "Escribe una dirección web válida (http o https, sin usuario ni clave)");

const NoteText = z.string().min(1, "Escribe el texto").max(MAX_KNOWLEDGE_CHARS);

export const KnowledgeNoteCreate = z
  .object({
    title: Title,
    text: NoteText,
    locationId: Id.optional(),
  })
  .strict();
export type KnowledgeNoteCreate = z.infer<typeof KnowledgeNoteCreate>;

export const KnowledgeLinkCreate = z
  .object({
    url: KnowledgeUrl,
    title: Title.optional(),
    locationId: Id.optional(),
    autoSync: z.boolean().default(true),
  })
  .strict();
export type KnowledgeLinkCreate = z.infer<typeof KnowledgeLinkCreate>;

export const KnowledgeUpdate = z
  .object({
    title: Title.optional(),
    /** null = todos los sitios */
    locationId: Id.nullable().optional(),
    /** solo las notas: reemplaza el texto (mismos límites que al crearla) */
    text: NoteText.optional(),
  })
  .strict();
export type KnowledgeUpdate = z.infer<typeof KnowledgeUpdate>;

/** Una página del texto extraído de una fuente (para que el negocio lo revise). */
export const KnowledgeText = z.object({
  text: z.string(),
  offset: z.number().int(),
  total: z.number().int(),
});
export type KnowledgeText = z.infer<typeof KnowledgeText>;

/** GET /knowledge/:id/text: el texto completo de una nota, para editarla. */
export const KnowledgeNoteText = z.object({ text: z.string() });
export type KnowledgeNoteText = z.infer<typeof KnowledgeNoteText>;

/** Lo que la búsqueda le entrega al agente. */
export const KnowledgePassage = z.object({
  /** título de la fuente, para citarla */
  source: z.string(),
  sourceId: Id,
  text: z.string(),
});
export type KnowledgePassage = z.infer<typeof KnowledgePassage>;

// ---------- Consultas de la API ----------

/** GET /knowledge?locationId: solo las fuentes que valen para ese sitio (las suyas y las de toda la empresa). */
export const KnowledgeListQuery = z.object({ locationId: Id.optional() }).strict();
export type KnowledgeListQuery = z.infer<typeof KnowledgeListQuery>;

/** GET /knowledge: las fuentes y cuántas permite el plan (null = sin límite). */
export const KnowledgeList = z.object({
  items: z.array(KnowledgeSource),
  maxSources: z.number().int().nullable(),
});
export type KnowledgeList = z.infer<typeof KnowledgeList>;

/** POST /knowledge/files: el cuerpo es el archivo; el resto va en la consulta. */
export const KnowledgeFileQuery = z
  .object({
    /** nombre del archivo tal como lo tiene el negocio (se le quita cualquier ruta) */
    filename: z.string().trim().min(1, "Falta el nombre del archivo").max(255),
    title: Title.optional(),
    locationId: Id.optional(),
  })
  .strict();
export type KnowledgeFileQuery = z.infer<typeof KnowledgeFileQuery>;

/** GET /knowledge/:id?offset&limit: una página del texto extraído, en caracteres. */
export const KnowledgeTextQuery = z
  .object({
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(100_000).default(20_000),
  })
  .strict();
export type KnowledgeTextQuery = z.infer<typeof KnowledgeTextQuery>;

/** Una fuente con su texto extraído (primera página, o la pedida con offset y limit). */
export const KnowledgeDetail = KnowledgeSource.extend({ text: KnowledgeText });
export type KnowledgeDetail = z.infer<typeof KnowledgeDetail>;
