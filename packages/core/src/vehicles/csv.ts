import {
  MAX_CSV_BYTES,
  MAX_CSV_CELL,
  MAX_CSV_ROWS,
  VEHICLE_BODY_TYPES,
  VEHICLE_CONDITIONS,
  VEHICLE_FUELS,
  VEHICLE_LABELS,
  VEHICLE_TRANSMISSIONS,
  type CurrencyCode,
  type ErrorReason,
} from "@hablahora/contracts";
import { MerchantError } from "../merchant/common.js";
import { normalizeForIndex } from "../knowledge/normalize.js";

// Lector y escritor de CSV para el inventario. Todo es dato: el texto nunca se evalúa ni se guarda como archivo.
// Acotado en bytes, filas, columnas y largo de cada celda. Sin librerías.

export type CsvFailureReason = Extract<ErrorReason, "csv_too_large" | "csv_too_many_rows" | "csv_invalid">;

/** El archivo entero es inutilizable (demasiado grande, binario, mal cerrado…). Los errores de una fila no lo son. */
export class CsvError extends MerchantError {
  constructor(reason: CsvFailureReason, message: string) {
    super("unprocessable", message, reason);
  }
}

export const MAX_CSV_COLUMNS = 60;

export interface ParsedCsv {
  delimiter: "," | ";";
  /** la primera es la fila de títulos */
  rows: string[][];
  /** número de fila de cada una como la ve una planilla (la de títulos es la 1; las líneas en blanco cuentan) */
  rowNumbers: number[];
}

// caracteres de control que no son tabulación ni salto de línea: señal de un archivo binario
const BINARY = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** Lee un CSV (RFC 4180 con tolerancia): `,` o `;`, BOM, comillas con `""` y saltos de línea dentro de comillas. */
export function parseCsv(input: string): ParsedCsv {
  if (Buffer.byteLength(input, "utf8") > MAX_CSV_BYTES) {
    throw new CsvError("csv_too_large", `El archivo pasa de ${MAX_CSV_BYTES / (1024 * 1024)} MB`);
  }
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  if (BINARY.test(text) || (text.match(/�/g)?.length ?? 0) > 10) {
    throw new CsvError("csv_invalid", "El archivo no parece un CSV de texto (guárdalo como CSV UTF-8)");
  }

  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterQuote = false;
  let hadQuote = false;
  let record = 1;

  const endField = () => {
    row.push(field);
    field = "";
    afterQuote = false;
  };
  const endRow = () => {
    endField();
    const blank = row.length === 1 && row[0].trim() === "" && !hadQuote;
    if (!blank) {
      if (row.length > MAX_CSV_COLUMNS) throw new CsvError("csv_invalid", `La fila ${record} tiene más de ${MAX_CSV_COLUMNS} columnas`);
      if (rows.length > MAX_CSV_ROWS) throw new CsvError("csv_too_many_rows", `El archivo pasa de ${MAX_CSV_ROWS} filas`);
      rows.push(row);
      rowNumbers.push(record);
    }
    row = [];
    hadQuote = false;
    record++;
  };
  const tooLong = () => new CsvError("csv_invalid", `Una celda de la fila ${record} pasa de ${MAX_CSV_CELL} caracteres`);

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        field += c;
      }
      if (field.length > MAX_CSV_CELL) throw tooLong();
      continue;
    }
    if (c === '"' && field === "" && !afterQuote) {
      inQuotes = true;
      hadQuote = true;
    } else if (c === delimiter) {
      endField();
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
      if (field.length > MAX_CSV_CELL) throw tooLong();
    }
  }
  if (inQuotes) throw new CsvError("csv_invalid", "Hay unas comillas sin cerrar");
  if (field !== "" || row.length > 0) endRow();
  if (!rows.length) throw new CsvError("csv_invalid", "El archivo está vacío");
  // filas de datos (sin la de títulos)
  if (rows.length - 1 > MAX_CSV_ROWS) throw new CsvError("csv_too_many_rows", `El archivo pasa de ${MAX_CSV_ROWS} filas`);
  return { delimiter, rows, rowNumbers };
}

/** `;` si hay más `;` que `,` en la primera fila (fuera de comillas); si no, `,`. */
function detectDelimiter(text: string): "," | ";" {
  let commas = 0;
  let semis = 0;
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === "\n" || c === "\r") break;
      if (c === ",") commas++;
      else if (c === ";") semis++;
    }
  }
  return semis > commas ? ";" : ",";
}

// ---------- Columnas ----------

export const CSV_FIELDS = [
  "stockCode",
  "brand",
  "model",
  "version",
  "year",
  "condition",
  "bodyType",
  "fuel",
  "transmission",
  "mileageKm",
  "color",
  "price",
  "priceNote",
  "site",
  "photos",
  "description",
  "descriptionEn",
] as const;
export type CsvField = (typeof CSV_FIELDS)[number];

/** Nombres aceptados por columna, ya normalizados (minúsculas, sin acentos, espacios y guiones como `_`). La primera es la que se exporta. */
export const CSV_ALIASES: Record<CsvField, string[]> = {
  stockCode: ["codigo", "stock", "stock_code", "codigo_stock", "codigo_interno", "sku"],
  brand: ["marca", "brand", "make"],
  model: ["modelo", "model"],
  version: ["version", "trim"],
  year: ["ano", "anio", "year", "ano_modelo"],
  condition: ["condicion", "estado", "condition"],
  bodyType: ["carroceria", "tipo", "body_type", "tipo_carroceria", "body", "segmento"],
  fuel: ["combustible", "fuel"],
  transmission: ["transmision", "transmission"],
  mileageKm: ["kilometraje", "km", "mileage", "mileage_km", "kilometros"],
  color: ["color", "colour"],
  price: ["precio", "price"],
  priceNote: ["nota_precio", "nota_de_precio", "price_note"],
  site: ["sucursal", "site", "location", "sede", "ubicacion"],
  photos: ["fotos", "photos", "imagenes", "fotos_urls"],
  description: ["descripcion", "description"],
  descriptionEn: ["descripcion_en", "description_en"],
};

const headerKey = (h: string) => normalizeForIndex(h).replace(/ /g, "_");

const ALIAS_TO_FIELD = new Map<string, CsvField>();
for (const f of CSV_FIELDS) for (const a of CSV_ALIASES[f]) ALIAS_TO_FIELD.set(a, f);

export interface HeaderMap {
  /** campo de cada columna (null = no reconocida) */
  columns: (CsvField | null)[];
  ignored: string[];
}

/** Reconoce los títulos. Una columna repetida (o dos con el mismo significado) es un error del archivo. */
export function mapHeader(header: string[]): HeaderMap {
  const seen = new Map<CsvField, string>();
  const columns: (CsvField | null)[] = [];
  const ignored: string[] = [];
  for (const raw of header) {
    const name = raw.trim();
    const field = ALIAS_TO_FIELD.get(headerKey(name)) ?? null;
    if (!field) {
      if (name) ignored.push(name.slice(0, 60));
      columns.push(null);
      continue;
    }
    if (seen.has(field)) throw new CsvError("csv_invalid", `Hay dos columnas para lo mismo: "${seen.get(field)}" y "${name}"`);
    seen.set(field, name);
    columns.push(field);
  }
  if (!seen.has("stockCode")) throw new CsvError("csv_invalid", 'Falta la columna del código de stock ("codigo")');
  return { columns, ignored };
}

// ---------- Valores ----------

/** Una celda que empieza con ' seguido de = + - @ es la que protegió la exportación: se deja como estaba. */
export function cleanCell(raw: string): string {
  const v = raw.trim();
  return /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v;
}

function enumLookup<T extends string>(values: readonly T[], labels: Record<T, { es: string; en: string }>, extra: Record<string, T>) {
  const map = new Map<string, T>();
  for (const v of values) {
    map.set(headerKey(v), v);
    map.set(headerKey(labels[v].es), v);
    map.set(headerKey(labels[v].en), v);
  }
  for (const [k, v] of Object.entries(extra)) map.set(headerKey(k), v);
  return map;
}

const CONDITIONS = enumLookup(VEHICLE_CONDITIONS, VEHICLE_LABELS.condition, {
  nueva: "new",
  "0 km": "new",
  "0km": "new",
  usada: "used",
  seminuevo: "used",
  seminueva: "used",
  "semi nuevo": "used",
});
const BODY_TYPES = enumLookup(VEHICLE_BODY_TYPES, VEHICLE_LABELS.bodyType, {
  sedan: "sedan",
  "pick up": "pickup",
  "pick-up": "pickup",
  hatch: "hatchback",
  "city car": "citycar",
  furgon: "van",
  minivan: "van",
  cabrio: "convertible",
  descapotable: "convertible",
  "station wagon": "wagon",
  familiar: "wagon",
  otra: "other",
});
const FUELS = enumLookup(VEHICLE_FUELS, VEHICLE_LABELS.fuel, {
  bencina: "gasoline",
  gasolina: "gasoline",
  petrol: "gasoline",
  petroleo: "diesel",
  hibrida: "hybrid",
  electrica: "electric",
  gas: "lpg",
  glp: "lpg",
  gnc: "lpg",
  otra: "other",
});
const TRANSMISSIONS = enumLookup(VEHICLE_TRANSMISSIONS, VEHICLE_LABELS.transmission, {
  mecanica: "manual",
  automatico: "automatic",
  auto: "automatic",
  at: "automatic",
  cvt: "automatic",
  dct: "automatic",
  otro: "other",
});

export const parseCondition = (v: string) => CONDITIONS.get(headerKey(v));
export const parseBodyType = (v: string) => BODY_TYPES.get(headerKey(v));
export const parseFuel = (v: string) => FUELS.get(headerKey(v));
export const parseTransmission = (v: string) => TRANSMISSIONS.get(headerKey(v));

/** Entero con o sin separador de miles ("45000", "45.000", "45,000", "45 000", "45000 km"). undefined = inválido. */
export function parseCsvInt(raw: string): number | undefined {
  const s = raw.trim().replace(/\s*km$/i, "").trim();
  if (/^\d{1,12}$/.test(s)) return Number(s);
  if (/^\d{1,3}([.,\s]\d{3})+$/.test(s) && s.length <= 20) return Number(s.replace(/[.,\s]/g, ""));
  return undefined;
}

/** Año: solo 4 dígitos, sin separador de miles ("2021"; "2.021" o "2,021" son inválidos). undefined = inválido. */
export function parseCsvYear(raw: string): number | undefined {
  const s = raw.trim();
  return /^\d{4}$/.test(s) ? Number(s) : undefined;
}

/**
 * Dinero → unidad mínima de la moneda. Vacío → null; inválido → undefined.
 * CLP: "12990000", "12.990.000", "12,990,000", "$12.990.000" (y ".00" al final).
 * USD: "18500", "18,500.50", "18.500,50", "18500.5" → centavos.
 */
export function parseCsvMoney(raw: string, currency: CurrencyCode): number | null | undefined {
  let s = raw.trim().replace(/^(us\$|clp|usd|\$)\s*/i, "").replace(/\s+/g, "");
  if (!s) return null;
  if (s.length > 24) return undefined;
  if (currency === "CLP") {
    if (/^\d+$/.test(s)) return safe(Number(s));
    if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return safe(Number(s.replace(/[.,]/g, "")));
    const m = /^(\d+)[.,]0{1,2}$/.exec(s) ?? /^(\d{1,3}(?:\.\d{3})+),0{1,2}$/.exec(s) ?? /^(\d{1,3}(?:,\d{3})+)\.0{1,2}$/.exec(s);
    return m ? safe(Number(m[1].replace(/[.,]/g, ""))) : undefined;
  }
  // USD: el último separador seguido de 1 o 2 dígitos es el decimal; lo demás son miles
  let decimals = "";
  const d = /^(.*\d)[.,](\d{1,2})$/.exec(s);
  if (d && !/^\d{1,3}([.,]\d{3})+$/.test(s)) {
    s = d[1];
    decimals = d[2];
  }
  if (!(/^\d+$/.test(s) || /^\d{1,3}([.,]\d{3})+$/.test(s))) return undefined;
  const whole = Number(s.replace(/[.,]/g, ""));
  return safe(whole * 100 + Number(decimals.padEnd(2, "0") || 0));
}

const safe = (n: number) => (Number.isSafeInteger(n) ? n : undefined);

/** Fotos separadas por | o espacios (la coma y el punto y coma ya son separadores del archivo). */
export function parsePhotos(raw: string): string[] {
  return raw.split(/[|\s]+/).filter(Boolean);
}

// ---------- Escritura ----------

/** Una celda que una planilla interpretaría como fórmula se antepone con ' (la lectura lo deshace). */
export function protectCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function quoteCell(value: string): string {
  const v = protectCell(value);
  return /[;,"\r\n]/.test(v) || v !== v.trim() ? `"${v.replace(/"/g, '""')}"` : v;
}

/** CSV para planilla en español: UTF-8 con BOM, `;` como separador y `\r\n`. */
export function buildCsv(header: string[], rows: string[][]): string {
  return "﻿" + [header, ...rows].map((r) => r.map(quoteCell).join(";")).join("\r\n") + "\r\n";
}

/** Palabras vacías que no sirven para buscar (se descartan del texto libre). */
const STOPWORDS = new Set([
  "de", "del", "la", "el", "los", "las", "un", "una", "unos", "unas", "con", "sin", "para", "por", "en", "al", "lo",
  "the", "an", "of", "with", "for", "and", "or", "in", "to", "is", "it",
]);

/**
 * Raíz laxa de un término para buscar por prefijo: "usada" encuentra "usado" y "camionetas" a "camioneta".
 * Solo en palabras largas, para no acortar marcas ni modelos cortos.
 */
export function stemTerm(term: string): string {
  let t = term;
  if (t.length >= 5 && t.endsWith("s")) t = t.slice(0, -1);
  if (t.length >= 5 && /[aeo]$/.test(t)) t = t.slice(0, -1);
  return t;
}

export function textSearchTerms(terms: string[]): string[] {
  const out: string[] = [];
  for (const t of terms) {
    if (STOPWORDS.has(t)) continue;
    const s = stemTerm(t);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}
