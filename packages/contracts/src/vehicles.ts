import { z } from "zod";
import { Id } from "./common.js";

// ---------- Inventario de vehículos (automotora) ----------
// Catálogo de unidades por negocio (todas las sucursales), ajustes de precio y carga por CSV. El dinero va en
// enteros, en la unidad mínima de la moneda del negocio (pesos o centavos); nunca lo da ni lo cambia el modelo.
// La migración 0030 repite los valores permitidos en sus CHECK.

// ---------- Límites (una sola vez; los usan el motor y las consolas) ----------

export const MAX_VEHICLES_PER_TENANT = 2000;
export const MAX_VEHICLE_PHOTOS = 10;
export const MAX_PHOTO_URL = 500;
export const MAX_VEHICLE_PRICE = 2_000_000_000;
export const MIN_VEHICLE_YEAR = 1950;
export const MAX_VEHICLE_YEAR = 2100;
export const MAX_VEHICLE_KM = 3_000_000;
export const MAX_STOCK_CODE = 40;
export const MAX_VEHICLE_DESCRIPTION = 1000;
export const MAX_PRICE_DISCLAIMER = 400;
/** resultados que devuelve la búsqueda del agente */
export const MAX_VEHICLE_SEARCH_LIMIT = 8;
export const DEFAULT_VEHICLE_SEARCH_LIMIT = 5;
/** importación CSV */
export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_CSV_ROWS = 2000;
export const MAX_CSV_CELL = 2000;

// ---------- Enumeraciones ----------

export const VEHICLE_CONDITIONS = ["new", "used"] as const;
export const VehicleCondition = z.enum(VEHICLE_CONDITIONS);
export type VehicleCondition = z.infer<typeof VehicleCondition>;

export const VEHICLE_BODY_TYPES = ["sedan", "suv", "pickup", "hatchback", "citycar", "van", "coupe", "convertible", "wagon", "other"] as const;
export const VehicleBodyType = z.enum(VEHICLE_BODY_TYPES);
export type VehicleBodyType = z.infer<typeof VehicleBodyType>;

export const VEHICLE_FUELS = ["gasoline", "diesel", "hybrid", "electric", "lpg", "other"] as const;
export const VehicleFuel = z.enum(VEHICLE_FUELS);
export type VehicleFuel = z.infer<typeof VehicleFuel>;

export const VEHICLE_TRANSMISSIONS = ["manual", "automatic", "other"] as const;
export const VehicleTransmission = z.enum(VEHICLE_TRANSMISSIONS);
export type VehicleTransmission = z.infer<typeof VehicleTransmission>;

export const VEHICLE_STATUSES = ["available", "reserved", "sold", "hidden"] as const;
export const VehicleStatus = z.enum(VEHICLE_STATUSES);
export type VehicleStatus = z.infer<typeof VehicleStatus>;

type Label = { es: string; en: string };

/** Nombres para mostrar (consolas, resultados del agente) y para reconocer lo escrito en un CSV. */
export const VEHICLE_LABELS = {
  condition: {
    new: { es: "Nuevo", en: "New" },
    used: { es: "Usado", en: "Used" },
  },
  bodyType: {
    sedan: { es: "Sedán", en: "Sedan" },
    suv: { es: "SUV", en: "SUV" },
    pickup: { es: "Camioneta", en: "Pickup" },
    hatchback: { es: "Hatchback", en: "Hatchback" },
    citycar: { es: "Citycar", en: "City car" },
    van: { es: "Van", en: "Van" },
    coupe: { es: "Coupé", en: "Coupe" },
    convertible: { es: "Convertible", en: "Convertible" },
    wagon: { es: "Station wagon", en: "Wagon" },
    other: { es: "Otro", en: "Other" },
  },
  fuel: {
    gasoline: { es: "Bencina", en: "Gasoline" },
    diesel: { es: "Diésel", en: "Diesel" },
    hybrid: { es: "Híbrido", en: "Hybrid" },
    electric: { es: "Eléctrico", en: "Electric" },
    lpg: { es: "Gas (GLP)", en: "LPG" },
    other: { es: "Otro", en: "Other" },
  },
  transmission: {
    manual: { es: "Manual", en: "Manual" },
    automatic: { es: "Automática", en: "Automatic" },
    other: { es: "Otra", en: "Other" },
  },
  status: {
    available: { es: "Disponible", en: "Available" },
    reserved: { es: "Apartado", en: "Reserved" },
    sold: { es: "Vendido", en: "Sold" },
    hidden: { es: "Oculto", en: "Hidden" },
  },
} as const satisfies Record<string, Record<string, Label>>;

/**
 * Estados a los que se puede pasar desde cada uno (única fuente: el motor, la API y la consola la usan).
 * Oculto se puede desde cualquiera; vendido solo vuelve a disponible (corrección del administrador).
 */
export const VEHICLE_TRANSITIONS: Record<VehicleStatus, readonly VehicleStatus[]> = {
  available: ["reserved", "sold", "hidden"],
  reserved: ["available", "sold", "hidden"],
  sold: ["available", "hidden"],
  hidden: ["available"],
};

/**
 * Lo que puede hacer el equipo (merchant_staff) con el estado: apartar, liberar y vender. Volver de vendido a disponible,
 * ocultar y reponer lo oculto son del administrador (VEHICLE_TRANSITIONS permite más). Única fuente: la API y la consola.
 */
export const VEHICLE_STAFF_TRANSITIONS: Record<VehicleStatus, readonly VehicleStatus[]> = {
  available: ["reserved", "sold"],
  reserved: ["available", "sold"],
  sold: [],
  hidden: [],
};

// ---------- Fotos: solo enlaces https que el servidor nunca descarga ----------

/**
 * Por qué un enlace de foto no es válido, o null si sirve. Solo https, sin usuario ni clave, con un nombre de
 * dominio (nada de localhost, direcciones IP ni dominios internos) y de hasta MAX_PHOTO_URL caracteres.
 * El servidor no lo descarga: lo abre el navegador de quien mira, pero igual no se acepta lo evidentemente malo.
 */
export function photoUrlProblem(raw: string): string | null {
  if (raw.length > MAX_PHOTO_URL) return `El enlace de la foto pasa de ${MAX_PHOTO_URL} caracteres`;
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return "El enlace de la foto no puede tener espacios";
  if (!/^https:\/\//i.test(raw)) return "El enlace de la foto debe empezar con https://";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "El enlace de la foto no es válido";
  }
  if (url.protocol !== "https:") return "El enlace de la foto debe empezar con https://";
  if (url.username || url.password) return "El enlace de la foto no puede llevar usuario ni clave";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.startsWith("[") || host.includes(":")) return "El enlace de la foto debe usar un dominio público";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "El enlace de la foto debe usar un dominio, no una dirección IP";
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) return "El enlace de la foto debe usar un dominio público";
  return null;
}

const PhotoUrl = z.string().superRefine((v, ctx) => {
  const problem = photoUrlProblem(v);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

// ---------- Campos de una unidad ----------

const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;
const SINGLE_LINE = "No puede tener saltos de línea ni caracteres de control";

const Line = (name: string, max: number) =>
  z.string().trim().min(1, `Escribe ${name}`).max(max, `Máximo ${max} caracteres`).regex(NO_CONTROL, SINGLE_LINE);
/** opcional en una sola línea: vacío = sin valor */
const OptLine = (max: number) =>
  z.string().trim().max(max, `Máximo ${max} caracteres`).regex(NO_CONTROL, SINGLE_LINE).transform((v) => v || null).nullable().optional();
/** opcional en varias líneas (descripción) */
const OptText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Máximo ${max} caracteres`)
    .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/, "Tiene caracteres de control")
    .transform((v) => v.replace(/\r\n?/g, "\n") || null)
    .nullable()
    .optional();

/** Código interno de stock: letras, números y . _ - / # (sin distinguir mayúsculas al comparar). */
export const StockCode = z
  .string()
  .trim()
  .min(1, "Escribe el código de stock")
  .max(MAX_STOCK_CODE, `Máximo ${MAX_STOCK_CODE} caracteres`)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._\-/#]*$/u, "Usa letras, números y . _ - / #");

const Price = z.number().int("El precio es un número entero").min(0).max(MAX_VEHICLE_PRICE);

const vehicleFields = {
  stockCode: StockCode,
  /** sucursal donde está la unidad; sin indicar, la única del negocio */
  locationId: Id.optional(),
  brand: Line("la marca", 60),
  model: Line("el modelo", 60),
  version: OptLine(80),
  year: z.number().int("El año es un número entero").min(MIN_VEHICLE_YEAR).max(MAX_VEHICLE_YEAR),
  condition: VehicleCondition,
  bodyType: VehicleBodyType,
  fuel: VehicleFuel,
  transmission: VehicleTransmission,
  mileageKm: z.number().int("El kilometraje es un número entero").min(0).max(MAX_VEHICLE_KM).nullable().optional(),
  color: OptLine(40),
  /** null = "consultar" */
  price: Price.nullable().optional(),
  priceNote: OptLine(80),
  description: OptText(MAX_VEHICLE_DESCRIPTION),
  descriptionEn: OptText(MAX_VEHICLE_DESCRIPTION),
  photos: z.array(PhotoUrl).max(MAX_VEHICLE_PHOTOS, `Máximo ${MAX_VEHICLE_PHOTOS} fotos`).optional(),
};

const usedNeedsKm = (v: { condition?: string; mileageKm?: number | null }, ctx: z.RefinementCtx) => {
  if (v.condition === "used" && (v.mileageKm === null || v.mileageKm === undefined)) {
    ctx.addIssue({ code: "custom", path: ["mileageKm"], message: "Un vehículo usado lleva kilometraje" });
  }
};

/** Alta de una unidad (nace disponible; el estado se cambia aparte). */
export const VehicleInput = z.object(vehicleFields).strict().superRefine(usedNeedsKm);
export type VehicleInput = z.input<typeof VehicleInput>;
export type VehicleInputParsed = z.output<typeof VehicleInput>;

/** Cambio parcial; el motor valida el resultado completo (p. ej. un usado sigue llevando kilometraje). */
export const VehiclePatch = z.object(vehicleFields).partial().strict();
export type VehiclePatch = z.input<typeof VehiclePatch>;

export const VehicleStatusChange = z.object({ status: VehicleStatus }).strict();
export type VehicleStatusChange = z.infer<typeof VehicleStatusChange>;

// ---------- Salida ----------

export const Vehicle = z.object({
  id: Id,
  stockCode: z.string(),
  brand: z.string(),
  model: z.string(),
  version: z.string().nullable(),
  year: z.number().int(),
  condition: VehicleCondition,
  bodyType: VehicleBodyType,
  fuel: VehicleFuel,
  transmission: VehicleTransmission,
  mileageKm: z.number().int().nullable(),
  color: z.string().nullable(),
  /** unidad mínima de la moneda; null = consultar */
  price: z.number().int().nullable(),
  priceNote: z.string().nullable(),
  status: VehicleStatus,
  soldAt: z.string().nullable(),
  description: z.string().nullable(),
  descriptionEn: z.string().nullable(),
  photos: z.array(z.string()),
  site: z.object({ id: Id, name: z.string() }),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Vehicle = z.infer<typeof Vehicle>;

/** GET /vehicles: filtros de la consola. */
export const VehicleListQuery = z
  .object({
    status: VehicleStatus.optional(),
    query: z.string().trim().max(100).optional(),
    locationId: Id.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export type VehicleListQuery = z.input<typeof VehicleListQuery>;

export const VehicleList = z.object({ vehicles: z.array(Vehicle), total: z.number().int() });
export type VehicleList = z.infer<typeof VehicleList>;

// ---------- Ajustes ----------

export const VehicleSettings = z.object({
  /** el negocio ofrece su inventario en el chat (además de tener el módulo) */
  enabled: z.boolean(),
  /** false: el agente dice "consultar" en vez del precio */
  showPrices: z.boolean(),
  priceDisclaimerEs: z.string().nullable(),
  priceDisclaimerEn: z.string().nullable(),
});
export type VehicleSettings = z.infer<typeof VehicleSettings>;

const Disclaimer = z
  .string()
  .trim()
  .max(MAX_PRICE_DISCLAIMER, `Máximo ${MAX_PRICE_DISCLAIMER} caracteres`)
  .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/, "Tiene caracteres de control")
  .transform((v) => v || null)
  .nullable();

export const VehicleSettingsPatch = z
  .object({
    enabled: z.boolean(),
    showPrices: z.boolean(),
    priceDisclaimerEs: Disclaimer,
    priceDisclaimerEn: Disclaimer,
  })
  .partial()
  .strict();
export type VehicleSettingsPatch = z.input<typeof VehicleSettingsPatch>;

export const VehicleSettingsInfo = z.object({
  settings: VehicleSettings,
  /** `tenants.modules` incluye 'vehicles'; sin esto, el inventario no se puede cambiar */
  moduleEnabled: z.boolean(),
  currency: z.string(),
});
export type VehicleSettingsInfo = z.infer<typeof VehicleSettingsInfo>;

// ---------- Búsqueda (la usa el agente; solo unidades disponibles) ----------

const SearchText = z.string().trim().min(1).max(100);

export const VehicleSearchInput = z
  .object({
    /** texto libre: palabras que deben aparecer (marca, modelo, color, descripción…) */
    query: SearchText.optional(),
    brand: SearchText.optional(),
    model: SearchText.optional(),
    condition: VehicleCondition.optional(),
    bodyType: VehicleBodyType.optional(),
    fuel: VehicleFuel.optional(),
    transmission: VehicleTransmission.optional(),
    /** unidad mínima de la moneda del negocio */
    minPrice: Price.optional(),
    maxPrice: Price.optional(),
    minYear: z.number().int().min(MIN_VEHICLE_YEAR).max(MAX_VEHICLE_YEAR).optional(),
    maxYear: z.number().int().min(MIN_VEHICLE_YEAR).max(MAX_VEHICLE_YEAR).optional(),
    maxKm: z.number().int().min(0).max(MAX_VEHICLE_KM).optional(),
    locationId: Id.optional(),
    limit: z.number().int().min(1).max(MAX_VEHICLE_SEARCH_LIMIT).default(DEFAULT_VEHICLE_SEARCH_LIMIT),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.minPrice !== undefined && v.maxPrice !== undefined && v.minPrice > v.maxPrice) {
      ctx.addIssue({ code: "custom", path: ["maxPrice"], message: "El precio mínimo no puede superar al máximo" });
    }
    if (v.minYear !== undefined && v.maxYear !== undefined && v.minYear > v.maxYear) {
      ctx.addIssue({ code: "custom", path: ["maxYear"], message: "El año mínimo no puede superar al máximo" });
    }
  });
export type VehicleSearchInput = z.input<typeof VehicleSearchInput>;

/** Lo que devuelve la búsqueda: con `showPrices` apagado, los precios vienen en null. */
export const VehicleSearchResult = z.object({
  vehicles: z.array(Vehicle),
  /** unidades disponibles que cumplen los filtros (puede ser más que las devueltas) */
  total: z.number().int(),
  showPrices: z.boolean(),
  /** con los precios ocultos, min_price y max_price no se aplicaron (revelarían precios) */
  priceFiltersIgnored: z.boolean(),
  priceDisclaimerEs: z.string().nullable(),
  priceDisclaimerEn: z.string().nullable(),
  currency: z.string(),
});
export type VehicleSearchResult = z.infer<typeof VehicleSearchResult>;

// ---------- Importación y exportación CSV ----------

export const VEHICLE_CSV_MODES = ["all_or_nothing", "valid_only"] as const;
export const VehicleCsvMode = z.enum(VEHICLE_CSV_MODES);
export type VehicleCsvMode = z.infer<typeof VehicleCsvMode>;

/** POST /vehicles/import: el texto del CSV es un dato; no se guarda ningún archivo. */
export const VehicleCsvInput = z
  .object({
    csv: z.string().max(MAX_CSV_BYTES),
    mode: VehicleCsvMode.default("all_or_nothing"),
  })
  .strict();
export type VehicleCsvInput = z.input<typeof VehicleCsvInput>;

/** `row` es la fila del archivo como la ve una planilla (la de títulos es la 1). */
export const VehicleCsvError = z.object({ row: z.number().int(), field: z.string(), message: z.string() });
export type VehicleCsvError = z.infer<typeof VehicleCsvError>;

export const VehicleCsvPreview = z.object({
  /** filas con datos (sin la de títulos) */
  total: z.number().int(),
  valid: z.number().int(),
  errors: z.array(VehicleCsvError),
  toCreate: z.number().int(),
  toUpdate: z.number().int(),
  /** columnas del archivo que no se reconocieron (se ignoran) */
  ignoredColumns: z.array(z.string()),
});
export type VehicleCsvPreview = z.infer<typeof VehicleCsvPreview>;

export const VehicleCsvResult = VehicleCsvPreview.extend({
  /** false: nada se guardó (había errores y el modo era "todo o nada") */
  applied: z.boolean(),
  created: z.number().int(),
  updated: z.number().int(),
});
export type VehicleCsvResult = z.infer<typeof VehicleCsvResult>;

/** Errores de fila que la API devuelve al importar (el resto se cuenta en `errorCount`). */
export const MAX_CSV_ERRORS_SHOWN = 100;

/** POST /vehicles/import/preview: el motor no necesita el modo para mostrar qué pasaría. */
export const VehicleCsvPreviewInput = z.object({ csv: z.string(), mode: VehicleCsvMode.optional() }).strict();
export type VehicleCsvPreviewInput = z.input<typeof VehicleCsvPreviewInput>;

/** POST /vehicles/import/apply: el modo es obligatorio (no se aplica nada "por defecto"). */
export const VehicleCsvApplyInput = z.object({ csv: z.string(), mode: VehicleCsvMode }).strict();
export type VehicleCsvApplyInput = z.input<typeof VehicleCsvApplyInput>;

/** Lo que devuelven la vista previa y la aplicación: errores recortados a los primeros 100 y el total. */
export const VehicleCsvPreviewOut = VehicleCsvPreview.extend({ errorCount: z.number().int() });
export type VehicleCsvPreviewOut = z.infer<typeof VehicleCsvPreviewOut>;
export const VehicleCsvResultOut = VehicleCsvResult.extend({ errorCount: z.number().int() });
export type VehicleCsvResultOut = z.infer<typeof VehicleCsvResultOut>;
