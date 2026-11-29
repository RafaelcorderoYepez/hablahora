import { ChatSettings, DEFAULT_CHAT_SETTINGS } from "@hablahora/contracts";
import type {
  BookingModel,
  Business,
  BusinessPatch,
  Location,
  LocationCreate,
  LocationList,
  Closure,
  ClosureCreate,
  Hours,
  Policies,
  Room,
  RoomCreate,
  RoomPatch,
  RoomPatchResult,
  TablePatchResult,
  Service,
  ServiceCreate,
  ServicePatch,
  Staff,
  StaffCreate,
  StaffPatch,
  StaffPatchResult,
  Table,
  TableCreate,
  TablePatch,
  WeeklySchedule,
} from "@hablahora/contracts";
import { DEFAULT_POLICY } from "../db/repository.js";
import { maxBufferMinutes } from "../stays.js";
import { getReadiness } from "./onboarding.js";
import { activeStaffCount, currentTenantGate } from "../platform/limits.js";
import type { Tx } from "../db/tenant.js";
import {
  isUniqueViolation,
  localDate,
  MerchantError,
  nextLocalDay,
  currentLocation,
  replaceSchedule,
  SCHEDULE_COLUMNS,
  startOfLocalDay,
  toSchedule,
} from "./common.js";

// Todas estas funciones corren dentro de withTenant(): RLS limita cada consulta
// al negocio de quien llama. `tenants` no tiene RLS, por eso se filtra por
// current_setting('app.tenant_id') (el mismo tenant que fijó withTenant).
const CURRENT_TENANT = "current_setting('app.tenant_id')::uuid";

/** Tipo de recurso (`resources.kind` y `services.resource_kind`) de cada modelo de reserva. */
export type ResourceKind = "staff" | "table" | "room";
const KIND_BY_MODEL: Record<BookingModel, ResourceKind> = { staff: "staff", table: "table", stay: "room" };

/** Modelo de reserva del rubro del negocio. Sin rubro o con un modelo desconocido falla: no se adivina. */
export async function businessBookingModel(tx: Tx): Promise<BookingModel> {
  const { rows } = await tx.query(
    `SELECT bt.booking_model FROM tenants t JOIN business_types bt ON bt.id = t.business_type_id WHERE t.id = ${CURRENT_TENANT}`,
  );
  const model = rows[0]?.booking_model;
  if (typeof model !== "string" || !Object.hasOwn(KIND_BY_MODEL, model)) {
    throw new MerchantError("unprocessable", `Modelo de reserva desconocido: ${String(model)}`, "type_invalid");
  }
  return model as BookingModel;
}

/**
 * Tipo de recurso del negocio según su rubro: 'staff' (profesionales), 'table' (mesas) o 'room'
 * (habitaciones). Los servicios, la agenda y la ocupación trabajan con ese tipo.
 */
export async function businessResourceKind(tx: Tx): Promise<ResourceKind> {
  return KIND_BY_MODEL[await businessBookingModel(tx)];
}

const WRONG_MODEL_MESSAGE: Record<BookingModel, string> = {
  staff: "Este negocio no trabaja con profesionales",
  table: "Este negocio no trabaja con mesas",
  stay: "Este negocio no trabaja con habitaciones",
};

/** Las mesas solo existen en negocios de mesas, el equipo en los de profesionales y las habitaciones en los de alojamiento. */
export async function assertBookingModel(tx: Tx, model: BookingModel) {
  if ((await businessBookingModel(tx)) !== model) {
    throw new MerchantError("conflict", WRONG_MODEL_MESSAGE[model], "wrong_booking_model");
  }
}

// ---------------------------------------------------------------------
// Negocio
// ---------------------------------------------------------------------

export async function getBusiness(tx: Tx): Promise<Business> {
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT t.name, t.country, t.currency, l.name AS location_name, l.public_name, l.address, l.phone, l.directions, l.parking, l.public_hours, l.website, l.social,
            t.agent_instructions AS company_instructions, t.agent_instructions_en AS company_instructions_en,
            l.timezone, l.default_locale,
            l.agent_tone, l.agent_instructions, l.agent_instructions_en, l.agent_handoff, l.agent_handoff_en,
            l.web_chat_slug, l.chat_enabled, l.chat_settings, t.modules,
            bt.key AS type_key, bt.name_es AS type_name_es, bt.name_en AS type_name_en, bt.booking_model, bt.staff_label, bt.hidden_pages
       FROM locations l JOIN tenants t ON t.id = l.tenant_id JOIN business_types bt ON bt.id = t.business_type_id
      WHERE l.id = $1 AND t.id = ${CURRENT_TENANT}`,
    [loc.id],
  );
  const r = rows[0];
  return {
    name: r.name,
    locationName: r.location_name,
    publicName: r.public_name,
    address: r.address,
    phone: r.phone,
    directions: r.directions,
    parking: r.parking,
    publicHours: r.public_hours,
    website: r.website,
    social: r.social,
    country: r.country,
    currency: r.currency,
    timezone: r.timezone,
    defaultLocale: r.default_locale,
    agentTone: r.agent_tone,
    agentInstructions: r.agent_instructions,
    agentInstructionsEn: r.agent_instructions_en,
    agentHandoff: r.agent_handoff,
    agentHandoffEn: r.agent_handoff_en,
    companyInstructions: r.company_instructions,
    companyInstructionsEn: r.company_instructions_en,
    webChatSlug: r.web_chat_slug,
    chatEnabled: r.chat_enabled,
    chatSettings: parseChatSettings(r.chat_settings),
    businessType: {
      key: r.type_key,
      name: r.type_name_es,
      nameEn: r.type_name_en,
      bookingModel: r.booking_model,
      staffLabel: r.staff_label,
      hiddenPages: r.hidden_pages,
    },
    modules: r.modules,
  };
}

/** Estilo guardado; si falta o quedó inválido, los valores por defecto. */
export function parseChatSettings(raw: unknown): ChatSettings {
  const parsed = ChatSettings.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_CHAT_SETTINGS;
}

export async function updateBusiness(tx: Tx, patch: BusinessPatch): Promise<Business> {
  const loc = await currentLocation(tx);
  if (patch.name !== undefined) {
    await tx.query(`UPDATE tenants SET name = $1 WHERE id = ${CURRENT_TENANT}`, [patch.name]);
  }
  // notas comunes de la empresa: son del negocio (tenants), no del sitio elegido; vacío = sin notas
  for (const [key, column] of [
    ["companyInstructions", "agent_instructions"],
    ["companyInstructionsEn", "agent_instructions_en"],
  ] as const) {
    if (patch[key] === undefined) continue;
    await tx.query(`UPDATE tenants SET ${column} = $1 WHERE id = ${CURRENT_TENANT}`, [patch[key]?.trim() || null]);
  }
  const columns: [keyof BusinessPatch, string][] = [
    ["locationName", "name"],
    ["publicName", "public_name"],
    ["address", "address"],
    ["phone", "phone"],
    ["directions", "directions"],
    ["parking", "parking"],
    ["publicHours", "public_hours"],
    ["website", "website"],
    ["social", "social"],
    ["timezone", "timezone"],
    ["defaultLocale", "default_locale"],
    ["agentTone", "agent_tone"],
    ["agentInstructions", "agent_instructions"],
    ["agentInstructionsEn", "agent_instructions_en"],
    ["agentHandoff", "agent_handoff"],
    ["agentHandoffEn", "agent_handoff_en"],
    ["webChatSlug", "web_chat_slug"],
    ["chatEnabled", "chat_enabled"],
    ["chatSettings", "chat_settings"],
  ];
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of columns) {
    if (patch[key] === undefined) continue;
    // textos vacíos se guardan como "sin dato"
    const value = typeof patch[key] === "string" && !(patch[key] as string).trim() ? null : patch[key];
    values.push(key === "chatSettings" ? JSON.stringify(value) : value);
    sets.push(`${column} = $${values.length}`);
  }
  if (sets.length) {
    values.push(loc.id);
    if (patch.chatEnabled === true) await assertReadyToEnable(tx, patch);
    try {
      await tx.query("SAVEPOINT slug");
      await tx.query(`UPDATE locations SET ${sets.join(", ")} WHERE id = $${values.length}`, values);
      // la zona horaria es del negocio: el horario de cada persona vale igual en todos sus sitios
      if (patch.timezone !== undefined) await tx.query("UPDATE locations SET timezone = $1", [patch.timezone]);
      await tx.query("RELEASE SAVEPOINT slug");
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      throw new MerchantError("conflict", "Ese enlace del chat ya lo usa otro negocio", "slug_taken");
    }
  }
  return getBusiness(tx);
}

/**
 * Activar el chat exige lo mínimo (servicio con profesional, horario, enlace).
 * El enlace puede llegar en el mismo cambio; desactivarlo siempre se puede.
 */
async function assertReadyToEnable(tx: Tx, patch: BusinessPatch) {
  const readiness = await getReadiness(tx);
  const missing = readiness.checks
    .filter((c) => c.required && !c.ok)
    .filter((c) => !(c.key === "web_chat_slug" && patch.webChatSlug))
    .map((c) => c.key);
  if (missing.length) {
    throw new MerchantError("unprocessable", "Para activar el chat falta configurar lo mínimo", "chat_not_ready", {
      missing,
    });
  }
}

// ---------------------------------------------------------------------
// Servicios
// ---------------------------------------------------------------------

export async function listServices(tx: Tx): Promise<Service[]> {
  const loc = await currentLocation(tx);
  const kind = await businessResourceKind(tx);
  const { rows } = await tx.query(
    `SELECT s.*, coalesce(array_agg(sr.resource_id ORDER BY sr.resource_id) FILTER (WHERE sr.resource_id IS NOT NULL), '{}') AS staff_ids
       FROM services s LEFT JOIN service_resources sr ON sr.service_id = s.id
      WHERE s.location_id = $1 AND s.resource_kind = $2
      GROUP BY s.id
      ORDER BY s.is_active DESC, s.name`,
    [loc.id, kind],
  );
  return rows.map(mapService);
}

async function getService(tx: Tx, id: string): Promise<Service> {
  const found = (await listServices(tx)).find((s) => s.id === id);
  if (!found) throw new MerchantError("not_found", "Servicio no encontrado");
  return found;
}

export async function createService(tx: Tx, input: ServiceCreate): Promise<Service> {
  const loc = await currentLocation(tx);
  const kind = await businessResourceKind(tx);
  await checkServiceStaff(tx, loc.id, kind, input.active, input.staffIds);
  if (kind === "room") await checkStayBuffer(tx, loc.id, input.bufferAfterMin);
  const { rows } = await tx.query(
    `INSERT INTO services (tenant_id, location_id, name, description, name_en, description_en, resource_kind,
                           duration_min, duration_rules, buffer_after_min, price, is_active, min_nights, max_nights)
     VALUES (${CURRENT_TENANT}, $1, $2, $3, $4, $5, $10, $6, $11::jsonb, $7, $8, $9, $12, $13)
     RETURNING id`,
    [
      loc.id,
      input.name,
      emptyToNull(input.description),
      emptyToNull(input.nameEn),
      emptyToNull(input.descriptionEn),
      stayAware(kind, input.durationMin),
      input.bufferAfterMin,
      input.price,
      input.active,
      kind,
      JSON.stringify(toStoredRules(input.durationRules)),
      kind === "room" ? input.minNights : null,
      kind === "room" ? input.maxNights : null,
    ],
  );
  await setServiceStaff(tx, rows[0].id, input.staffIds);
  return getService(tx, rows[0].id);
}

export async function updateService(tx: Tx, id: string, patch: ServicePatch): Promise<Service> {
  const loc = await currentLocation(tx);
  const current = await getService(tx, id);
  const next = { ...current, ...patch };
  const kind = await businessResourceKind(tx);
  await checkServiceStaff(tx, loc.id, kind, next.active, next.staffIds);
  if (kind === "room") await checkStayBuffer(tx, loc.id, next.bufferAfterMin);
  await tx.query(
    `UPDATE services SET name = $2, description = $3, name_en = $4, description_en = $5, duration_min = $6,
                         buffer_after_min = $7, price = $8, is_active = $9, duration_rules = $10::jsonb,
                         min_nights = $11, max_nights = $12
      WHERE id = $1`,
    [
      id,
      next.name,
      emptyToNull(next.description),
      emptyToNull(next.nameEn),
      emptyToNull(next.descriptionEn),
      stayAware(kind, next.durationMin),
      next.bufferAfterMin,
      next.price,
      next.active,
      JSON.stringify(toStoredRules(next.durationRules)),
      kind === "room" ? next.minNights : null,
      kind === "room" ? next.maxNights : null,
    ],
  );
  if (patch.staffIds) await setServiceStaff(tx, id, patch.staffIds);
  return getService(tx, id);
}

/**
 * Un tipo de habitación no tiene duración en minutos: se guarda 1440 (un día) como valor de relleno
 * porque la columna es obligatoria; lo que cuenta son las fechas de la estadía.
 */
const STAY_PLACEHOLDER_DURATION_MIN = 1440;
function stayAware(kind: ResourceKind, durationMin: number): number {
  return kind === "room" ? STAY_PLACEHOLDER_DURATION_MIN : durationMin;
}

/**
 * La limpieza de una habitación no puede ser más larga que el hueco entre la salida y la entrada del
 * sitio: si no, una salida y una entrada el mismo día se pisarían y la base rechazaría la reserva.
 */
async function checkStayBuffer(tx: Tx, locationId: string, bufferAfterMin: number) {
  const { rows } = await tx.query(
    "SELECT to_char(check_in_time, 'HH24:MI') AS i, to_char(check_out_time, 'HH24:MI') AS o FROM booking_policies WHERE location_id = $1 AND service_id IS NULL",
    [locationId],
  );
  const limit = maxBufferMinutes(rows[0]?.i ?? DEFAULT_POLICY.checkInTime, rows[0]?.o ?? DEFAULT_POLICY.checkOutTime);
  if (bufferAfterMin > limit) {
    throw new MerchantError(
      "unprocessable",
      `La limpieza (${bufferAfterMin} min) no puede superar el hueco entre la salida y la entrada (${limit} min)`,
      "buffer_too_long",
      { maxBufferMin: limit },
    );
  }
}

/** Se guardan como [{party_max, min}], el formato que lee el motor de horarios. */
function toStoredRules(rules: ServiceCreate["durationRules"]) {
  return rules.map((r) => ({ party_max: r.partyMax, min: r.minutes }));
}

const NOT_FOUND_MESSAGE: Record<ResourceKind, string> = {
  staff: "Profesional no encontrado",
  table: "Mesa no encontrada",
  room: "Habitación no encontrada",
};
const NEEDS_RESOURCE_MESSAGE: Record<ResourceKind, string> = {
  staff: "Un servicio activo necesita al menos un profesional activo que lo haga",
  table: "Un servicio activo necesita al menos una mesa activa que lo atienda",
  room: "Un tipo de habitación activo necesita al menos una habitación activa",
};

/**
 * Los recursos (profesionales, mesas o habitaciones) atienden en este sitio; un servicio
 * activo necesita al menos uno activo. El id debe ser del tipo del negocio y
 * visible por RLS: ids de otro negocio salen como "no encontrado".
 */
async function checkServiceStaff(tx: Tx, locationId: string, kind: ResourceKind, active: boolean, staffIds: string[]) {
  const { rows } = await tx.query(
    `SELECT r.id, r.is_active FROM resources r JOIN resource_locations rl ON rl.resource_id = r.id
      WHERE rl.location_id = $1 AND r.kind = $3 AND r.id = ANY($2)`,
    [locationId, staffIds, kind],
  );
  if (rows.length !== new Set(staffIds).size) {
    throw new MerchantError("unprocessable", NOT_FOUND_MESSAGE[kind], "staff_not_found");
  }
  if (active && !rows.some((r) => r.is_active)) {
    throw new MerchantError(
      "unprocessable",
      NEEDS_RESOURCE_MESSAGE[kind],
      "service_needs_staff",
    );
  }
}

async function setServiceStaff(tx: Tx, serviceId: string, staffIds: string[]) {
  await tx.query("DELETE FROM service_resources WHERE service_id = $1", [serviceId]);
  for (const resourceId of new Set(staffIds)) {
    await tx.query(
      `INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, ${CURRENT_TENANT})`,
      [serviceId, resourceId],
    );
  }
}

function mapService(r: any): Service {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    nameEn: r.name_en,
    descriptionEn: r.description_en,
    durationMin: r.duration_min,
    bufferAfterMin: r.buffer_after_min,
    price: r.price,
    active: r.is_active,
    staffIds: r.staff_ids,
    durationRules: (r.duration_rules ?? []).map((x: any) => ({ partyMax: x.party_max ?? x.partyMax, minutes: x.min })),
    minNights: r.min_nights ?? null,
    maxNights: r.max_nights ?? null,
  };
}

// ---------------------------------------------------------------------
// Equipo: es de la empresa. Cada persona atiende en uno o más sitios, con un
// solo horario propio; sus servicios se ven y se cambian por sitio (los del
// sitio elegido en la consola).
// ---------------------------------------------------------------------

/** El equipo y sus horarios no existen en alojamiento (ahí son habitaciones): 409 en vez de una lista vacía. */
async function assertNotStay(tx: Tx) {
  if ((await businessBookingModel(tx)) === "stay") {
    throw new MerchantError("conflict", "Un negocio de alojamiento no trabaja con profesionales", "wrong_booking_model");
  }
}

export async function listStaff(tx: Tx): Promise<Staff[]> {
  await assertNotStay(tx);
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT r.id, r.name, r.is_active, r.capacity_max,
            (SELECT coalesce(array_agg(sr.service_id ORDER BY sr.service_id), '{}')
               FROM service_resources sr JOIN services s ON s.id = sr.service_id
              WHERE sr.resource_id = r.id AND s.location_id = $1) AS service_ids,
            (SELECT coalesce(array_agg(rl.location_id ORDER BY l.created_at, l.id), '{}')
               FROM resource_locations rl JOIN locations l ON l.id = rl.location_id
              WHERE rl.resource_id = r.id) AS location_ids
       FROM resources r
      WHERE r.kind = 'staff'
      ORDER BY r.is_active DESC, r.sort_order, r.name`,
    [loc.id],
  );
  const rules = await tx.query(
    `SELECT resource_id, ${SCHEDULE_COLUMNS} FROM availability_rules WHERE resource_id IS NOT NULL`,
  );
  return rows.map((r) => {
    const own = rules.rows.filter((x) => x.resource_id === r.id);
    return {
      id: r.id,
      name: r.name,
      active: r.is_active,
      serviceIds: r.service_ids,
      locationIds: r.location_ids,
      schedule: own.length ? toSchedule(own) : null,
      capacityMax: r.capacity_max,
    };
  });
}

async function getStaff(tx: Tx, id: string): Promise<Staff> {
  const found = (await listStaff(tx)).find((s) => s.id === id);
  if (!found) throw new MerchantError("not_found", "Profesional no encontrado");
  return found;
}

/** Límite de profesionales activos del plan (al crear uno activo o reactivarlo). */
async function assertStaffLimit(tx: Tx): Promise<void> {
  const { maxActiveStaff, planName } = await currentTenantGate(tx);
  if (maxActiveStaff != null && (await activeStaffCount(tx)) >= maxActiveStaff) {
    throw new MerchantError("conflict", `El plan ${planName} permite ${maxActiveStaff} profesionales activos`, "plan_limit_staff", {
      plan: planName,
      max: maxActiveStaff,
    });
  }
}

export async function createStaff(tx: Tx, input: StaffCreate): Promise<Staff> {
  await assertBookingModel(tx, "staff");
  const loc = await currentLocation(tx);
  const locationIds = input.locationIds?.length ? input.locationIds : [loc.id];
  await checkLocations(tx, locationIds);
  await checkServices(tx, loc.id, input.serviceIds);
  if (input.serviceIds.length && !locationIds.includes(loc.id)) {
    throw new MerchantError("unprocessable", "Los servicios de este sitio son para quien atiende en él", "service_not_found");
  }
  if (input.active) await assertStaffLimit(tx);
  // el sitio de origen: el elegido si atiende en él, si no el primero de su lista
  const home = locationIds.includes(loc.id) ? loc.id : locationIds[0];
  const { rows } = await tx.query(
    `INSERT INTO resources (tenant_id, location_id, kind, name, is_active, capacity_min, capacity_max, sort_order)
     VALUES (${CURRENT_TENANT}, $1, 'staff', $2, $3, 1, $4,
             (SELECT coalesce(max(sort_order), 0) + 1 FROM resources WHERE kind = 'staff'))
     RETURNING id`,
    [home, input.name, input.active, input.capacityMax],
  );
  await setStaffLocations(tx, rows[0].id, locationIds);
  await setStaffServices(tx, rows[0].id, loc.id, input.serviceIds);
  return getStaff(tx, rows[0].id);
}

/**
 * Modifica un profesional. Desactivarlo no cancela sus reservas: la respuesta
 * avisa cuántas futuras tiene y qué servicios activos quedaron sin nadie.
 */
export async function updateStaff(tx: Tx, id: string, patch: StaffPatch, now: Date): Promise<StaffPatchResult> {
  await assertNotStay(tx);
  if (patch.capacityMax !== undefined) await assertBookingModel(tx, "staff");
  const loc = await currentLocation(tx);
  const current = await getStaff(tx, id);
  if (patch.locationIds) await checkLocations(tx, patch.locationIds);
  if (patch.serviceIds) {
    await checkServices(tx, loc.id, patch.serviceIds);
    const sites = patch.locationIds ?? current.locationIds;
    if (patch.serviceIds.length && !sites.includes(loc.id)) {
      throw new MerchantError("unprocessable", "Los servicios de este sitio son para quien atiende en él", "service_not_found");
    }
  }
  if (patch.active === true && !current.active) await assertStaffLimit(tx);
  if (patch.name !== undefined || patch.active !== undefined || patch.capacityMax !== undefined) {
    // capacity_max solo afecta a las citas nuevas: las reservas ya hechas no se revisan (la EXCLUDE no mira personas)
    await tx.query(
      "UPDATE resources SET name = coalesce($2, name), is_active = coalesce($3, is_active), capacity_max = coalesce($4, capacity_max) WHERE id = $1",
      [id, patch.name ?? null, patch.active ?? null, patch.capacityMax ?? null],
    );
  }
  if (patch.locationIds) await setStaffLocations(tx, id, patch.locationIds);
  if (patch.serviceIds) await setStaffServices(tx, id, loc.id, patch.serviceIds);

  const future = await tx.query(
    `SELECT count(DISTINCT b.id)::int AS n
       FROM bookings b JOIN booking_resources br ON br.booking_id = b.id
      WHERE br.resource_id = $1 AND br.is_active AND b.status IN ('pending', 'confirmed') AND b.starts_at >= $2`,
    [id, now],
  );
  // servicios activos de cualquier sitio que quedaron sin ningún profesional activo
  const orphans = await tx.query(
    `SELECT s.name FROM services s
      WHERE s.is_active AND s.resource_kind = 'staff'
        AND NOT EXISTS (SELECT 1 FROM service_resources sr JOIN resources r ON r.id = sr.resource_id
                         WHERE sr.service_id = s.id AND r.is_active)
      ORDER BY s.name`,
  );
  return {
    ...(await getStaff(tx, id)),
    futureBookings: future.rows[0].n,
    servicesWithoutStaff: orphans.rows.map((r) => r.name),
  };
}

/** Horario propio del profesional (el mismo en todos sus sitios); null = el de cada sitio. */
export async function setStaffSchedule(tx: Tx, id: string, schedule: WeeklySchedule | null): Promise<Staff> {
  await assertNotStay(tx);
  const loc = await currentLocation(tx);
  await getStaff(tx, id);
  const { rows } = await tx.query(`SELECT ${CURRENT_TENANT} AS tenant_id`);
  await replaceSchedule(tx, { tenantId: rows[0].tenant_id, locationId: loc.id, resourceId: id, schedule });
  return getStaff(tx, id);
}

async function checkServices(tx: Tx, locationId: string, serviceIds: string[], kind?: ResourceKind) {
  const { rows } = await tx.query(
    "SELECT id FROM services WHERE location_id = $1 AND id = ANY($2) AND ($3::text IS NULL OR resource_kind = $3)",
    [locationId, serviceIds, kind ?? null],
  );
  if (rows.length !== new Set(serviceIds).size) throw new MerchantError("unprocessable", "Servicio no encontrado", "service_not_found");
}

async function checkLocations(tx: Tx, locationIds: string[]) {
  const { rows } = await tx.query("SELECT id FROM locations WHERE id = ANY($1)", [locationIds]);
  if (!locationIds.length || rows.length !== new Set(locationIds).size) {
    throw new MerchantError("unprocessable", "Sitio no encontrado", "location_not_found");
  }
}

/**
 * Sitios donde atiende. Al sacarlo de un sitio deja de hacer los servicios de
 * ese sitio (sus reservas ya hechas ahí siguen en pie).
 */
async function setStaffLocations(tx: Tx, resourceId: string, locationIds: string[]) {
  await tx.query("DELETE FROM resource_locations WHERE resource_id = $1 AND NOT (location_id = ANY($2))", [
    resourceId,
    locationIds,
  ]);
  await tx.query(
    `DELETE FROM service_resources sr USING services s
      WHERE sr.service_id = s.id AND sr.resource_id = $1 AND NOT (s.location_id = ANY($2))`,
    [resourceId, locationIds],
  );
  for (const locationId of new Set(locationIds)) {
    await tx.query(
      `INSERT INTO resource_locations (resource_id, location_id, tenant_id) VALUES ($1, $2, ${CURRENT_TENANT})
       ON CONFLICT DO NOTHING`,
      [resourceId, locationId],
    );
  }
  // el sitio de origen sigue siendo uno de los suyos
  await tx.query(
    `UPDATE resources SET location_id = $2 WHERE id = $1 AND NOT (location_id = ANY($3))`,
    [resourceId, locationIds[0], locationIds],
  );
}

/** Servicios que hace en un sitio (los de otros sitios no se tocan). */
async function setStaffServices(tx: Tx, resourceId: string, locationId: string, serviceIds: string[]) {
  await tx.query(
    `DELETE FROM service_resources sr USING services s
      WHERE sr.service_id = s.id AND sr.resource_id = $1 AND s.location_id = $2`,
    [resourceId, locationId],
  );
  for (const serviceId of new Set(serviceIds)) {
    await tx.query(
      `INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, ${CURRENT_TENANT})`,
      [serviceId, resourceId],
    );
  }
}

// ---------------------------------------------------------------------
// Mesas (modelo de mesas): como el equipo, son de la empresa y cada una está
// en uno o más sitios; los servicios que atiende se ven y cambian por sitio.
// ---------------------------------------------------------------------

export async function listTables(tx: Tx): Promise<Table[]> {
  await assertBookingModel(tx, "table");
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT r.id, r.name, r.is_active, r.capacity_min, r.capacity_max,
            (SELECT coalesce(array_agg(sr.service_id ORDER BY sr.service_id), '{}')
               FROM service_resources sr JOIN services s ON s.id = sr.service_id
              WHERE sr.resource_id = r.id AND s.location_id = $1) AS service_ids,
            (SELECT coalesce(array_agg(rl.location_id ORDER BY l.created_at, l.id), '{}')
               FROM resource_locations rl JOIN locations l ON l.id = rl.location_id
              WHERE rl.resource_id = r.id) AS location_ids
       FROM resources r
      WHERE r.kind = 'table'
      ORDER BY r.is_active DESC, r.sort_order, r.name`,
    [loc.id],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    capacityMin: r.capacity_min,
    capacityMax: r.capacity_max,
    active: r.is_active,
    serviceIds: r.service_ids,
    locationIds: r.location_ids,
  }));
}

async function getTable(tx: Tx, id: string): Promise<Table> {
  const found = (await listTables(tx)).find((t) => t.id === id);
  if (!found) throw new MerchantError("not_found", "Mesa no encontrada");
  return found;
}

export async function createTable(tx: Tx, input: TableCreate): Promise<Table> {
  const loc = await currentLocation(tx);
  const locationIds = input.locationIds?.length ? input.locationIds : [loc.id];
  await checkLocations(tx, locationIds);
  await checkServices(tx, loc.id, input.serviceIds);
  if (input.serviceIds.length && !locationIds.includes(loc.id)) {
    throw new MerchantError("unprocessable", "Los servicios de este sitio son para las mesas que están en él", "service_not_found");
  }
  const home = locationIds.includes(loc.id) ? loc.id : locationIds[0];
  const { rows } = await tx.query(
    `INSERT INTO resources (tenant_id, location_id, kind, name, is_active, capacity_min, capacity_max, sort_order)
     VALUES (${CURRENT_TENANT}, $1, 'table', $2, $3, $4, $5,
             (SELECT coalesce(max(sort_order), 0) + 1 FROM resources WHERE kind = 'table'))
     RETURNING id`,
    [home, input.name, input.active, input.capacityMin, input.capacityMax],
  );
  await setStaffLocations(tx, rows[0].id, locationIds);
  await setStaffServices(tx, rows[0].id, loc.id, input.serviceIds);
  return getTable(tx, rows[0].id);
}

/**
 * Modifica una mesa. Desactivarla no cancela nada: la respuesta dice cuántas reservas vigentes (futuras o
 * en curso) tiene y qué servicios activos quedaron sin mesas activas.
 */
export async function updateTable(tx: Tx, id: string, patch: TablePatch, now: Date): Promise<TablePatchResult> {
  const loc = await currentLocation(tx);
  const current = await getTable(tx, id);
  if (patch.locationIds) await checkLocations(tx, patch.locationIds);
  if (patch.serviceIds) {
    await checkServices(tx, loc.id, patch.serviceIds);
    const sites = patch.locationIds ?? current.locationIds;
    if (patch.serviceIds.length && !sites.includes(loc.id)) {
      throw new MerchantError("unprocessable", "Los servicios de este sitio son para las mesas que están en él", "service_not_found");
    }
  }
  // el mínimo y el máximo se validan juntos con lo ya guardado (el patch puede traer solo uno)
  const min = patch.capacityMin ?? current.capacityMin;
  const max = patch.capacityMax ?? current.capacityMax;
  if (min > max) {
    throw new MerchantError("unprocessable", "El mínimo de personas no puede superar al máximo", "capacity_invalid");
  }
  await tx.query(
    `UPDATE resources SET name = coalesce($2, name), is_active = coalesce($3, is_active),
                          capacity_min = $4, capacity_max = $5
      WHERE id = $1`,
    [id, patch.name ?? null, patch.active ?? null, min, max],
  );
  if (patch.locationIds) await setStaffLocations(tx, id, patch.locationIds);
  if (patch.serviceIds) await setStaffServices(tx, id, loc.id, patch.serviceIds);

  const future = await tx.query(
    `SELECT count(DISTINCT b.id)::int AS n
       FROM bookings b JOIN booking_resources br ON br.booking_id = b.id
      WHERE br.resource_id = $1 AND br.is_active AND b.status IN ('pending', 'confirmed') AND b.ends_at > $2`,
    [id, now],
  );
  const orphans = await tx.query(
    `SELECT s.name FROM services s
      WHERE s.is_active AND s.resource_kind = 'table'
        AND NOT EXISTS (SELECT 1 FROM service_resources sr JOIN resources r ON r.id = sr.resource_id
                         WHERE sr.service_id = s.id AND r.is_active)
      ORDER BY s.name`,
  );
  return { ...(await getTable(tx, id)), futureBookings: future.rows[0].n, servicesWithoutTables: orphans.rows.map((r) => r.name) };
}

// ---------------------------------------------------------------------
// Habitaciones (modelo de alojamiento): como las mesas, son de la empresa y cada una está en uno o
// más sitios; los tipos de habitación (servicios de tipo 'room') que integra se ven y cambian por sitio.
// Una habitación aloja a 1..capacidad huéspedes (capacity_min 1, capacity_max = capacidad).
// ---------------------------------------------------------------------

export async function listRooms(tx: Tx): Promise<Room[]> {
  await assertBookingModel(tx, "stay");
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT r.id, r.name, r.is_active, r.capacity_max,
            (SELECT coalesce(array_agg(sr.service_id ORDER BY sr.service_id), '{}')
               FROM service_resources sr JOIN services s ON s.id = sr.service_id
              WHERE sr.resource_id = r.id AND s.location_id = $1) AS service_ids,
            (SELECT coalesce(array_agg(rl.location_id ORDER BY l.created_at, l.id), '{}')
               FROM resource_locations rl JOIN locations l ON l.id = rl.location_id
              WHERE rl.resource_id = r.id) AS location_ids
       FROM resources r
      WHERE r.kind = 'room'
      ORDER BY r.is_active DESC, r.sort_order, r.name`,
    [loc.id],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    capacity: r.capacity_max,
    active: r.is_active,
    serviceIds: r.service_ids,
    locationIds: r.location_ids,
  }));
}

async function getRoom(tx: Tx, id: string): Promise<Room> {
  const found = (await listRooms(tx)).find((r) => r.id === id);
  if (!found) throw new MerchantError("not_found", "Habitación no encontrada");
  return found;
}

const ROOM_TYPES_MESSAGE = "Los tipos de habitación de este sitio son para las habitaciones que están en él";

export async function createRoom(tx: Tx, input: RoomCreate): Promise<Room> {
  await assertBookingModel(tx, "stay");
  const loc = await currentLocation(tx);
  const locationIds = input.locationIds?.length ? input.locationIds : [loc.id];
  await checkLocations(tx, locationIds);
  await checkServices(tx, loc.id, input.serviceIds, "room");
  if (input.serviceIds.length && !locationIds.includes(loc.id)) {
    throw new MerchantError("unprocessable", ROOM_TYPES_MESSAGE, "service_not_found");
  }
  const home = locationIds.includes(loc.id) ? loc.id : locationIds[0];
  const { rows } = await tx.query(
    `INSERT INTO resources (tenant_id, location_id, kind, name, is_active, capacity_min, capacity_max, sort_order)
     VALUES (${CURRENT_TENANT}, $1, 'room', $2, $3, 1, $4,
             (SELECT coalesce(max(sort_order), 0) + 1 FROM resources WHERE kind = 'room'))
     RETURNING id`,
    [home, input.name, input.active, input.capacity],
  );
  await setStaffLocations(tx, rows[0].id, locationIds);
  await setStaffServices(tx, rows[0].id, loc.id, input.serviceIds);
  return getRoom(tx, rows[0].id);
}

/**
 * Modifica una habitación. Desactivarla o bajarle la capacidad no cancela nada: la respuesta avisa
 * cuántas estadías vigentes (futuras o en curso) tiene y qué tipos activos quedaron sin habitaciones.
 */
export async function updateRoom(tx: Tx, id: string, patch: RoomPatch, now: Date): Promise<RoomPatchResult> {
  const loc = await currentLocation(tx);
  const current = await getRoom(tx, id);
  if (patch.locationIds) await checkLocations(tx, patch.locationIds);
  if (patch.serviceIds) {
    await checkServices(tx, loc.id, patch.serviceIds, "room");
    const sites = patch.locationIds ?? current.locationIds;
    if (patch.serviceIds.length && !sites.includes(loc.id)) {
      throw new MerchantError("unprocessable", ROOM_TYPES_MESSAGE, "service_not_found");
    }
  }
  await tx.query(
    `UPDATE resources SET name = coalesce($2, name), is_active = coalesce($3, is_active), capacity_max = coalesce($4, capacity_max)
      WHERE id = $1`,
    [id, patch.name ?? null, patch.active ?? null, patch.capacity ?? null],
  );
  if (patch.locationIds) await setStaffLocations(tx, id, patch.locationIds);
  if (patch.serviceIds) await setStaffServices(tx, id, loc.id, patch.serviceIds);

  const future = await tx.query(
    `SELECT count(DISTINCT b.id)::int AS n
       FROM bookings b JOIN booking_resources br ON br.booking_id = b.id
      WHERE br.resource_id = $1 AND br.is_active AND b.status IN ('pending', 'confirmed') AND b.ends_at > $2`,
    [id, now],
  );
  const orphans = await tx.query(
    `SELECT s.name FROM services s
      WHERE s.is_active AND s.resource_kind = 'room'
        AND NOT EXISTS (SELECT 1 FROM service_resources sr JOIN resources r ON r.id = sr.resource_id
                         WHERE sr.service_id = s.id AND r.is_active)
      ORDER BY s.name`,
  );
  return { ...(await getRoom(tx, id)), futureBookings: future.rows[0].n, servicesWithoutRooms: orphans.rows.map((r) => r.name) };
}

// ---------------------------------------------------------------------
// Horario del local y cierres
// ---------------------------------------------------------------------

export async function getHours(tx: Tx): Promise<Hours> {
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT ${SCHEDULE_COLUMNS} FROM availability_rules WHERE location_id = $1 AND resource_id IS NULL`,
    [loc.id],
  );
  return { schedule: toSchedule(rows) };
}

/** Reemplaza el horario semanal del local entero. */
export async function setHours(tx: Tx, hours: Hours): Promise<Hours> {
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(`SELECT ${CURRENT_TENANT} AS tenant_id`);
  await replaceSchedule(tx, { tenantId: rows[0].tenant_id, locationId: loc.id, resourceId: null, schedule: hours.schedule });
  return getHours(tx);
}

/**
 * Reservas activas que un cierre toca (condición para `availability_exceptions e` y `bookings b`):
 * pendientes o confirmadas (los apartados vigentes no cuentan) que se solapan con el período
 * (`starts_at < fin AND ends_at > inicio`: una que termina justo al empezar el cierre no se afecta).
 * Un cierre de todo el local toca las reservas de ese sitio; el de un profesional o habitación,
 * las que lo tienen asignado en cualquier sitio (sus ausencias valen en todos). Sirve a los tres
 * modelos: una estadía que cruza el cierre también cuenta. Solo lee; nunca cancela nada.
 */
export const CLOSURE_HIT_SQL = `
  b.status IN ('pending', 'confirmed')
  AND b.starts_at < upper(e.period) AND b.ends_at > lower(e.period)
  AND (CASE WHEN e.resource_id IS NULL
            THEN b.location_id = e.location_id
            ELSE EXISTS (SELECT 1 FROM booking_resources br
                          WHERE br.booking_id = b.id AND br.resource_id = e.resource_id AND br.is_active)
       END)`;

export async function listClosures(tx: Tx): Promise<Closure[]> {
  const loc = await currentLocation(tx);
  const { rows } = await tx.query(
    `SELECT e.id, e.resource_id, lower(e.period) AS starts, upper(e.period) AS ends, e.reason,
            (SELECT count(*)::int FROM bookings b WHERE ${CLOSURE_HIT_SQL}) AS affected
       FROM availability_exceptions e
      WHERE e.kind = 'closed'
        AND (e.location_id = $1 AND e.resource_id IS NULL
             -- las ausencias de quien atiende en este sitio (valen en todos los suyos)
             OR e.resource_id IN (SELECT resource_id FROM resource_locations WHERE location_id = $1))
      ORDER BY lower(e.period)`,
    [loc.id],
  );
  return rows.map((r) => ({
    id: r.id,
    from: localDate(r.starts, loc.timezone),
    // el período termina al inicio del día siguiente al último cerrado
    to: localDate(new Date(r.ends.getTime() - 1), loc.timezone),
    staffId: r.resource_id,
    reason: r.reason,
    affectedBookings: r.affected,
  }));
}

/** Cierre por días completos en fecha local, del sitio o de un profesional (en todos sus sitios). */
export async function createClosure(tx: Tx, input: ClosureCreate): Promise<Closure> {
  const loc = await currentLocation(tx);
  if (input.staffId) await getStaff(tx, input.staffId);
  const { rows } = await tx.query(
    `INSERT INTO availability_exceptions (tenant_id, location_id, resource_id, period, kind, reason)
     VALUES (${CURRENT_TENANT}, $1, $2, tstzrange($3, $4, '[)'), 'closed', $5)
     RETURNING id`,
    [input.staffId ? null : loc.id, input.staffId, startOfLocalDay(input.from, loc.timezone), nextLocalDay(input.to, loc.timezone), input.reason],
  );
  const created = (await listClosures(tx)).find((c) => c.id === rows[0].id)!;
  return created;
}

export async function deleteClosure(tx: Tx, id: string): Promise<void> {
  const loc = await currentLocation(tx);
  const { rowCount } = await tx.query(
    `DELETE FROM availability_exceptions
      WHERE id = $1 AND kind = 'closed' AND (location_id = $2 OR location_id IS NULL AND resource_id IS NOT NULL)`,
    [id, loc.id],
  );
  if (!rowCount) throw new MerchantError("not_found", "Cierre no encontrado");
}

// ---------------------------------------------------------------------
// Políticas (nivel sucursal; las de servicio quedan para después)
// ---------------------------------------------------------------------

export async function getPolicies(tx: Tx): Promise<Policies> {
  const loc = await currentLocation(tx);
  const { rows } = await tx.query("SELECT * FROM booking_policies WHERE location_id = $1 AND service_id IS NULL", [
    loc.id,
  ]);
  const p = rows[0];
  return {
    slotIntervalMin: (p?.slot_interval_min ?? DEFAULT_POLICY.slotIntervalMin) as Policies["slotIntervalMin"],
    minLeadTimeMin: p?.min_lead_time_min ?? DEFAULT_POLICY.minLeadTimeMin,
    maxAdvanceDays: p?.max_advance_days ?? DEFAULT_POLICY.maxAdvanceDays,
    cancelCutoffMin: p?.cancel_cutoff_min ?? DEFAULT_POLICY.cancelCutoffMin,
    autoConfirm: p?.auto_confirm ?? DEFAULT_POLICY.autoConfirm,
    maxPartySize: p?.max_party_size ?? null,
    pacingMaxCovers: p?.pacing_max_covers ?? null,
    checkInTime: p ? String(p.check_in_time).slice(0, 5) : DEFAULT_POLICY.checkInTime,
    checkOutTime: p ? String(p.check_out_time).slice(0, 5) : DEFAULT_POLICY.checkOutTime,
  };
}

export async function setPolicies(tx: Tx, p: Policies): Promise<Policies> {
  const loc = await currentLocation(tx);
  // las horas de entrada y salida no se tocan si no vienen; la salida va antes que la entrada y la
  // limpieza de las habitaciones debe seguir cabiendo en el hueco entre las dos
  const current = await getPolicies(tx);
  const checkInTime = p.checkInTime ?? current.checkInTime!;
  const checkOutTime = p.checkOutTime ?? current.checkOutTime!;
  if (checkOutTime >= checkInTime) {
    throw new MerchantError("unprocessable", "La hora de salida debe ser antes que la de entrada", "invalid_dates");
  }
  const { rows: tight } = await tx.query(
    "SELECT max(buffer_after_min) AS m FROM services WHERE location_id = $1 AND resource_kind = 'room'",
    [loc.id],
  );
  if ((tight[0]?.m ?? 0) > maxBufferMinutes(checkInTime, checkOutTime)) {
    throw new MerchantError("unprocessable", "Hay habitaciones con una limpieza más larga que el hueco entre la salida y la entrada", "buffer_too_long");
  }
  const values = [
    loc.id,
    p.slotIntervalMin,
    p.minLeadTimeMin,
    p.maxAdvanceDays,
    p.cancelCutoffMin,
    p.autoConfirm,
    p.maxPartySize,
    p.pacingMaxCovers,
    checkInTime,
    checkOutTime,
  ];
  // UNIQUE (location_id, service_id) no impide dos filas con service_id NULL: se actualiza o se inserta a mano
  const updated = await tx.query(
    `UPDATE booking_policies SET slot_interval_min = $2, min_lead_time_min = $3, max_advance_days = $4,
                                 cancel_cutoff_min = $5, auto_confirm = $6, max_party_size = $7, pacing_max_covers = $8,
                                 check_in_time = $9, check_out_time = $10
      WHERE location_id = $1 AND service_id IS NULL`,
    values,
  );
  if (!updated.rowCount) {
    await tx.query(
      `INSERT INTO booking_policies (tenant_id, location_id, slot_interval_min, min_lead_time_min, max_advance_days,
                                     cancel_cutoff_min, auto_confirm, max_party_size, pacing_max_covers,
                                     check_in_time, check_out_time)
       VALUES (${CURRENT_TENANT}, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      values,
    );
  }
  return getPolicies(tx);
}

// ---------------------------------------------------------------------
// Sitios (sucursales). Cada uno tiene su horario, servicios, políticas y
// chat; se editan con el sitio elegido (PATCH /business). La zona horaria
// es la misma en todos.
// ---------------------------------------------------------------------

export async function listLocations(tx: Tx): Promise<LocationList> {
  const { rows } = await tx.query(
    "SELECT id, name, address, web_chat_slug, chat_enabled FROM locations ORDER BY created_at, id",
  );
  const { maxLocations } = await currentTenantGate(tx);
  return {
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      address: r.address,
      webChatSlug: r.web_chat_slug,
      chatEnabled: r.chat_enabled,
    })),
    maxLocations,
  };
}

/**
 * Sitio nuevo, sin horario ni servicios y con el chat apagado. Toma la zona
 * horaria, el idioma y las políticas del sitio elegido.
 */
export async function createLocation(tx: Tx, input: LocationCreate): Promise<Location> {
  const loc = await currentLocation(tx);
  const { maxLocations, planName } = await currentTenantGate(tx);
  const count = await tx.query("SELECT count(*)::int AS n FROM locations");
  if (count.rows[0].n >= maxLocations) {
    throw new MerchantError("conflict", `El plan ${planName} permite ${maxLocations} sitios`, "plan_limit_locations", {
      plan: planName,
      max: maxLocations,
    });
  }
  const { rows } = await tx.query(
    `INSERT INTO locations (tenant_id, name, address, timezone, default_locale)
     SELECT tenant_id, $2, $3, timezone, default_locale FROM locations WHERE id = $1
     RETURNING id`,
    [loc.id, input.name, emptyToNull(input.address)],
  );
  const id: string = rows[0].id;
  await tx.query(
    `INSERT INTO booking_policies (tenant_id, location_id, slot_interval_min, min_lead_time_min, max_advance_days,
                                   cancel_cutoff_min, auto_confirm, max_party_size, pacing_max_covers,
                                   check_in_time, check_out_time)
     SELECT tenant_id, $2, slot_interval_min, min_lead_time_min, max_advance_days, cancel_cutoff_min, auto_confirm,
            max_party_size, pacing_max_covers, check_in_time, check_out_time
       FROM booking_policies WHERE location_id = $1 AND service_id IS NULL`,
    [loc.id, id],
  );
  return (await listLocations(tx)).items.find((l) => l.id === id)!;
}

function emptyToNull(v: string | null | undefined): string | null {
  return v && v.trim() ? v : null;
}
