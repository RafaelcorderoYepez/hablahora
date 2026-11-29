import {
  BusinessTypeDefaults,
  ChatSettings,
  validateDefaultsForModel,
  type BusinessType,
  type BusinessTypeInput,
  type CurrencyCode,
} from "@hablahora/contracts";
import type { Db, Tx } from "../db/tenant.js";
import { withPlatformWrite } from "../db/platform-write.js";
import { MerchantError } from "../merchant/common.js";

// Rubros (tipos de negocio) de la plataforma (sin RLS): lo que recibe un negocio
// nuevo según su rubro. Se editan desde la consola del owner.

const TYPE_SQL = `
  SELECT b.*, (SELECT count(*)::int FROM tenants t WHERE t.business_type_id = b.id) AS businesses
    FROM business_types b`;

function mapType(r: any, defaults: BusinessTypeDefaults): BusinessType {
  return {
    id: r.id,
    key: r.key,
    nameEs: r.name_es,
    nameEn: r.name_en,
    bookingModel: r.booking_model,
    staffLabel: r.staff_label,
    hiddenPages: r.hidden_pages,
    modules: r.modules,
    agentInstructionsEs: r.agent_instructions_es,
    agentInstructionsEn: r.agent_instructions_en,
    defaults,
    isActive: r.is_active,
    sortOrder: r.sort_order,
    businesses: r.businesses,
  };
}

/** Lo guardado no se arregla en silencio: un rubro dañado se ve y se corrige desde la consola. */
function invalid(r: any): MerchantError {
  return new MerchantError("unprocessable", `El rubro "${r.key}" tiene datos inválidos: corrígelo en la consola de la plataforma`, "type_invalid");
}

/** Los datos del rubro: bien formados y con lo que pide su modelo de reserva; si no, null. */
function parseDefaults(model: BusinessType["bookingModel"], raw: unknown): BusinessTypeDefaults | null {
  const parsed = BusinessTypeDefaults.safeParse(raw);
  return parsed.success && !validateDefaultsForModel(model, parsed.data).length ? parsed.data : null;
}

/** Para el listado: un rubro dañado se muestra igual (con los datos tal cual) para poder corregirlo. */
function mapLoose(r: any): BusinessType {
  const parsed = BusinessTypeDefaults.safeParse(r.defaults);
  return mapType(r, parsed.success ? parsed.data : r.defaults);
}

export async function listBusinessTypes(db: Db, opts: { activeOnly?: boolean } = {}): Promise<BusinessType[]> {
  const { rows } = await db.query(`${TYPE_SQL} ${opts.activeOnly ? "WHERE b.is_active" : ""} ORDER BY b.sort_order, b.name_es`);
  return rows.map(mapLoose);
}

/** Para mostrar en la consola; no valida `defaults`. */
export async function getBusinessType(db: Db | Tx, id: string): Promise<BusinessType> {
  const { rows } = await db.query(`${TYPE_SQL} WHERE b.id = $1`, [id]);
  if (!rows[0]) throw new MerchantError("not_found", "Rubro no encontrado", "type_not_found");
  return mapLoose(rows[0]);
}

export async function getBusinessTypeByKey(db: Db | Tx, key: string): Promise<BusinessType> {
  const { rows } = await db.query(`${TYPE_SQL} WHERE b.key = $1`, [key]);
  if (!rows[0]) throw new MerchantError("not_found", "Rubro no encontrado", "type_not_found");
  return mapLoose(rows[0]);
}

/** Crea o modifica un rubro. La clave no cambia al modificar. */
export async function saveBusinessType(db: Db, id: string | null, input: BusinessTypeInput): Promise<BusinessType> {
  const values = [
    input.nameEs,
    input.nameEn,
    input.bookingModel,
    JSON.stringify(input.staffLabel),
    input.agentInstructionsEs || null,
    input.agentInstructionsEn || null,
    JSON.stringify(input.defaults),
    input.isActive,
    input.sortOrder,
    input.hiddenPages,
    input.modules ?? ["booking"],
  ];
  try {
    if (id) {
      const { rowCount } = await withPlatformWrite(db, (tx) => tx.query(
        `UPDATE business_types SET name_es = $2, name_en = $3, booking_model = $4, staff_label = $5::jsonb,
                agent_instructions_es = $6, agent_instructions_en = $7, defaults = $8::jsonb, is_active = $9,
                sort_order = $10, hidden_pages = $11::text[], modules = $12::text[], updated_at = now()
          WHERE id = $1`,
        [id, ...values],
      ));
      if (!rowCount) throw new MerchantError("not_found", "Rubro no encontrado", "type_not_found");
    } else {
      const { rows } = await withPlatformWrite(db, (tx) => tx.query(
        `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, agent_instructions_es,
                                     agent_instructions_en, defaults, is_active, sort_order, hidden_pages, modules)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10, $11::text[], $12::text[]) RETURNING id`,
        [input.key, ...values],
      ));
      id = rows[0].id as string;
    }
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new MerchantError("conflict", "Ya hay un rubro con esa clave", "type_key_taken");
    }
    throw err;
  }
  return getBusinessType(db, id!);
}

/** Solo se borra un rubro que ningún negocio usa; si no, se desactiva. */
export async function deleteBusinessType(db: Db, id: string): Promise<void> {
  const type = await getBusinessType(db, id);
  if (type.businesses > 0) {
    throw new MerchantError("conflict", "Hay negocios con este rubro: desactívalo en vez de borrarlo", "type_in_use");
  }
  await withPlatformWrite(db, (tx) => tx.query("DELETE FROM business_types WHERE id = $1", [id]));
}

/** El rubro listo para aplicarlo: si sus datos están dañados, falla con un mensaje claro. */
export async function loadApplicableType(db: Db | Tx, id: string): Promise<BusinessType> {
  const { rows } = await db.query(`${TYPE_SQL} WHERE b.id = $1`, [id]);
  if (!rows[0]) throw new MerchantError("not_found", "Rubro no encontrado", "type_not_found");
  const defaults = parseDefaults(rows[0].booking_model, rows[0].defaults);
  if (!defaults) throw invalid(rows[0]);
  return mapType(rows[0], defaults);
}

/**
 * Carga el rubro en un negocio recién creado, DENTRO de la transacción de quien llama
 * (con el tenant ya fijado para RLS): horario, políticas, estilo del chat, instrucciones
 * del agente, servicios con precios en la moneda del negocio y los recursos: el dueño
 * como profesional (modelo "staff") o las mesas (modelo "table"). El chat queda apagado
 * hasta que el negocio lo active.
 */
export async function applyBusinessType(
  tx: Tx,
  a: { tenantId: string; locationId: string; type: BusinessType; ownerName: string; currency: CurrencyCode },
): Promise<void> {
  const { tenantId, locationId, type, currency } = a;
  const d = parseDefaults(type.bookingModel, type.defaults);
  if (!d) throw invalid({ key: type.key });
  const { hours, policies, services, tables, stay, roomTypes } = d;

  // alojamiento: sin horario diario (la estadía va de una fecha a otra)
  for (const weekday of hours?.weekdays ?? []) {
    await tx.query(
      `INSERT INTO availability_rules (tenant_id, location_id, resource_id, weekday, start_time, end_time)
       VALUES ($1, $2, NULL, $3, $4, $5)`,
      [tenantId, locationId, weekday, hours!.start, hours!.end],
    );
  }

  // el negocio nace con las políticas por defecto de la tabla; el rubro las reemplaza
  await tx.query(
    `UPDATE booking_policies
        SET slot_interval_min = $3, min_lead_time_min = $4, max_advance_days = $5, cancel_cutoff_min = $6,
            auto_confirm = $7, max_party_size = $8, pacing_max_covers = $9,
            check_in_time = coalesce($10::time, check_in_time), check_out_time = coalesce($11::time, check_out_time)
      WHERE tenant_id = $1 AND location_id = $2 AND service_id IS NULL`,
    [
      tenantId,
      locationId,
      policies.slotIntervalMin,
      policies.minLeadTimeMin,
      policies.maxAdvanceDays,
      policies.cancelCutoffMin,
      policies.autoConfirm,
      policies.maxPartySize ?? null,
      policies.pacingMaxCovers ?? null,
      stay?.checkInTime ?? null,
      stay?.checkOutTime ?? null,
    ],
  );

  await tx.query(
    `UPDATE locations SET chat_settings = $2::jsonb,
            agent_instructions = coalesce($3, agent_instructions), agent_instructions_en = coalesce($4, agent_instructions_en)
      WHERE id = $1`,
    [locationId, JSON.stringify(ChatSettings.parse({ palette: d.chat.palette })), type.agentInstructionsEs || null, type.agentInstructionsEn || null],
  );

  if (type.bookingModel === "stay") {
    await applyRoomTypes(tx, { tenantId, locationId, currency }, roomTypes ?? []);
    return;
  }

  const kind = type.bookingModel === "table" ? "table" : "staff";
  const resourceIds: string[] = [];
  if (kind === "staff") {
    const staff = await tx.query(
      `INSERT INTO resources (tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
       VALUES ($1, $2, 'staff', $3, 1, $4, 1) RETURNING id`,
      [tenantId, locationId, a.ownerName, d.staffCapacityMax ?? 1],
    );
    resourceIds.push(staff.rows[0].id);
  } else {
    let order = 1;
    for (const t of tables ?? []) {
      const count = t.count ?? 1;
      for (let n = 1; n <= count; n++) {
        const r = await tx.query(
          `INSERT INTO resources (tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
           VALUES ($1, $2, 'table', $3, $4, $5, $6) RETURNING id`,
          [tenantId, locationId, count > 1 ? `${t.name} ${n}` : t.name, t.capacityMin, t.capacityMax, order++],
        );
        resourceIds.push(r.rows[0].id);
      }
    }
  }

  for (const s of services ?? []) {
    const svc = await tx.query(
      `INSERT INTO services (tenant_id, location_id, name, name_en, description, description_en, resource_kind,
                             duration_min, buffer_after_min, duration_rules, price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11) RETURNING id`,
      [
        tenantId,
        locationId,
        s.name,
        s.nameEn,
        s.description || null,
        s.descriptionEn || null,
        kind,
        s.durationMin,
        s.bufferAfterMin ?? 0,
        JSON.stringify((s.durationRules ?? []).map((r) => ({ party_max: r.partyMax, min: r.minutes }))),
        s.price ? s.price[currency] : null,
      ],
    );
    for (const resourceId of resourceIds) {
      await tx.query("INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)", [
        svc.rows[0].id,
        resourceId,
        tenantId,
      ]);
    }
  }
}

/**
 * Alojamiento: cada tipo de habitación es un servicio (kind 'room') y cada habitación un recurso
 * (kind 'room'), ligada solo a su propio tipo. La duración (1440 min) es un relleno: la columna es
 * obligatoria pero una estadía se mide en noches.
 */
async function applyRoomTypes(
  tx: Tx,
  a: { tenantId: string; locationId: string; currency: CurrencyCode },
  roomTypes: NonNullable<BusinessTypeDefaults["roomTypes"]>,
): Promise<void> {
  let order = 1;
  for (const t of roomTypes) {
    const svc = await tx.query(
      `INSERT INTO services (tenant_id, location_id, name, name_en, description, description_en, resource_kind,
                             duration_min, buffer_after_min, price, min_nights, max_nights)
       VALUES ($1, $2, $3, $4, $5, $6, 'room', 1440, 0, $7, $8, $9) RETURNING id`,
      [
        a.tenantId,
        a.locationId,
        t.name,
        t.nameEn,
        t.description || null,
        t.descriptionEn || null,
        t.pricePerNight ? t.pricePerNight[a.currency] : null,
        t.minNights,
        t.maxNights,
      ],
    );
    for (let n = 1; n <= t.count; n++) {
      const room = await tx.query(
        `INSERT INTO resources (tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
         VALUES ($1, $2, 'room', $3, 1, $4, $5) RETURNING id`,
        [a.tenantId, a.locationId, t.count > 1 ? `${t.roomPrefix} ${n}` : t.roomPrefix, t.capacity, order++],
      );
      await tx.query("INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)", [
        svc.rows[0].id,
        room.rows[0].id,
        a.tenantId,
      ]);
    }
  }
}
