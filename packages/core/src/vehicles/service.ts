import {
  MAX_VEHICLES_PER_TENANT,
  VEHICLE_LABELS,
  VEHICLE_STAFF_TRANSITIONS,
  VEHICLE_TRANSITIONS,
  VehicleInput,
  VehicleListQuery,
  VehiclePatch,
  VehicleSearchInput,
  VehicleSettingsPatch,
  VehicleStatus,
  type CurrencyCode,
  type ErrorReason,
  type Vehicle,
  type VehicleCsvError,
  type VehicleCsvMode,
  type VehicleCsvPreview,
  type VehicleCsvResult,
  type VehicleInputParsed,
  type VehicleList,
  type VehicleSearchResult,
  type VehicleSettings,
} from "@hablahora/contracts";
import { savepoint, withTenant, type Db, type Tx } from "../db/tenant.js";
import { MerchantError } from "../merchant/common.js";
import { normalizeForIndex, searchTerms } from "../knowledge/normalize.js";
import {
  CSV_ALIASES,
  CSV_FIELDS,
  CsvError,
  buildCsv,
  cleanCell,
  mapHeader,
  parseBodyType,
  parseCondition,
  parseCsv,
  parseCsvInt,
  parseCsvMoney,
  parseCsvYear,
  parseFuel,
  parsePhotos,
  parseTransmission,
  textSearchTerms,
  type CsvField,
} from "./csv.js";

// Inventario de vehículos de una automotora. La consola y el agente pasan por aquí; todo corre dentro de
// withTenant (RLS forzado). El stock es de TODO el negocio (todas sus sucursales). Los precios son enteros de la
// unidad mínima de la moneda y salen de la base: el modelo nunca los inventa. El texto de una unidad
// (descripción, versión…) es dato del negocio: se guarda y se busca, jamás se interpreta.

export interface VehicleServiceOptions {
  db: Db;
  clock?: () => Date;
}

export const DEFAULT_VEHICLE_SETTINGS: VehicleSettings = {
  enabled: false,
  showPrices: true,
  priceDisclaimerEs: null,
  priceDisclaimerEn: null,
};

export type VehicleSearchFailureReason = Extract<ErrorReason, "vehicles_disabled" | "vehicle_invalid">;
export type VehicleSearchOutcome = ({ ok: true } & VehicleSearchResult) | { ok: false; reason: VehicleSearchFailureReason };
export type VehicleLookupOutcome = { ok: true; vehicle: Vehicle; showPrices: boolean; priceDisclaimerEs: string | null; priceDisclaimerEn: string | null; currency: string } | { ok: false; reason: Extract<ErrorReason, "vehicles_disabled" | "vehicle_not_found"> };
export type VehicleAvailability = { available: true } | { available: false; reason: "vehicles_disabled" };

/** Los datos de una unidad ya validados y con los opcionales resueltos (null / lista vacía). */
interface VehicleValues {
  stockCode: string;
  locationId: string;
  brand: string;
  model: string;
  version: string | null;
  year: number;
  condition: VehicleInputParsed["condition"];
  bodyType: VehicleInputParsed["bodyType"];
  fuel: VehicleInputParsed["fuel"];
  transmission: VehicleInputParsed["transmission"];
  mileageKm: number | null;
  color: string | null;
  price: number | null;
  priceNote: string | null;
  description: string | null;
  descriptionEn: string | null;
  photos: string[];
}

const SELECT = "SELECT v.*, l.name AS site_name FROM vehicles v JOIN locations l ON l.id = v.location_id";
const iso = (d: Date | null) => (d ? d.toISOString() : null);

const unprocessable = (message: string, reason: ErrorReason, details?: unknown) => new MerchantError("unprocessable", message, reason, details);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new MerchantError("not_found", "Vehículo no encontrado", "vehicle_not_found");

function mapVehicle(r: any): Vehicle {
  return {
    id: r.id,
    stockCode: r.stock_code,
    brand: r.brand,
    model: r.model,
    version: r.version,
    year: r.year,
    condition: r.condition,
    bodyType: r.body_type,
    fuel: r.fuel,
    transmission: r.transmission,
    mileageKm: r.mileage_km,
    color: r.color,
    price: r.price,
    priceNote: r.price_note,
    status: r.status,
    soldAt: iso(r.sold_at),
    description: r.description,
    descriptionEn: r.description_en,
    photos: r.photos,
    site: { id: r.location_id, name: r.site_name },
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function valuesOf(r: any): VehicleValues {
  return {
    stockCode: r.stock_code,
    locationId: r.location_id,
    brand: r.brand,
    model: r.model,
    version: r.version,
    year: r.year,
    condition: r.condition,
    bodyType: r.body_type,
    fuel: r.fuel,
    transmission: r.transmission,
    mileageKm: r.mileage_km,
    color: r.color,
    price: r.price,
    priceNote: r.price_note,
    description: r.description,
    descriptionEn: r.description_en,
    photos: r.photos,
  };
}

/** Lo validado por VehicleInput, con los opcionales resueltos. */
function resolved(v: VehicleInputParsed, locationId: string): VehicleValues {
  return {
    stockCode: v.stockCode,
    locationId,
    brand: v.brand,
    model: v.model,
    version: v.version ?? null,
    year: v.year,
    condition: v.condition,
    bodyType: v.bodyType,
    fuel: v.fuel,
    transmission: v.transmission,
    mileageKm: v.mileageKm ?? null,
    color: v.color ?? null,
    price: v.price ?? null,
    priceNote: v.priceNote ?? null,
    description: v.description ?? null,
    descriptionEn: v.descriptionEn ?? null,
    photos: v.photos ?? [],
  };
}

/** Columnas de búsqueda: marca y modelo normalizados y todo el texto de la unidad (con los nombres de sus tipos en es y en). */
function normColumns(v: VehicleValues) {
  const L = VEHICLE_LABELS;
  const labels = [L.condition[v.condition], L.bodyType[v.bodyType], L.fuel[v.fuel], L.transmission[v.transmission]].flatMap((l) => [l.es, l.en]);
  const text = [v.stockCode, v.brand, v.model, v.version, v.year, ...labels, v.color, v.description, v.descriptionEn].filter((x) => x !== null && x !== undefined).join(" ");
  return {
    brandNorm: normalizeForIndex(v.brand),
    modelNorm: normalizeForIndex(v.model),
    searchNorm: normalizeForIndex(text).slice(0, 4000),
  };
}

async function tenantInfo(tx: Tx, tenantId: string) {
  const { rows } = await tx.query("SELECT modules, currency FROM tenants WHERE id = $1", [tenantId]);
  const r = rows[0];
  return { hasModule: !!r && (r.modules as string[]).includes("vehicles"), currency: (r?.currency ?? "CLP") as CurrencyCode };
}

function mapSettings(r: any): VehicleSettings {
  return { enabled: r.enabled, showPrices: r.show_prices, priceDisclaimerEs: r.price_disclaimer_es, priceDisclaimerEn: r.price_disclaimer_en };
}

async function loadSettings(tx: Tx): Promise<VehicleSettings> {
  const { rows } = await tx.query("SELECT * FROM vehicle_settings");
  return rows[0] ? mapSettings(rows[0]) : { ...DEFAULT_VEHICLE_SETTINGS };
}

/** Las escrituras de inventario de un negocio se serializan (tope, código único, importaciones). */
async function lockVehicles(tx: Tx, tenantId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`vehicles:${tenantId}`]);
}

const isDuplicateStock = (err: unknown) =>
  (err as { code?: string; constraint?: string })?.code === "23505" && (err as { constraint?: string }).constraint === "vehicles_tenant_stock";

/** ¿Debe la búsqueda de texto de una unidad coincidir? Términos como prefijo de palabra, todos a la vez. */
function textClauses(text: string | undefined, params: unknown[], where: string[]): void {
  for (const term of textSearchTerms(searchTerms(text ?? ""))) {
    params.push(term);
    where.push(`(' ' || v.search_norm) LIKE '% ' || $${params.length} || '%'`);
  }
}

const compact = (s: string) => normalizeForIndex(s).replace(/ /g, "");

/** El rol del usuario no permite ese cambio de estado (la API responde 403 `vehicle_status_forbidden`). */
export class VehicleStatusForbidden extends Error {
  constructor() {
    super("Ese cambio de estado lo hace un administrador del negocio");
  }
}

type ParsedCsvInput = { parsed: ReturnType<typeof parseCsv>; header: ReturnType<typeof mapHeader> };

/** Analiza el texto y los títulos del CSV (sin base de datos). Lanza el error del CSV si es inválido. */
function readCsv(text: string): ParsedCsvInput {
  const parsed = parseCsv(text);
  return { parsed, header: mapHeader(parsed.rows[0]) };
}

export class VehicleService {
  private db: Db;
  private clock: () => Date;

  constructor(opts: VehicleServiceOptions) {
    this.db = opts.db;
    this.clock = opts.clock ?? (() => new Date());
  }

  /** Escritura: dentro del negocio, con el módulo y el candado del inventario. */
  private write<T>(tenantId: string, fn: (tx: Tx, currency: CurrencyCode) => Promise<T>): Promise<T> {
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      if (!t.hasModule) throw new MerchantError("conflict", "El negocio no tiene el módulo de vehículos", "vehicles_disabled");
      await lockVehicles(tx, tenantId);
      return fn(tx, t.currency);
    });
  }

  // ---------------------------------------------------------------------
  // Ajustes
  // ---------------------------------------------------------------------

  /** Los ajustes (sin fila: apagado, con precios visibles) y si el negocio tiene el módulo. */
  getSettings(tenantId: string): Promise<{ settings: VehicleSettings; moduleEnabled: boolean; currency: string }> {
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      return { settings: await loadSettings(tx), moduleEnabled: t.hasModule, currency: t.currency };
    });
  }

  async updateSettings(tenantId: string, raw: unknown): Promise<VehicleSettings> {
    const parsed = VehicleSettingsPatch.safeParse(raw);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      const next: VehicleSettings = { ...(await loadSettings(tx)) };
      for (const [k, v] of Object.entries(parsed.data)) if (v !== undefined) (next as any)[k] = v;
      if (!t.hasModule && next.enabled) throw new MerchantError("conflict", "El negocio no tiene el módulo de vehículos", "vehicles_disabled");
      const { rows } = await tx.query(
        `INSERT INTO vehicle_settings (tenant_id, enabled, show_prices, price_disclaimer_es, price_disclaimer_en, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id) DO UPDATE
           SET enabled = EXCLUDED.enabled, show_prices = EXCLUDED.show_prices, price_disclaimer_es = EXCLUDED.price_disclaimer_es,
               price_disclaimer_en = EXCLUDED.price_disclaimer_en, updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [tenantId, next.enabled, next.showPrices, next.priceDisclaimerEs, next.priceDisclaimerEn, this.clock()],
      );
      return mapSettings(rows[0]);
    });
  }

  // ---------------------------------------------------------------------
  // Consola: lectura
  // ---------------------------------------------------------------------

  async list(tenantId: string, rawQuery: unknown = {}): Promise<VehicleList> {
    const parsed = VehicleListQuery.safeParse(rawQuery);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    const q = parsed.data;
    return withTenant(this.db, tenantId, async (tx) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (q.status) {
        params.push(q.status);
        where.push(`v.status = $${params.length}`);
      }
      if (q.locationId) {
        params.push(q.locationId);
        where.push(`v.location_id = $${params.length}`);
      }
      textClauses(q.query, params, where);
      const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const total = (await tx.query(`SELECT count(*)::int AS n FROM vehicles v ${w}`, params)).rows[0].n as number;
      params.push(q.limit, q.offset);
      const { rows } = await tx.query(
        `${SELECT} ${w} ORDER BY v.brand_norm, v.model_norm, v.year DESC, lower(v.stock_code), v.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return { vehicles: rows.map(mapVehicle), total };
    });
  }

  get(tenantId: string, id: string): Promise<Vehicle> {
    return withTenant(this.db, tenantId, async (tx) => {
      const row = await loadRow(tx, id);
      if (!row) throw notFound();
      return mapVehicle(row);
    });
  }

  // ---------------------------------------------------------------------
  // Consola: altas, cambios y bajas
  // ---------------------------------------------------------------------

  async create(tenantId: string, raw: unknown): Promise<Vehicle> {
    const parsed = VehicleInput.safeParse(raw);
    if (!parsed.success) throw invalidInput(parsed.error.issues);
    return this.write(tenantId, async (tx) => {
      const locationId = await resolveLocation(tx, parsed.data.locationId);
      const { rows } = await tx.query("SELECT count(*)::int AS n FROM vehicles");
      if (rows[0].n >= MAX_VEHICLES_PER_TENANT) throw limitReached();
      const id = await this.insert(tx, tenantId, resolved(parsed.data, locationId));
      return mapVehicle((await loadRow(tx, id))!);
    });
  }

  async update(tenantId: string, id: string, raw: unknown): Promise<Vehicle> {
    const patch = VehiclePatch.safeParse(raw);
    if (!patch.success) throw invalidInput(patch.error.issues);
    return this.write(tenantId, async (tx) => {
      if (!UUID.test(id)) throw notFound();
      const { rows } = await tx.query("SELECT * FROM vehicles WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) throw notFound();
      const current = valuesOf(rows[0]);
      // el resultado completo se valida de nuevo (p. ej. un usado sigue necesitando kilometraje)
      const merged = VehicleInput.safeParse({ ...stripNulls(current), ...definedOnly(patch.data) });
      if (!merged.success) throw invalidInput(merged.error.issues);
      const locationId = patch.data.locationId ? await resolveLocation(tx, patch.data.locationId) : current.locationId;
      await this.updateRow(tx, id, resolved(merged.data, locationId));
      return mapVehicle((await loadRow(tx, id))!);
    });
  }

  /** Cambio de estado según VEHICLE_TRANSITIONS; vendido guarda la fecha y al salir de vendido se borra. */
  async changeStatus(tenantId: string, id: string, rawStatus: unknown, opts: { staff?: boolean } = {}): Promise<Vehicle> {
    const status = VehicleStatus.safeParse(rawStatus);
    if (!status.success) throw unprocessable("Estado inválido", "vehicle_invalid");
    return this.write(tenantId, async (tx) => {
      if (!UUID.test(id)) throw notFound();
      const { rows } = await tx.query("SELECT status FROM vehicles WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) throw notFound();
      const from = rows[0].status as VehicleStatus;
      if (!VEHICLE_TRANSITIONS[from].includes(status.data)) {
        throw new MerchantError("conflict", `No se puede pasar de "${from}" a "${status.data}"`, "vehicle_invalid_transition");
      }
      // el equipo (no administrador) solo aparta, libera y vende; se comprueba con la fila bloqueada
      if (opts.staff && !VEHICLE_STAFF_TRANSITIONS[from].includes(status.data)) throw new VehicleStatusForbidden();
      const now = this.clock();
      await tx.query("UPDATE vehicles SET status = $2, sold_at = $3, updated_at = $4 WHERE id = $1", [
        id,
        status.data,
        status.data === "sold" ? now : null,
        now,
      ]);
      return mapVehicle((await loadRow(tx, id))!);
    });
  }

  /** Solo se borra una unidad oculta o vendida; una disponible o apartada se oculta primero. */
  remove(tenantId: string, id: string): Promise<void> {
    return this.write(tenantId, async (tx) => {
      if (!UUID.test(id)) throw notFound();
      const { rows } = await tx.query("SELECT status FROM vehicles WHERE id = $1 FOR UPDATE", [id]);
      if (!rows[0]) throw notFound();
      if (rows[0].status !== "hidden" && rows[0].status !== "sold") {
        throw new MerchantError("conflict", "Oculta la unidad antes de borrarla", "vehicle_not_deletable");
      }
      await tx.query("DELETE FROM vehicles WHERE id = $1", [id]);
    });
  }

  private async insert(tx: Tx, tenantId: string, v: VehicleValues): Promise<string> {
    const n = normColumns(v);
    try {
      const { rows } = await tx.query(
        `INSERT INTO vehicles (tenant_id, location_id, stock_code, brand, model, version, year, condition, body_type, fuel,
                               transmission, mileage_km, color, price, price_note, description, description_en, photos,
                               brand_norm, model_norm, search_norm, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $22)
         RETURNING id`,
        [
          tenantId, v.locationId, v.stockCode, v.brand, v.model, v.version, v.year, v.condition, v.bodyType, v.fuel,
          v.transmission, v.mileageKm, v.color, v.price, v.priceNote, v.description, v.descriptionEn, v.photos,
          n.brandNorm, n.modelNorm, n.searchNorm, this.clock(),
        ],
      );
      return rows[0].id;
    } catch (err) {
      if (isDuplicateStock(err)) throw duplicateStock();
      throw err;
    }
  }

  private async updateRow(tx: Tx, id: string, v: VehicleValues): Promise<void> {
    const n = normColumns(v);
    try {
      await tx.query(
        `UPDATE vehicles SET location_id = $2, stock_code = $3, brand = $4, model = $5, version = $6, year = $7, condition = $8,
                body_type = $9, fuel = $10, transmission = $11, mileage_km = $12, color = $13, price = $14, price_note = $15,
                description = $16, description_en = $17, photos = $18, brand_norm = $19, model_norm = $20, search_norm = $21,
                updated_at = $22
          WHERE id = $1`,
        [
          id, v.locationId, v.stockCode, v.brand, v.model, v.version, v.year, v.condition, v.bodyType, v.fuel,
          v.transmission, v.mileageKm, v.color, v.price, v.priceNote, v.description, v.descriptionEn, v.photos,
          n.brandNorm, n.modelNorm, n.searchNorm, this.clock(),
        ],
      );
    } catch (err) {
      if (isDuplicateStock(err)) throw duplicateStock();
      throw err;
    }
  }

  // ---------------------------------------------------------------------
  // Agente: solo unidades disponibles, de todo el negocio
  // ---------------------------------------------------------------------

  /**
   * ¿Se ofrece el inventario ahora? Solo módulo + ajuste encendido, nunca el stock: el prompt y las herramientas no
   * pueden cambiar a mitad de una conversación porque se vendió la última unidad (sin unidades, la búsqueda
   * responde total 0 con su nota).
   */
  availability(tenantId: string): Promise<VehicleAvailability> {
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      if (!t.hasModule || !(await loadSettings(tx)).enabled) return { available: false, reason: "vehicles_disabled" } as const;
      return { available: true } as const;
    });
  }

  /**
   * Búsqueda con filtros y texto libre (todas las palabras, como prefijo, sobre el texto normalizado), de
   * menor a mayor precio (sin precio al final), luego el año más nuevo y el id. Sin `showPrices` los precios van en null,
   * los filtros de precio se ignoran y el orden es año más nuevo e id (nunca por precio).
   */
  async search(tenantId: string, raw: unknown): Promise<VehicleSearchOutcome> {
    const parsed = VehicleSearchInput.safeParse(raw ?? {});
    if (!parsed.success) return { ok: false, reason: "vehicle_invalid" };
    const q = parsed.data;
    return withTenant(this.db, tenantId, async (tx) => {
      const gate = await this.gate(tx, tenantId);
      if (!gate.ok) return gate;
      const params: unknown[] = [];
      const where: string[] = ["v.status = 'available'"];
      const eq = (col: string, value: unknown) => {
        params.push(value);
        where.push(`${col} = $${params.length}`);
      };
      if (q.locationId) eq("v.location_id", q.locationId);
      // un filtro que queda vacío al normalizar (solo símbolos) no puede coincidir con nada
      if (q.brand) {
        if (compact(q.brand)) eq("replace(v.brand_norm, ' ', '')", compact(q.brand));
        else where.push("false");
      }
      if (q.model && !compact(q.model)) where.push("false");
      else if (q.model) {
        params.push(compact(q.model));
        where.push(`replace(v.model_norm, ' ', '') LIKE $${params.length} || '%'`);
      }
      if (q.condition) eq("v.condition", q.condition);
      if (q.bodyType) eq("v.body_type", q.bodyType);
      if (q.fuel) eq("v.fuel", q.fuel);
      if (q.transmission) eq("v.transmission", q.transmission);
      // con los precios ocultos no se filtra por precio (revelaría rangos) ni se ordena por él
      const priceFiltersIgnored = !gate.settings.showPrices && (q.minPrice !== undefined || q.maxPrice !== undefined);
      // una unidad sin precio ("consultar") no cumple un tope de precio: no se sabe si cabe
      if (gate.settings.showPrices && q.minPrice !== undefined) {
        params.push(q.minPrice);
        where.push(`v.price >= $${params.length}`);
      }
      if (gate.settings.showPrices && q.maxPrice !== undefined) {
        params.push(q.maxPrice);
        where.push(`v.price <= $${params.length}`);
      }
      if (q.minYear !== undefined) {
        params.push(q.minYear);
        where.push(`v.year >= $${params.length}`);
      }
      if (q.maxYear !== undefined) {
        params.push(q.maxYear);
        where.push(`v.year <= $${params.length}`);
      }
      if (q.maxKm !== undefined) {
        params.push(q.maxKm);
        // un nuevo sin kilometraje cumple (0 km)
        where.push(`(v.mileage_km <= $${params.length} OR (v.condition = 'new' AND v.mileage_km IS NULL))`);
      }
      textClauses(q.query, params, where);
      const w = where.join(" AND ");
      const total = (await tx.query(`SELECT count(*)::int AS n FROM vehicles v WHERE ${w}`, params)).rows[0].n as number;
      params.push(q.limit);
      const order = gate.settings.showPrices ? "v.price ASC NULLS LAST, v.year DESC, v.id" : "v.year DESC, v.id";
      const { rows } = await tx.query(`${SELECT} WHERE ${w} ORDER BY ${order} LIMIT $${params.length}`, params);
      return {
        ok: true,
        vehicles: rows.map((r) => this.forAgent(mapVehicle(r), gate.settings)),
        total,
        showPrices: gate.settings.showPrices,
        priceFiltersIgnored,
        priceDisclaimerEs: gate.settings.priceDisclaimerEs,
        priceDisclaimerEn: gate.settings.priceDisclaimerEn,
        currency: gate.currency,
      } as const;
    });
  }

  /** Una unidad disponible por su código de stock (el que mostró la búsqueda). */
  getByStockCode(tenantId: string, stockCode: string): Promise<VehicleLookupOutcome> {
    return withTenant(this.db, tenantId, async (tx) => {
      const gate = await this.gate(tx, tenantId);
      if (!gate.ok) return gate;
      const code = String(stockCode ?? "").trim();
      if (!code || code.length > 40) return { ok: false, reason: "vehicle_not_found" } as const;
      const { rows } = await tx.query(`${SELECT} WHERE lower(v.stock_code) = lower($1) AND v.status = 'available'`, [code]);
      if (!rows[0]) return { ok: false, reason: "vehicle_not_found" } as const;
      return {
        ok: true,
        vehicle: this.forAgent(mapVehicle(rows[0]), gate.settings),
        showPrices: gate.settings.showPrices,
        priceDisclaimerEs: gate.settings.priceDisclaimerEs,
        priceDisclaimerEn: gate.settings.priceDisclaimerEn,
        currency: gate.currency,
      } as const;
    });
  }

  private async gate(tx: Tx, tenantId: string) {
    const t = await tenantInfo(tx, tenantId);
    const settings = await loadSettings(tx);
    if (!t.hasModule || !settings.enabled) return { ok: false, reason: "vehicles_disabled" } as const;
    return { ok: true, settings, currency: t.currency } as const;
  }

  /** Con los precios apagados, ni el precio ni su nota salen del motor. */
  private forAgent(v: Vehicle, s: VehicleSettings): Vehicle {
    return s.showPrices ? v : { ...v, price: null, priceNote: null };
  }

  // ---------------------------------------------------------------------
  // CSV
  // ---------------------------------------------------------------------

  /** Qué haría la importación, sin guardar nada. Lanza CsvError si el archivo entero no sirve. */
  async previewCsv(tenantId: string, text: string): Promise<VehicleCsvPreview> {
    const input = readCsv(text); // antes de abrir la transacción: un CSV mal formado o enorme no toca la base
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      return (await this.planCsv(tx, t.currency, input)).preview;
    });
  }

  /**
   * Aplica el CSV en una sola transacción. "Todo o nada": con cualquier error de fila no se guarda nada.
   * "Solo las válidas": se guardan las filas sin error y las demás se informan.
   */
  async applyCsv(tenantId: string, text: string, opts: { mode: VehicleCsvMode } = { mode: "all_or_nothing" }): Promise<VehicleCsvResult> {
    // el análisis (CPU acotada) va antes del candado y la transacción: un CSV inválido o enorme falla sin tomarlos
    const input = readCsv(text);
    return this.write(tenantId, async (tx, currency) => {
      const { preview, planned } = await this.planCsv(tx, currency, input);
      if (opts.mode === "all_or_nothing" && preview.errors.length) return { ...preview, applied: false, created: 0, updated: 0 };
      let created = 0;
      let updated = 0;
      const errors = [...preview.errors];
      for (const p of planned) {
        try {
          await savepoint(tx, async () => {
            if (p.kind === "update") await this.updateRow(tx, p.id!, p.value);
            else await this.insert(tx, tenantId, p.value);
          });
          if (p.kind === "update") updated++;
          else created++;
        } catch (err) {
          // con "todo o nada" cualquier fallo deshace la transacción entera
          if (opts.mode === "all_or_nothing" || !(err instanceof MerchantError)) throw err;
          errors.push({ row: p.row, field: "stockCode", message: err.message });
        }
      }
      errors.sort((a, b) => a.row - b.row);
      return { ...preview, errors, valid: created + updated, toCreate: created, toUpdate: updated, applied: true, created, updated };
    });
  }

  /** Todo el inventario (cualquier estado) como CSV para planilla: UTF-8 con BOM, `;` y celdas a salvo de fórmulas. */
  async exportCsv(tenantId: string): Promise<string> {
    return withTenant(this.db, tenantId, async (tx) => {
      const t = await tenantInfo(tx, tenantId);
      const { rows } = await tx.query(`${SELECT} ORDER BY lower(v.stock_code), v.id`);
      const money = (n: number | null) => (n === null ? "" : t.currency === "CLP" ? String(n) : (n / 100).toFixed(2));
      const L = VEHICLE_LABELS;
      const cells: Record<CsvField, (r: any) => string> = {
        stockCode: (r) => r.stock_code,
        brand: (r) => r.brand,
        model: (r) => r.model,
        version: (r) => r.version ?? "",
        year: (r) => String(r.year),
        condition: (r) => L.condition[r.condition as "new"].es,
        bodyType: (r) => L.bodyType[r.body_type as "suv"].es,
        fuel: (r) => L.fuel[r.fuel as "diesel"].es,
        transmission: (r) => L.transmission[r.transmission as "manual"].es,
        mileageKm: (r) => (r.mileage_km === null ? "" : String(r.mileage_km)),
        color: (r) => r.color ?? "",
        price: (r) => money(r.price),
        priceNote: (r) => r.price_note ?? "",
        site: (r) => r.site_name,
        photos: (r) => (r.photos as string[]).join(" | "),
        description: (r) => r.description ?? "",
        descriptionEn: (r) => r.description_en ?? "",
      };
      return buildCsv(CSV_FIELDS.map((f) => CSV_ALIASES[f][0]), rows.map((r) => CSV_FIELDS.map((f) => cells[f](r))));
    });
  }

  private async planCsv(tx: Tx, currency: CurrencyCode, { parsed, header }: ParsedCsvInput): Promise<CsvPlan> {
    const present = new Set(header.columns.filter((c): c is CsvField => c !== null));

    const existing = new Map<string, any>();
    for (const r of (await tx.query("SELECT * FROM vehicles")).rows) existing.set(String(r.stock_code).toLowerCase(), r);
    const sites = (await tx.query("SELECT id, name, public_name FROM locations ORDER BY created_at, id")).rows;
    // nombre (o nombre público) normalizado → sitio; null = dos sitios con el mismo nombre
    const siteByName = new Map<string, string | null>();
    for (const s of sites) {
      for (const name of [s.name, s.public_name]) {
        if (!name) continue;
        const key = normalizeForIndex(name);
        if (siteByName.has(key) && siteByName.get(key) !== s.id) siteByName.set(key, null);
        else siteByName.set(key, s.id);
      }
    }

    const errors: VehicleCsvError[] = [];
    const planned: PlannedRow[] = [];
    const seenCodes = new Map<string, number>();
    let count = existing.size;
    const dataRows = parsed.rows.slice(1);

    dataRows.forEach((cells, idx) => {
      const rowNo = parsed.rowNumbers[idx + 1];
      const rowErrors: VehicleCsvError[] = [];
      const bad = (field: string, message: string) => rowErrors.push({ row: rowNo, field, message });
      if (cells.length > header.columns.length && cells.slice(header.columns.length).some((c) => c.trim())) {
        bad("row", "La fila tiene más columnas que los títulos");
      }

      const fields: Partial<Record<CsvField, unknown>> = {};
      const failed = new Set<CsvField>();
      header.columns.forEach((field, col) => {
        if (!field || field === "site") return;
        const value = convertCell(field, cleanCell(cells[col] ?? ""), currency);
        if ("error" in value) {
          bad(field, value.error);
          failed.add(field);
        }
        else if (value.value !== undefined) fields[field] = value.value;
      });

      const code = String(fields.stockCode ?? "");
      const prev = code ? existing.get(code.toLowerCase()) : undefined;
      if (!code) bad("stockCode", "Falta el código de stock");
      else {
        // el mismo código con otras mayúsculas es la misma unidad: no se renombra
        if (prev) fields.stockCode = prev.stock_code;
        const first = seenCodes.get(code.toLowerCase());
        if (first !== undefined) bad("stockCode", `El código "${code}" está repetido en el archivo (fila ${first})`);
        else seenCodes.set(code.toLowerCase(), rowNo);
      }

      // sucursal: la indicada; si no, la de la unidad que se actualiza; si no, la única del negocio
      let locationId: string | undefined;
      const siteCell = present.has("site") ? cleanCell(cells[header.columns.indexOf("site")] ?? "") : "";
      if (siteCell) {
        const found = siteByName.get(normalizeForIndex(siteCell));
        if (found === undefined) bad("site", `No hay una sucursal llamada "${siteCell.slice(0, 60)}"`);
        else if (found === null) bad("site", `Hay más de una sucursal llamada "${siteCell.slice(0, 60)}"`);
        else locationId = found;
      } else if (prev) locationId = prev.location_id;
      else if (sites.length === 1) locationId = sites[0].id;
      else bad("site", "Indica la sucursal de la unidad");

      if (!prev) {
        for (const f of REQUIRED_FIELDS) if (fields[f] === undefined && !failed.has(f)) bad(f, "Es obligatorio para una unidad nueva");
      }

      if (!rowErrors.length) {
        const base = prev ? stripNulls(valuesOf(prev)) : {};
        const candidate = VehicleInput.safeParse({ ...base, ...fields, locationId });
        if (!candidate.success) for (const i of candidate.error.issues) bad(String(i.path[0] ?? "row"), i.message);
        else if (!prev && count >= MAX_VEHICLES_PER_TENANT) bad("stockCode", `Se alcanzó el tope de ${MAX_VEHICLES_PER_TENANT} unidades`);
        else {
          if (!prev) count++;
          planned.push({ row: rowNo, kind: prev ? "update" : "create", id: prev?.id, value: resolved(candidate.data, locationId!) });
        }
      }
      errors.push(...rowErrors);
    });

    return {
      planned,
      preview: {
        total: dataRows.length,
        valid: planned.length,
        errors,
        toCreate: planned.filter((p) => p.kind === "create").length,
        toUpdate: planned.filter((p) => p.kind === "update").length,
        ignoredColumns: header.ignored,
      },
    };
  }
}

interface PlannedRow {
  row: number;
  kind: "create" | "update";
  id?: string;
  value: VehicleValues;
}
interface CsvPlan {
  preview: VehicleCsvPreview;
  planned: PlannedRow[];
}

/** Obligatorios para crear una unidad (al actualizar, una celda vacía los deja como estaban). */
const REQUIRED_FIELDS = ["brand", "model", "year", "condition", "bodyType", "fuel", "transmission"] as const satisfies readonly CsvField[];

type Converted = { value: unknown } | { error: string };

/** Una celda → el valor del campo. Vacío: lo obligatorio no cambia (undefined) y lo opcional se borra (null o lista vacía). */
function convertCell(field: CsvField, cell: string, currency: CurrencyCode): Converted {
  const required = (REQUIRED_FIELDS as readonly string[]).includes(field);
  if (!cell) return { value: required ? undefined : field === "photos" ? [] : field === "stockCode" ? undefined : null };
  switch (field) {
    case "year": {
      const n = parseCsvYear(cell);
      return n === undefined ? { error: 'El año debe ser un número (p. ej. 2021)' } : { value: n };
    }
    case "mileageKm": {
      const n = parseCsvInt(cell);
      return n === undefined ? { error: 'El kilometraje debe ser un número (p. ej. 45000)' } : { value: n };
    }
    case "price": {
      const n = parseCsvMoney(cell, currency);
      return n === undefined ? { error: `El precio no se entiende ("${cell.slice(0, 30)}"); usa solo números, p. ej. 12990000` } : { value: n };
    }
    case "condition":
      return enumCell(parseCondition(cell), cell, "nuevo o usado");
    case "bodyType":
      return enumCell(parseBodyType(cell), cell, "sedán, SUV, camioneta, hatchback, citycar, van, coupé, convertible, station wagon u otro");
    case "fuel":
      return enumCell(parseFuel(cell), cell, "bencina, diésel, híbrido, eléctrico, gas u otro");
    case "transmission":
      return enumCell(parseTransmission(cell), cell, "manual, automática u otra");
    case "photos":
      return { value: parsePhotos(cell) };
    default:
      return { value: cell };
  }
}

const enumCell = (value: string | undefined, cell: string, options: string): Converted =>
  value ? { value } : { error: `Valor no reconocido: "${cell.slice(0, 40)}". Usa: ${options}` };

function invalidInput(issues: { path: PropertyKey[]; message: string }[]): MerchantError {
  const list = issues.slice(0, 20).map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
  const first = list[0];
  return unprocessable(first ? `${first.path ? `${first.path}: ` : ""}${first.message}` : "Datos inválidos", "vehicle_invalid", list);
}
const duplicateStock = () => new MerchantError("conflict", "Ya hay una unidad con ese código de stock", "vehicle_duplicate_stock");
const limitReached = () => new MerchantError("conflict", `Máximo ${MAX_VEHICLES_PER_TENANT} unidades por negocio`, "vehicle_limit_reached");

async function loadRow(tx: Tx, id: string): Promise<any | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await tx.query(`${SELECT} WHERE v.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Sitio de una unidad: el indicado (debe ser del negocio: RLS) o, sin indicar, el único del negocio. */
async function resolveLocation(tx: Tx, locationId: string | undefined): Promise<string> {
  if (locationId) {
    const { rowCount } = await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId]);
    if (!rowCount) throw new MerchantError("not_found", "Sucursal no encontrada", "location_not_found");
    return locationId;
  }
  const { rows } = await tx.query("SELECT id FROM locations ORDER BY created_at, id LIMIT 2");
  if (rows.length === 1) return rows[0].id;
  throw unprocessable(rows.length ? "Indica la sucursal de la unidad" : "El negocio no tiene sitios", rows.length ? "vehicle_invalid" : "no_location");
}

/** null → sin la clave (los opcionales de VehicleInput aceptan null, pero así se arma el cambio sobre lo guardado). */
function stripNulls<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Partial<T>;
}
const definedOnly = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export { CsvError };
