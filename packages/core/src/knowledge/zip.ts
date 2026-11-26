import { KnowledgeError } from "./errors.js";

// Lector mínimo del directorio central de un ZIP (un .docx es un ZIP). No descomprime nada: solo
// lee lo que el archivo DECLARA y rechaza lo sospechoso antes de entregárselo a mammoth. Los tamaños
// declarados se vuelven a comprobar contra los reales dentro del worker (ver extract.ts).

export const ZIP_LIMITS = {
  maxEntries: 1000,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  /** relación máxima descomprimido/comprimido de una entrada (el XML repetitivo llega a cientos) */
  maxRatio: 1500,
} as const;

export interface ZipEntry {
  name: string;
  method: 0 | 8;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const bad = (msg = "el archivo no se pudo leer") => new KnowledgeError("knowledge_unsupported_type", msg);

/** ¿Empieza como un ZIP? (`PK\x03\x04`) */
export const looksLikeZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** Lee y valida el directorio central. Lanza KnowledgeError si algo no cuadra. */
export function readZipEntries(buf: Uint8Array): ZipEntry[] {
  if (!looksLikeZip(buf)) throw bad("formato no soportado");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // fin del directorio central: firma 0x06054b50 en los últimos 22 + 65535 bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad("el archivo está incompleto o dañado");

  const disk = dv.getUint16(eocd + 4, true);
  const cdDisk = dv.getUint16(eocd + 6, true);
  const entriesOnDisk = dv.getUint16(eocd + 8, true);
  const total = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  // ZIP64 (valores centinela) y archivos en varios discos: un documento de Word normal no los usa
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || disk !== 0 || cdDisk !== 0 || entriesOnDisk !== total) {
    throw bad("formato no soportado");
  }
  if (total === 0) throw bad("el archivo está vacío");
  if (total > ZIP_LIMITS.maxEntries) throw new KnowledgeError("knowledge_too_large", "el archivo tiene demasiadas partes");
  if (cdOffset + cdSize > eocd) throw bad("el archivo está incompleto o dañado");

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  let totalBytes = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== 0x02014b50) throw bad("el archivo está incompleto o dañado");
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const uncompressedSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cdOffset + cdSize) throw bad("el archivo está incompleto o dañado");

    if (flags & 0x1 || flags & 0x40) throw bad("el archivo está protegido o cifrado");
    if (method !== 0 && method !== 8) throw bad("formato no soportado");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw bad("formato no soportado");
    if (uncompressedSize > ZIP_LIMITS.maxEntryBytes) throw new KnowledgeError("knowledge_too_large", "el archivo es demasiado grande al descomprimirse");
    totalBytes += uncompressedSize;
    if (totalBytes > ZIP_LIMITS.maxTotalBytes) throw new KnowledgeError("knowledge_too_large", "el archivo es demasiado grande al descomprimirse");
    if (uncompressedSize > 0 && (compressedSize === 0 || uncompressedSize / compressedSize > ZIP_LIMITS.maxRatio)) {
      throw bad("el archivo no se pudo leer");
    }
    if (method === 0 && compressedSize !== uncompressedSize) throw bad("el archivo está dañado");
    // los datos de la entrada tienen que caber en el archivo
    if (localOffset + 30 + compressedSize > cdOffset) throw bad("el archivo está incompleto o dañado");

    const name = new TextDecoder("utf-8").decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    p = next;
  }
  return entries;
}

/** Es un .docx si trae `word/document.xml`. */
export function assertDocx(entries: ZipEntry[]): void {
  if (!entries.some((e) => e.name === "word/document.xml")) throw bad("no es un documento de Word (.docx)");
}
