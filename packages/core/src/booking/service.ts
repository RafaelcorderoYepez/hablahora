import { DateTime } from "luxon";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import type { CountryCode } from "@hablahora/contracts";
import {
  expireStaleHoldsAt,
  getBusy,
  getExceptions,
  getLocationTimezone,
  getPolicy,
  getResources,
  getRules,
  getService,
  getStayBusy,
  listServices,
  serviceDayRange,
  findVerifiedCustomer,
  upsertVerifiedCustomer,
  type FullPolicy,
  type ServiceRow,
} from "../db/repository.js";
import { isBookingConflict, isExternalBusyConflict, savepoint, withTenant, type Db, type Tx } from "../db/tenant.js";
import { findAvailableSlots, serviceDurationMin } from "../slots.js";
import { recordAskedOptIn, siteOffersWhatsAppReminders } from "../channels/whatsapp-consent.js";
import {
  addDays as addDaysIso,
  findAvailableRooms,
  isCalendarDate,
  MAX_STAY_GUESTS,
  MAX_STAY_NIGHTS,
  stayInstants,
  stayNights,
  type NoStayReason,
  type StayDates,
  type StayQuery,
  type StayResult,
} from "../stays.js";
import type { NoSlotsReason, Slot, SlotQuery } from "../types.js";

/**
 * Lo que identifica la conversación. Lo arma el adaptador del canal
 * (tenant por phone_number_id o por el slug del chat web; cliente por el
 * número que escribe o por la conversación); el LLM nunca lo provee, así
 * no puede leer ni tocar datos ajenos.
 */
export interface ConversationContext {
  tenantId: string;
  locationId: string;
  conversationId?: string;
  channel: "whatsapp" | "voice" | "web" | "staff" | "instagram" | "messenger";
  /** cliente ya asociado a la conversación (en la web, tras save_customer_contact) */
  customerId?: string | null;
  /** teléfono E.164 probado por el canal (WhatsApp): identifica al cliente */
  verifiedPhone?: string;
  /** chat web: email probado con un código; da acceso a las reservas de ese email */
  verifiedEmail?: string | null;
  /** canal "staff": el usuario de la consola que hizo el cambio (queda en booking_events.actor) */
  actorUserId?: string;
}

/**
 * Canales donde el canal no dice quién escribe (no hay teléfono probado): el chat web, Instagram y Messenger. El
 * agente pide el contacto, lo guarda sin verificar (`save_customer_contact`) y la conversación solo ve lo suyo.
 * WhatsApp trae el teléfono probado por el canal; voz y consola no son conversaciones de cliente.
 */
export function capturesContact(channel: ConversationContext["channel"]): boolean {
  return channel === "web" || channel === "instagram" || channel === "messenger";
}

/** Quién opera desde la consola: negocio, sucursal y usuario. */
export interface StaffContext {
  tenantId: string;
  locationId: string;
  userId: string;
}

/** Reserva creada por el negocio (consola). */
export interface ManualBookingInput {
  serviceId: string;
  date: string;
  time: string;
  /** null o ausente: el primer profesional libre que haga el servicio */
  staffId?: string | null;
  customer: { id: string } | { name: string; phone?: string | null; email?: string | null };
  notes?: string | null;
  /** el equipo la pone a propósito fuera del horario (nunca encima de otra reserva) */
  outsideHours?: boolean;
  /** personas (mesas); sin indicar, 1 */
  partySize?: number;
}

export type StaffActionFailure =
  | "not_found"
  | "not_allowed"
  | "slot_unavailable"
  | "slot_taken"
  // el recurso está ocupado en el calendario externo (Google) del negocio
  | "external_busy"
  | "in_past"
  | "staff_not_found"
  | "invalid_customer"
  // alojamiento
  | "min_nights"
  | "max_nights"
  | "invalid_dates"
  | "outside_booking_window"
  | "party_too_large"
  | "closed";

/** Para avisarle al cliente por email (si tiene) en su idioma. */
export interface CustomerNotice {
  email: string | null;
  name: string | null;
  locale: "es" | "en";
  business: string;
}

export type StaffActionResult =
  | { ok: true; booking: BookingView; notice: CustomerNotice }
  | { ok: false; reason: StaffActionFailure };

export interface OfferedSlot {
  date: string; // YYYY-MM-DD local
  time: string; // HH:mm local
  startsAt: string; // ISO UTC
  resourceName: string;
}

/** Un sitio de la empresa tal como se le nombra al cliente (nombre público, no el interno). */
export interface SiteInfo {
  id: string;
  /** nombre interno */
  name: string;
  /** nombre público (si no tiene, el nombre) */
  publicName: string;
  address: string | null;
  timezone: string;
  /** clave pública del chat; null si el sitio no tiene enlace */
  slug: string | null;
}

export interface BookingView {
  id: string;
  status: string;
  serviceName: string;
  date: string;
  time: string;
  partySize: number;
  resourceNames: string[];
  /** el sitio donde es la reserva (nombre público y clave) */
  site: { id: string; name: string; slug: string | null };
  holdExpiresAt?: string;
  /** a nombre de quién es, si no es el cliente que la pidió */
  guestName?: string | null;
  // Alojamiento (servicios de tipo habitación): `date`/`time` son la entrada; en `partySize`, los huéspedes.
  /** fecha local de salida */
  endDate?: string;
  /** hora local de salida */
  endTime?: string;
  nights?: number;
  /** precio por noche congelado al apartar (unidad mínima de la moneda); ausente si no tenía precio */
  unitPrice?: number;
  /** unitPrice x noches, calculado por el servidor */
  totalPrice?: number;
  currency?: string;
}

export type HoldResult = (
  | { ok: true; booking: BookingView }
  | {
      ok: false;
      reason: NoSlotsReason | "slot_unavailable" | "slot_taken" | "customer_contact_required" | "too_many_holds";
      alternatives: OfferedSlot[];
      /** con customer_contact_required: qué datos faltan */
      missing?: ContactField[];
    }
) & { site: SiteInfo };

export type ContactField = "name" | "phone" | "email";

export type SaveContactResult =
  | { ok: true; customerId: string; contact: { name: string | null; phone: string | null; email: string | null }; whatsappReminders?: boolean }
  | { ok: false; reason: "not_available" | "contact_required" | "invalid_phone" | "invalid_email" };

export type ConfirmResult =
  | { ok: true; booking: BookingView }
  | { ok: false; reason: "not_found" | "hold_expired" | "not_a_hold" };

export type CancelResult =
  | { ok: true; booking: BookingView }
  | { ok: false; reason: "not_found" | "already_closed" | "too_late"; cutoffMinutes?: number };

type RescheduleFailure = NoSlotsReason | "slot_unavailable" | "slot_taken";

export type RescheduleResult =
  | { ok: true; booking: BookingView; previousBookingId: string }
  | {
      ok: false;
      reason: RescheduleFailure | "not_found" | "not_reschedulable" | "too_late";
      alternatives: OfferedSlot[];
      cutoffMinutes?: number;
    };

// ---------------------------------------------------------------------
// Alojamiento (modelo "stay")
// ---------------------------------------------------------------------

export interface StayAvailabilityInput {
  /** clave pública de otro sitio de la empresa; sin ella, el sitio de la conversación */
  site?: string;
  serviceId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
}

/** Lo que el agente (o la consola) puede decir: precios y totales los pone el código, nunca el modelo. */
export interface StayAvailability {
  site: SiteInfo;
  timezone: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  checkInTime: string;
  checkOutTime: string;
  /** habitaciones libres, la más ajustada primero */
  options: { roomId: string; name: string; capacity: number }[];
  /** por noche, en la unidad mínima de `currency`; null = sin precio */
  pricePerNight: number | null;
  totalPrice: number | null;
  currency: string;
  reason?: NoStayReason;
  alternatives: StayDates[];
}

export interface StayHoldInput {
  /** clave pública de otro sitio de la empresa; sin ella, el sitio de la conversación */
  site?: string;
  serviceId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  customerName?: string;
  notes?: string;
}

export type StayHoldResult = (
  | { ok: true; booking: BookingView }
  | {
      ok: false;
      reason: NoStayReason | "slot_taken" | "customer_contact_required" | "too_many_holds";
      alternatives: StayDates[];
      missing?: ContactField[];
    }
) & { site: SiteInfo };

export type StayRescheduleResult =
  | { ok: true; booking: BookingView; previousBookingId: string }
  | {
      ok: false;
      reason: NoStayReason | "slot_taken" | "not_found" | "not_reschedulable" | "too_late";
      alternatives: StayDates[];
      cutoffMinutes?: number;
    };

/** Reserva de una habitación creada por el negocio (consola). */
export interface ManualStayInput {
  serviceId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  /** null o ausente: la habitación libre más ajustada */
  roomId?: string | null;
  customer: ManualBookingInput["customer"];
  notes?: string | null;
}

export interface StaffStayAvailability {
  nights: number;
  checkInTime: string;
  checkOutTime: string;
  rooms: { roomId: string; name: string; capacity: number }[];
  pricePerNight: number | null;
  totalPrice: number | null;
  currency: string;
  reason?: NoStayReason;
  alternatives: StayDates[];
}

/** Un tipo de habitación tal como lo ve el agente. */
export interface StayCatalogItem {
  service: ServiceRow;
  /** la mayor capacidad entre sus habitaciones activas (0 si no tiene) */
  maxGuests: number;
  checkInTime: string;
  checkOutTime: string;
}

export class BookingError extends Error {
  constructor(
    public code: "service_not_found" | "location_not_found" | "site_not_found" | "invalid_input",
    message: string,
  ) {
    super(message);
  }
}

/** Formato de `locations.web_chat_slug` (CHECK de la base): lo demás ni llega a la consulta. */
const SITE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AvailabilityInput {
  /** clave pública de otro sitio de la empresa; sin ella, el sitio de la conversación */
  site?: string;
  serviceId: string;
  date: string;
  partySize: number;
  preferredTime?: string;
  preferredResourceId?: string;
  maxResults?: number;
}

export interface ContactInput {
  name?: string;
  phone?: string;
  email?: string;
  /** el cliente dijo "sí" a recibir recordatorios por WhatsApp (solo cuenta si el sitio los ofrece y hay teléfono) */
  whatsappReminders?: boolean;
}

export interface HoldInput {
  /** clave pública de otro sitio de la empresa; sin ella, el sitio de la conversación */
  site?: string;
  serviceId: string;
  date: string;
  time: string;
  partySize: number;
  customerName?: string;
  notes?: string;
  preferredResourceId?: string;
}

/** Algo que hizo el cliente con una reserva firme; lo que hace el equipo desde la consola no se avisa. */
export interface BookingChange {
  tenantId: string;
  bookingId: string;
  /** "requested": quedó pendiente de que el negocio la confirme */
  kind: "confirmed" | "requested" | "rescheduled" | "cancelled";
  /** al mover: la reserva anterior */
  previousBookingId?: string;
}

export class BookingService {
  constructor(
    private db: Db,
    private clock: () => Date = () => new Date(),
    private onChange?: (change: BookingChange) => void | Promise<void>,
  ) {}

  /** Después de la transacción. Si el aviso falla, la reserva ya quedó hecha y la herramienta debe decirlo. */
  private async changed(change: BookingChange): Promise<void> {
    try {
      await this.onChange?.(change);
    } catch (err) {
      console.warn("[reservas] no se pudo avisar del cambio", err);
    }
  }

  /**
   * El sitio con el que trabaja una operación del cliente. Sin clave, el de la conversación. Con clave
   * (la pública del chat), solo uno de los sitios de la misma empresa (RLS) y con el chat habilitado.
   * Clave mal formada, desconocida, de otra empresa o de un sitio con el chat apagado: el mismo error y
   * el mismo mensaje, para no revelar si la clave existe en otra empresa.
   */
  async resolveSite(tx: Tx, ctx: ConversationContext, slug?: string | null): Promise<SiteInfo> {
    const notFound = () => new BookingError("site_not_found", "Sitio no encontrado");
    const hasSlug = slug !== undefined && slug !== null && slug !== "";
    if (hasSlug && (typeof slug !== "string" || slug.length > 80 || !SITE_SLUG.test(slug))) throw notFound();
    const { rows } = hasSlug
      ? await tx.query(
          `SELECT id, name, public_name, address, timezone, web_chat_slug FROM locations
            WHERE web_chat_slug = $1 AND chat_enabled AND tenant_id = $2`,
          [slug, ctx.tenantId],
        )
      : await tx.query(
          `SELECT id, name, public_name, address, timezone, web_chat_slug FROM locations
            WHERE id = $1 AND tenant_id = $2`,
          [ctx.locationId, ctx.tenantId],
        );
    const r = rows[0];
    if (!r) throw hasSlug ? notFound() : new BookingError("location_not_found", "Sucursal no encontrada");
    return {
      id: r.id,
      name: r.name,
      publicName: r.public_name ?? r.name,
      address: r.address ?? null,
      timezone: r.timezone,
      slug: r.web_chat_slug ?? null,
    };
  }

  /** El sitio (el de la conversación o el de la clave pública) para nombrarlo en una respuesta. */
  async getSite(ctx: ConversationContext, slug?: string | null): Promise<SiteInfo> {
    return withTenant(this.db, ctx.tenantId, (tx) => this.resolveSite(tx, ctx, slug));
  }

  /** El contexto de la conversación trabajando en otro sitio (la conversación no cambia). */
  private async siteContext(tx: Tx, ctx: ConversationContext, slug?: string | null) {
    const site = await this.resolveSite(tx, ctx, slug);
    return { site, sctx: { ...ctx, locationId: site.id } as ConversationContext };
  }

  async listServices(ctx: ConversationContext, siteSlug?: string): Promise<ServiceRow[]> {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const { sctx } = await this.siteContext(tx, ctx, siteSlug);
      return listServices(tx, sctx.locationId);
    });
  }

  /**
   * Quiénes atienden cada servicio (solo servicios con profesionales): nombres de los profesionales activos del sitio.
   * Son los mismos nombres que `checkAvailability` ya entrega ("con Carla"), así que listarlos antes no revela nada nuevo.
   * Mesas y habitaciones no se listan: "Mesa 3" no es información para el cliente.
   */
  async listServiceTeam(ctx: ConversationContext, siteSlug?: string): Promise<Map<string, string[]>> {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const { sctx } = await this.siteContext(tx, ctx, siteSlug);
      const [services, resources] = await Promise.all([listServices(tx, sctx.locationId), getResources(tx, sctx.locationId)]);
      const staff = resources
        .filter((r) => r.kind === "staff" && r.isActive)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name));
      const team = new Map<string, string[]>();
      for (const s of services) {
        if (s.resourceKind !== "staff") continue;
        const names = staff.filter((r) => s.resourceIds.includes(r.id)).map((r) => r.name);
        if (names.length) team.set(s.id, names.slice(0, 20));
      }
      return team;
    });
  }

  /**
   * Catálogo de habitaciones para el agente: cada tipo con su capacidad máxima (la mayor entre sus
   * habitaciones activas) y las horas de entrada y salida de su política. Solo tipos de habitación.
   */
  async listStayCatalog(ctx0: ConversationContext, siteSlug?: string): Promise<StayCatalogItem[]> {
    return withTenant(this.db, ctx0.tenantId, async (tx) => {
      const { sctx: ctx } = await this.siteContext(tx, ctx0, siteSlug);
      const services = (await listServices(tx, ctx.locationId)).filter((s) => s.resourceKind === "room");
      const resources = await getResources(tx, ctx.locationId);
      const items: StayCatalogItem[] = [];
      for (const service of services) {
        const policy = await getPolicy(tx, ctx.locationId, service.id);
        const caps = resources.filter((r) => r.isActive && service.resourceIds.includes(r.id)).map((r) => r.capacityMax);
        items.push({
          service,
          maxGuests: caps.length ? Math.max(...caps) : 0,
          checkInTime: policy.checkInTime,
          checkOutTime: policy.checkOutTime,
        });
      }
      return items;
    });
  }

  async checkAvailability(ctx: ConversationContext, input: AvailabilityInput) {
    validateDate(input.date);
    if (input.preferredTime) validateTime(input.preferredTime);
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const { site, sctx } = await this.siteContext(tx, ctx, input.site);
      const loaded = await this.load(tx, sctx.locationId, input.serviceId, input.date, now, { lockPacing: true });
      const result = findAvailableSlots({
        ...loaded.query,
        partySize: input.partySize,
        preferredTime: input.preferredTime,
        preferredResourceId: input.preferredResourceId,
        maxResults: input.maxResults ?? 4,
      });
      return {
        site,
        timezone: loaded.query.timezone,
        slots: result.slots.map((s) => offer(s, loaded)),
        reason: result.reason,
        workingDays: result.workingDays,
      };
    });
  }

  /**
   * Reserva temporal mientras el cliente confirma en el chat.
   * Revalida el horario dentro de la transacción y, si otro cliente ganó
   * el recurso en el intervalo, prueba con el siguiente recurso libre.
   */
  async holdSlot(ctx: ConversationContext, input: HoldInput): Promise<HoldResult> {
    validateDate(input.date);
    validateTime(input.time);
    return withTenant<HoldResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const { site, sctx } = await this.siteContext(tx, ctx, input.site);
      await expireStaleHoldsAt(tx, now);
      const customerId = await resolveCustomer(tx, ctx, { create: true, name: input.customerName });
      if (!customerId) {
        return { ok: false, reason: "customer_contact_required", alternatives: [], missing: ["name", "phone", "email"], site };
      }
      // en la web se reserva con nombre, teléfono y email; en Instagram y Messenger, con nombre y teléfono o email;
      // en WhatsApp el teléfono lo da el canal y falta, a lo más, el nombre (llega en `customerName`)
      if (needsContact(ctx.channel)) {
        const missing = await missingContact(tx, customerId, ctx.channel);
        if (missing.length) return { ok: false, reason: "customer_contact_required", alternatives: [], missing, site };
      }

      // Una conversación puede apartar varias horas a la vez (p. ej. una para cada persona): los
      // apartados anteriores no se sueltan (vencen solos o el agente los cancela si el cliente
      // cambia de idea). Con un tope, para que nadie bloquee la agenda apartando todo. El tope es de la
      // conversación, no del sitio: cuenta los apartados de todos los sitios.
      if (ctx.conversationId && (await liveConversationHolds(tx, ctx.conversationId, now)) >= MAX_HOLDS_PER_CONVERSATION) {
        return { ok: false, reason: "too_many_holds", alternatives: [], site };
      }
      // el nombre pedido, si es de otra persona, queda en la reserva (no renombra al cliente)
      const guestName = await guestNameFor(tx, customerId, input.customerName);

      const loaded = await this.load(tx, sctx.locationId, input.serviceId, input.date, now, { lockPacing: true });
      const tz = loaded.query.timezone;
      const target = DateTime.fromISO(`${input.date}T${input.time}`, { zone: tz }).toMillis();
      const baseQuery: SlotQuery = {
        ...loaded.query,
        partySize: input.partySize,
        preferredResourceId: input.preferredResourceId,
      };

      const result = findAvailableSlots(baseQuery);
      const slot = result.slots.find((s) => s.start.getTime() === target);
      if (!slot) {
        return {
          ok: false,
          reason: result.reason ?? "slot_unavailable",
          alternatives: nearest(result.slots, target, 3).map((s) => offer(s, loaded)),
          site,
        };
      }

      const expiresAt = new Date(now.getTime() + loaded.policy.holdTtlSec * 1000);
      for (const resourceId of slot.candidateResourceIds) {
        try {
          const bookingId = await savepoint(tx, () =>
            insertHold(tx, {
              ctx: sctx,
              customerId,
              serviceId: input.serviceId,
              slot,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: input.partySize,
              notes: input.notes,
              guestName,
              expiresAt,
            }),
          );
          return {
            ok: true,
            site,
            booking: {
              id: bookingId,
              status: "hold",
              serviceName: loaded.service.name,
              date: input.date,
              time: slot.localTime,
              partySize: input.partySize,
              resourceNames: [loaded.resourceNames.get(resourceId)!],
              site: { id: site.id, name: site.publicName, slug: site.slug },
              holdExpiresAt: expiresAt.toISOString(),
              guestName,
            },
          };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          // otro cliente tomó este recurso en el intervalo: probar el siguiente
        }
      }

      // todos los recursos se ocuparon mientras tanto: recalcular con datos frescos
      const fresh = findAvailableSlots({
        ...baseQuery,
        busy: await getBusy(tx, sctx.locationId, serviceDayRange(input.date, tz), now),
      });
      return {
        ok: false,
        reason: "slot_taken",
        alternatives: nearest(fresh.slots, target, 3).map((s) => offer(s, loaded)),
        site,
      };
    });
  }

  async confirmBooking(ctx: ConversationContext, bookingId: string): Promise<ConfirmResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    const result = await withTenant<ConfirmResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const b = await lockOwnBooking(tx, bookingId, await ownedCustomerIds(tx, ctx));
      if (!b) return { ok: false, reason: "not_found" };
      if (b.status !== "hold") return { ok: false, reason: "not_a_hold" };
      if (b.hold_expires_at < now) {
        await setStatus(tx, ctx, b.id, "expired", now);
        return { ok: false, reason: "hold_expired" };
      }
      const policy = await getPolicy(tx, b.location_id, b.service_id);
      const status = policy.autoConfirm ? "confirmed" : "pending";
      await tx.query(
        "UPDATE bookings SET status = $2, hold_expires_at = NULL, updated_at = $3 WHERE id = $1",
        [b.id, status, now],
      );
      await logEvent(tx, ctx, b.id, status === "confirmed" ? "confirmed" : "requested");
      return { ok: true, booking: await this.view(tx, b.id) };
    });
    if (result.ok) {
      await this.changed({
        tenantId: ctx.tenantId,
        bookingId: result.booking.id,
        kind: result.booking.status === "confirmed" ? "confirmed" : "requested",
      });
    }
    return result;
  }

  async cancelBooking(ctx: ConversationContext, bookingId: string): Promise<CancelResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    let wasFirm = false; // soltar un apartado que nunca se confirmó no le interesa al negocio
    const result = await withTenant<CancelResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const b = await lockOwnBooking(tx, bookingId, await ownedCustomerIds(tx, ctx));
      if (!b) return { ok: false, reason: "not_found" };
      if (!["hold", "pending", "confirmed"].includes(b.status)) {
        return { ok: false, reason: "already_closed" };
      }
      if (b.status !== "hold") {
        const policy = await getPolicy(tx, b.location_id, b.service_id);
        const cutoff = b.starts_at.getTime() - policy.cancelCutoffMin * 60_000;
        if (now.getTime() > cutoff) {
          return { ok: false, reason: "too_late", cutoffMinutes: policy.cancelCutoffMin };
        }
      }
      wasFirm = b.status !== "hold";
      await setStatus(tx, ctx, b.id, "cancelled", now);
      return { ok: true, booking: await this.view(tx, b.id) };
    });
    if (result.ok && wasFirm) await this.changed({ tenantId: ctx.tenantId, bookingId: result.booking.id, kind: "cancelled" });
    return result;
  }

  /**
   * Mueve una reserva confirmada o pendiente a otro horario, de forma atómica:
   * o queda la nueva y se cancela la anterior, o no cambia nada.
   * El agente debe haber acordado el nuevo horario con el cliente antes de llamarlo.
   */
  async rescheduleBooking(
    ctx: ConversationContext,
    bookingId: string,
    input: { date: string; time: string; partySize?: number },
  ): Promise<RescheduleResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found", alternatives: [] };
    validateDate(input.date);
    validateTime(input.time);
    const result = await withTenant<RescheduleResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const old = await lockOwnBooking(tx, bookingId, await ownedCustomerIds(tx, ctx));
      if (!old) return { ok: false, reason: "not_found", alternatives: [] };
      // la nueva reserva queda en el sitio de la anterior, aunque la conversación sea de otro sitio
      const rctx: ConversationContext = { ...ctx, locationId: old.location_id };
      if (!["pending", "confirmed"].includes(old.status)) {
        return { ok: false, reason: "not_reschedulable", alternatives: [] };
      }
      const policy = await getPolicy(tx, old.location_id, old.service_id);
      if (now.getTime() > old.starts_at.getTime() - policy.cancelCutoffMin * 60_000) {
        return { ok: false, reason: "too_late", alternatives: [], cutoffMinutes: policy.cancelCutoffMin };
      }
      await expireStaleHoldsAt(tx, now);

      const partySize: number = input.partySize ?? old.party_size;
      // se libera la mesa actual para que el nuevo horario pueda solaparse con el viejo
      await tx.query("SAVEPOINT reschedule");
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [old.id]);

      const loaded = await this.load(tx, old.location_id, old.service_id, input.date, now, { lockPacing: true });
      const target = DateTime.fromISO(`${input.date}T${input.time}`, { zone: loaded.query.timezone }).toMillis();
      const result = findAvailableSlots({ ...loaded.query, partySize });
      const slot = result.slots.find((s) => s.start.getTime() === target);

      const giveUp = async (reason: RescheduleFailure) => {
        await tx.query("ROLLBACK TO SAVEPOINT reschedule"); // la reserva original queda intacta
        return {
          ok: false as const,
          reason,
          alternatives: nearest(result.slots, target, 3).map((s) => offer(s, loaded)),
        };
      };
      if (!slot) return giveUp(result.reason ?? "slot_unavailable");

      for (const resourceId of slot.candidateResourceIds) {
        try {
          const newId = await savepoint(tx, async () => {
            const id = await insertHold(tx, {
              ctx: rctx,
              customerId: old.customer_id,
              serviceId: old.service_id,
              slot,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize,
              notes: old.notes ?? undefined,
              guestName: old.guest_name,
              expiresAt: now,
            });
            await tx.query(
              "UPDATE bookings SET status = $2, hold_expires_at = NULL, external_ref = $3 WHERE id = $1",
              [id, old.status, old.external_ref],
            );
            return id;
          });
          await tx.query("UPDATE bookings SET status = 'cancelled', updated_at = $2 WHERE id = $1", [old.id, now]);
          await logEvent(tx, ctx, old.id, "rescheduled", { new_booking_id: newId });
          await logEvent(tx, ctx, newId, "rescheduled_from", { old_booking_id: old.id });
          return { ok: true, booking: await this.view(tx, newId), previousBookingId: old.id };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
        }
      }
      return giveUp("slot_taken");
    });
    if (result.ok) {
      await this.changed({
        tenantId: ctx.tenantId,
        bookingId: result.booking.id,
        kind: "rescheduled",
        previousBookingId: result.previousBookingId,
      });
    }
    return result;
  }

  /** Las reservas vigentes del cliente en todos los sitios de la empresa (cada una trae su sitio). */
  async listMyBookings(ctx: ConversationContext): Promise<BookingView[]> {
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const customerIds = await ownedCustomerIds(tx, ctx);
      if (!customerIds.length) return [];
      const { rows } = await tx.query(
        `SELECT b.id FROM bookings b
          WHERE b.customer_id = ANY($1) AND b.ends_at >= $2
            AND (b.status IN ('pending','confirmed')
                 OR (b.status = 'hold' AND b.hold_expires_at >= $2))
          ORDER BY b.starts_at`,
        [customerIds, now],
      );
      const out: BookingView[] = [];
      for (const r of rows) out.push(await this.view(tx, r.id));
      return out;
    });
  }

  /**
   * Guarda el contacto que el cliente escribió en el chat (web, Instagram, Messenger) y lo asocia a la
   * conversación. Queda sin verificar: no se fusiona con otros clientes, así que
   * desde esta conversación solo se ven las reservas hechas en ella.
   */
  async saveCustomerContact(ctx: ConversationContext, input: ContactInput): Promise<SaveContactResult> {
    if (!capturesContact(ctx.channel) || !ctx.conversationId) return { ok: false, reason: "not_available" };

    return withTenant(this.db, ctx.tenantId, async (tx) => {
      // un teléfono sin prefijo se completa con el del país del negocio
      const phone = input.phone?.trim() ? normalizePhone(input.phone, await tenantCountry(tx, ctx.tenantId)) : null;
      if (input.phone?.trim() && !phone) return { ok: false, reason: "invalid_phone" };
      const email = input.email?.trim() ? normalizeEmail(input.email) : null;
      if (input.email?.trim() && !email) return { ok: false, reason: "invalid_email" };
      const name = input.name?.trim() || null;

      let row;
      if (ctx.customerId) {
        ({ rows: [row] } = await tx.query(
          `UPDATE customers
              SET phone_e164 = coalesce($2, phone_e164), email = coalesce($3, email), name = coalesce($4, name)
            WHERE id = $1
            RETURNING id, name, phone_e164, email`,
          [ctx.customerId, phone, email, name],
        ));
      } else {
        if (!phone && !email) return { ok: false, reason: "contact_required" };
        ({ rows: [row] } = await tx.query(
          `INSERT INTO customers (tenant_id, phone_e164, email, name)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, phone_e164, email`,
          [ctx.tenantId, phone, email, name],
        ));
        await tx.query("UPDATE conversations SET customer_id = $2 WHERE id = $1", [ctx.conversationId, row.id]);
      }
      // Recordatorios por WhatsApp: solo con un "sí" explícito, con teléfono y si el sitio los ofrece (el servidor lo comprueba)
      let whatsappReminders = false;
      if (input.whatsappReminders === true && row.phone_e164 && (await siteOffersWhatsAppReminders(tx, ctx.locationId))) {
        whatsappReminders = await recordAskedOptIn(tx, row.id, this.clock());
      }
      return {
        ok: true,
        customerId: row.id,
        contact: { name: row.name, phone: row.phone_e164, email: row.email },
        ...(whatsappReminders ? { whatsappReminders } : {}),
      };
    });
  }

  // -------------------------------------------------------------------
  // Acciones del equipo (consola). Sin los límites del cliente (anticipación,
  // plazo para cancelar), pero la doble reserva sigue siendo imposible.
  // -------------------------------------------------------------------

  /** Reserva creada por el negocio: queda confirmada. */
  async staffCreateBooking(s: StaffContext, input: ManualBookingInput): Promise<StaffActionResult> {
    validateDate(input.date);
    validateTime(input.time);
    const ctx = staffCtx(s);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      await expireStaleHoldsAt(tx, now);
      const customerId = await staffCustomer(tx, s.tenantId, input.customer);
      if (!customerId) return { ok: false, reason: "invalid_customer" };

      const loaded = await this.load(tx, s.locationId, input.serviceId, input.date, now, { lockPacing: !input.outsideHours });
      const placed = this.placeForStaff(loaded, { ...input, partySize: input.partySize ?? 1 }, now);
      if (!placed.ok) return placed;

      const lost = new ConflictTally();
      for (const resourceId of placed.candidates) {
        try {
          const id = await savepoint(tx, async () => {
            const bookingId = await insertHold(tx, {
              ctx,
              customerId,
              serviceId: input.serviceId,
              slot: placed.slot,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: input.partySize ?? 1,
              notes: input.notes ?? undefined,
              expiresAt: now,
            });
            await tx.query("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL WHERE id = $1", [bookingId]);
            await logEvent(tx, ctx, bookingId, "confirmed", { outside_hours: !!input.outsideHours });
            return bookingId;
          });
          return { ok: true, booking: await this.view(tx, id), notice: await customerNotice(tx, id) };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          lost.add(err);
        }
      }
      return { ok: false, reason: lost.reason() };
    });
  }

  /** Confirma una reserva pendiente (o un apartado vigente). */
  async staffConfirm(s: StaffContext, bookingId: string): Promise<StaffActionResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    const ctx = staffCtx(s);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      const b = await lockForStaff(tx, bookingId);
      if (!b) return { ok: false, reason: "not_found" };
      const liveHold = b.status === "hold" && b.hold_expires_at >= now;
      if (b.status !== "pending" && !liveHold) return { ok: false, reason: "not_allowed" };
      await tx.query("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL, updated_at = $2 WHERE id = $1", [
        b.id,
        now,
      ]);
      await logEvent(tx, ctx, b.id, "confirmed");
      return { ok: true, booking: await this.view(tx, b.id), notice: await customerNotice(tx, b.id) };
    });
  }

  /** Cancela aunque haya pasado el plazo del cliente. */
  async staffCancel(s: StaffContext, bookingId: string, reason?: string | null): Promise<StaffActionResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    const ctx = staffCtx(s);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      const b = await lockForStaff(tx, bookingId);
      if (!b) return { ok: false, reason: "not_found" };
      if (!["hold", "pending", "confirmed"].includes(b.status)) return { ok: false, reason: "not_allowed" };
      await tx.query("UPDATE bookings SET status = 'cancelled', updated_at = $2 WHERE id = $1", [b.id, now]);
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [b.id]);
      await logEvent(tx, ctx, b.id, "cancelled", reason ? { reason } : {});
      return { ok: true, booking: await this.view(tx, b.id), notice: await customerNotice(tx, b.id) };
    });
  }

  /** Atendida o no vino: solo desde la hora de inicio. */
  async staffSetStatus(s: StaffContext, bookingId: string, status: "completed" | "no_show"): Promise<StaffActionResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    const ctx = staffCtx(s);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      const b = await lockForStaff(tx, bookingId);
      if (!b) return { ok: false, reason: "not_found" };
      if (!["pending", "confirmed", "completed", "no_show"].includes(b.status) || b.starts_at > now) {
        return { ok: false, reason: "not_allowed" };
      }
      // una estadía se da por atendida cuando termina (la salida), no cuando empieza
      if (status === "completed" && b.ends_at > now && (await isStay(tx, b.service_id))) {
        return { ok: false, reason: "not_allowed" };
      }
      await tx.query("UPDATE bookings SET status = $2, updated_at = $3 WHERE id = $1", [b.id, status, now]);
      await logEvent(tx, ctx, b.id, status);
      return { ok: true, booking: await this.view(tx, b.id), notice: await customerNotice(tx, b.id) };
    });
  }

  /**
   * Mueve una reserva a otro horario y/o profesional, en un solo paso:
   * o queda la nueva y se cancela la anterior, o no cambia nada.
   */
  async staffReschedule(
    s: StaffContext,
    bookingId: string,
    input: { date: string; time: string; staffId?: string | null; outsideHours?: boolean; partySize?: number },
  ): Promise<StaffActionResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    validateDate(input.date);
    validateTime(input.time);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      const old = await lockForStaff(tx, bookingId);
      if (!old) return { ok: false, reason: "not_found" };
      // se mueve dentro de su sitio, sea cual sea el que la consola tenga elegido
      const ctx = staffCtx({ ...s, locationId: old.location_id });
      if (!["pending", "confirmed"].includes(old.status)) return { ok: false, reason: "not_allowed" };
      await expireStaleHoldsAt(tx, now);

      // se libera el horario actual para que el nuevo pueda solaparse con el viejo
      await tx.query("SAVEPOINT staff_move");
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [old.id]);
      const giveUp = async (reason: StaffActionFailure) => {
        await tx.query("ROLLBACK TO SAVEPOINT staff_move"); // la reserva original queda intacta
        return { ok: false as const, reason };
      };
      const loaded = await this.load(tx, old.location_id, old.service_id, input.date, now, { lockPacing: !input.outsideHours });
      // el grupo de la reserva manda en la duración y la capacidad, salvo que se cambie a propósito
      const partySize: number = input.partySize ?? old.party_size;
      const placed = this.placeForStaff(loaded, { ...input, partySize }, now);
      if (!placed.ok) return giveUp(placed.reason);

      const lost = new ConflictTally();
      for (const resourceId of placed.candidates) {
        try {
          const newId = await savepoint(tx, async () => {
            const id = await insertHold(tx, {
              ctx,
              customerId: old.customer_id,
              serviceId: old.service_id,
              slot: placed.slot,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize,
              notes: old.notes ?? undefined,
              guestName: old.guest_name,
              expiresAt: now,
            });
            await tx.query(
              "UPDATE bookings SET status = $2, hold_expires_at = NULL, external_ref = $3, conversation_id = $4 WHERE id = $1",
              [id, old.status, old.external_ref, old.conversation_id],
            );
            return id;
          });
          await tx.query("UPDATE bookings SET status = 'cancelled', updated_at = $2 WHERE id = $1", [old.id, now]);
          await logEvent(tx, ctx, old.id, "rescheduled", { new_booking_id: newId });
          await logEvent(tx, ctx, newId, "rescheduled_from", { old_booking_id: old.id, outside_hours: !!input.outsideHours });
          return { ok: true, booking: await this.view(tx, newId), notice: await customerNotice(tx, newId) };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          lost.add(err);
        }
      }
      return giveUp(lost.reason());
    });
  }

  /**
   * Horarios libres para el equipo (sin anticipación mínima ni límite de días).
   * Al mover una reserva, su propio horario cuenta como libre.
   */
  async staffAvailability(
    s: StaffContext,
    input: { serviceId: string; date: string; staffId?: string | null; excludeBookingId?: string | null; partySize?: number },
  ): Promise<{ times: { time: string; staffIds: string[] }[] }> {
    validateDate(input.date);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      await tx.query("SAVEPOINT staff_availability");
      try {
        if (input.excludeBookingId && UUID.test(input.excludeBookingId)) {
          await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1 AND tenant_id = $2", [
            input.excludeBookingId,
            s.tenantId,
          ]);
        }
        const loaded = await this.load(tx, s.locationId, input.serviceId, input.date, now);
        const result = findAvailableSlots({
          ...loaded.query,
          partySize: input.partySize ?? 1,
          policy: { ...loaded.query.policy, minLeadTimeMin: 0, maxAdvanceDays: 3650 },
        });
        const times = result.slots
          .map((x) => ({ time: x.localTime, staffIds: x.candidateResourceIds }))
          .filter((x) => !input.staffId || x.staffIds.includes(input.staffId));
        return { times };
      } finally {
        await tx.query("ROLLBACK TO SAVEPOINT staff_availability"); // solo se leyó
      }
    });
  }

  /**
   * Dónde cabe una reserva del equipo: dentro del horario (sin anticipación
   * mínima ni límite de días) o, si lo marcó, fuera de horario. Nunca en el pasado.
   */
  private placeForStaff(
    loaded: Awaited<ReturnType<BookingService["load"]>>,
    input: { date: string; time: string; staffId?: string | null; outsideHours?: boolean; partySize: number },
    now: Date,
  ): { ok: true; slot: Slot; candidates: string[] } | { ok: false; reason: StaffActionFailure } {
    const tz = loaded.query.timezone;
    const target = DateTime.fromISO(`${input.date}T${input.time}`, { zone: tz }).toMillis();
    if (target < now.getTime()) return { ok: false, reason: "in_past" };
    const doers = loaded.query.resources.filter((r) => r.isActive && loaded.service.resourceIds.includes(r.id));
    if (input.staffId && !doers.some((r) => r.id === input.staffId)) return { ok: false, reason: "staff_not_found" };
    // las mesas deben tener capacidad para el grupo (un profesional siempre atiende a 1 persona)
    const fits = doers.filter((r) => input.partySize >= r.capacityMin && input.partySize <= r.capacityMax);

    if (input.outsideHours) {
      const end = target + serviceDurationMin(loaded.service, input.partySize) * 60_000;
      const candidates = fits.filter((r) => !input.staffId || r.id === input.staffId).map((r) => r.id);
      if (!candidates.length) return { ok: false, reason: input.staffId || doers.length ? "slot_unavailable" : "staff_not_found" };
      const slot: Slot = {
        start: new Date(target),
        end: new Date(end),
        localTime: input.time,
        resourceId: candidates[0],
        candidateResourceIds: candidates,
      };
      return { ok: true, slot, candidates };
    }

    const result = findAvailableSlots({
      ...loaded.query,
      partySize: input.partySize,
      preferredResourceId: input.staffId ?? undefined,
      // el equipo puede reservar para ya mismo y para cuando quiera
      policy: { ...loaded.query.policy, minLeadTimeMin: 0, maxAdvanceDays: 3650 },
    });
    const slot = result.slots.find(
      (x) => x.start.getTime() === target && (!input.staffId || x.candidateResourceIds.includes(input.staffId)),
    );
    if (!slot) return { ok: false, reason: "slot_unavailable" };
    return { ok: true, slot, candidates: input.staffId ? [input.staffId] : slot.candidateResourceIds };
  }

  // -------------------------------------------------------------------
  // Alojamiento: habitaciones por noche. Mismo motor de reservas (hold →
  // confirmar, EXCLUDE por habitación), pero la unidad son las fechas de
  // entrada y salida, no una hora del día.
  // -------------------------------------------------------------------

  /** Disponibilidad para el cliente, con precio y total calculados por el código. */
  async checkStayAvailability(ctx: ConversationContext, input: StayAvailabilityInput): Promise<StayAvailability> {
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    return withTenant(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const { site, sctx } = await this.siteContext(tx, ctx, input.site);
      const loaded = await this.loadStay(tx, sctx.locationId, input.serviceId, input.checkIn, input.checkOut, now);
      const result = findAvailableRooms({ ...loaded.query, checkIn: input.checkIn, checkOut: input.checkOut, guests: input.guests });
      return { ...this.stayAvailability(loaded, input, result), site };
    });
  }

  /**
   * Aparta una habitación mientras el cliente confirma. Revalida dentro de la transacción y, si otro
   * cliente ganó la habitación, prueba con la siguiente libre (la EXCLUDE manda).
   */
  async holdStay(ctx: ConversationContext, input: StayHoldInput): Promise<StayHoldResult> {
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    return withTenant<StayHoldResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const { site, sctx } = await this.siteContext(tx, ctx, input.site);
      await expireStaleHoldsAt(tx, now);
      const customerId = await resolveCustomer(tx, ctx, { create: true, name: input.customerName });
      if (!customerId) {
        return { ok: false, reason: "customer_contact_required", alternatives: [], missing: ["name", "phone", "email"], site };
      }
      if (needsContact(ctx.channel)) {
        const missing = await missingContact(tx, customerId, ctx.channel);
        if (missing.length) return { ok: false, reason: "customer_contact_required", alternatives: [], missing, site };
      }
      // el tope es de la conversación: cuenta los apartados de todos los sitios
      if (ctx.conversationId && (await liveConversationHolds(tx, ctx.conversationId, now)) >= MAX_HOLDS_PER_CONVERSATION) {
        return { ok: false, reason: "too_many_holds", alternatives: [], site };
      }
      const guestName = await guestNameFor(tx, customerId, input.customerName);

      const loaded = await this.loadStay(tx, sctx.locationId, input.serviceId, input.checkIn, input.checkOut, now, { lock: true });
      const baseQuery: StayQuery = { ...loaded.query, checkIn: input.checkIn, checkOut: input.checkOut, guests: input.guests };
      const result = findAvailableRooms(baseQuery);
      if (!result.stay) return { ok: false, reason: result.reason ?? "fully_booked", alternatives: result.alternatives, site };

      const expiresAt = new Date(now.getTime() + loaded.policy.holdTtlSec * 1000);
      for (const resourceId of result.stay.candidateResourceIds) {
        try {
          const bookingId = await savepoint(tx, () =>
            insertHold(tx, {
              ctx: sctx,
              customerId,
              serviceId: input.serviceId,
              slot: result.stay!,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: input.guests,
              notes: input.notes,
              guestName,
              expiresAt,
              nights: result.stay!.nights,
              unitPrice: loaded.service.price,
            }),
          );
          return { ok: true, booking: await this.view(tx, bookingId), site };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          // otro cliente tomó esta habitación en esas noches: probar la siguiente
        }
      }
      // todas se ocuparon mientras tanto: recalcular con datos frescos
      const fresh = findAvailableRooms({ ...baseQuery, busy: await getStayBusy(tx, sctx.locationId, loaded.stayRange, now) });
      return { ok: false, reason: "slot_taken", alternatives: fresh.alternatives, site };
    });
  }

  /**
   * Mueve una estadía confirmada o pendiente a otras fechas, de forma atómica (como `rescheduleBooking`).
   * Sigue en el mismo tipo de habitación, así que conserva el precio por noche con que se reservó
   * (un cambio de precio posterior no la toca); las noches se recalculan con las fechas nuevas.
   */
  async rescheduleStay(
    ctx: ConversationContext,
    bookingId: string,
    input: { checkIn: string; checkOut: string; guests?: number },
  ): Promise<StayRescheduleResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found", alternatives: [] };
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    const result = await withTenant<StayRescheduleResult>(this.db, ctx.tenantId, async (tx) => {
      const now = this.clock();
      const old = await lockOwnBooking(tx, bookingId, await ownedCustomerIds(tx, ctx));
      if (!old) return { ok: false, reason: "not_found", alternatives: [] };
      // la nueva reserva queda en el sitio de la anterior, aunque la conversación sea de otro sitio
      const rctx: ConversationContext = { ...ctx, locationId: old.location_id };
      if (!["pending", "confirmed"].includes(old.status) || !(await isStay(tx, old.service_id))) {
        return { ok: false, reason: "not_reschedulable", alternatives: [] };
      }
      const policy = await getPolicy(tx, old.location_id, old.service_id);
      if (now.getTime() > old.starts_at.getTime() - policy.cancelCutoffMin * 60_000) {
        return { ok: false, reason: "too_late", alternatives: [], cutoffMinutes: policy.cancelCutoffMin };
      }
      await expireStaleHoldsAt(tx, now);

      const guests: number = input.guests ?? old.party_size;
      // se libera la habitación actual para que las fechas nuevas puedan solaparse con las viejas
      await tx.query("SAVEPOINT reschedule");
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [old.id]);
      const giveUp = async (reason: NoStayReason | "slot_taken", alternatives: StayDates[]) => {
        await tx.query("ROLLBACK TO SAVEPOINT reschedule"); // la reserva original queda intacta
        return { ok: false as const, reason, alternatives };
      };

      const loaded = await this.loadStay(tx, old.location_id, old.service_id, input.checkIn, input.checkOut, now, { lock: true });
      const baseQuery: StayQuery = { ...loaded.query, checkIn: input.checkIn, checkOut: input.checkOut, guests };
      const found = findAvailableRooms(baseQuery);
      if (!found.stay) return giveUp(found.reason ?? "fully_booked", found.alternatives);

      for (const resourceId of found.stay.candidateResourceIds) {
        try {
          const newId = await savepoint(tx, async () => {
            const id = await insertHold(tx, {
              ctx: rctx,
              customerId: old.customer_id,
              serviceId: old.service_id,
              slot: found.stay!,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: guests,
              notes: old.notes ?? undefined,
              guestName: old.guest_name,
              expiresAt: now,
              nights: found.stay!.nights,
              unitPrice: old.unit_price,
            });
            await tx.query(
              "UPDATE bookings SET status = $2, hold_expires_at = NULL, external_ref = $3 WHERE id = $1",
              [id, old.status, old.external_ref],
            );
            return id;
          });
          await tx.query("UPDATE bookings SET status = 'cancelled', updated_at = $2 WHERE id = $1", [old.id, now]);
          await logEvent(tx, ctx, old.id, "rescheduled", { new_booking_id: newId });
          await logEvent(tx, ctx, newId, "rescheduled_from", { old_booking_id: old.id });
          return { ok: true, booking: await this.view(tx, newId), previousBookingId: old.id };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
        }
      }
      const fresh = findAvailableRooms({ ...baseQuery, busy: await getStayBusy(tx, old.location_id, loaded.stayRange, now) });
      return giveUp("slot_taken", fresh.alternatives);
    });
    if (result.ok) {
      await this.changed({
        tenantId: ctx.tenantId,
        bookingId: result.booking.id,
        kind: "rescheduled",
        previousBookingId: result.previousBookingId,
      });
    }
    return result;
  }

  /** Reserva de una habitación creada por el negocio: queda confirmada. */
  async staffCreateStay(s: StaffContext, input: ManualStayInput): Promise<StaffActionResult> {
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    const ctx = staffCtx(s);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      await expireStaleHoldsAt(tx, now);
      const customerId = await staffCustomer(tx, s.tenantId, input.customer);
      if (!customerId) return { ok: false, reason: "invalid_customer" };

      const loaded = await this.loadStay(tx, s.locationId, input.serviceId, input.checkIn, input.checkOut, now, { lock: true });
      const placed = this.placeStayForStaff(loaded, input, now);
      if (!placed.ok) return placed;

      const lost = new ConflictTally();
      for (const resourceId of placed.candidates) {
        try {
          const id = await savepoint(tx, async () => {
            const bookingId = await insertHold(tx, {
              ctx,
              customerId,
              serviceId: input.serviceId,
              slot: placed.stay,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: input.guests,
              notes: input.notes ?? undefined,
              expiresAt: now,
              nights: placed.stay.nights,
              unitPrice: loaded.service.price,
            });
            await tx.query("UPDATE bookings SET status = 'confirmed', hold_expires_at = NULL WHERE id = $1", [bookingId]);
            await logEvent(tx, ctx, bookingId, "confirmed");
            return bookingId;
          });
          return { ok: true, booking: await this.view(tx, id), notice: await customerNotice(tx, id) };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          lost.add(err);
        }
      }
      return { ok: false, reason: lost.reason() };
    });
  }

  /** Mueve una estadía a otras fechas y/o habitación, en un solo paso (o nada). Conserva el precio por noche original. */
  async staffRescheduleStay(
    s: StaffContext,
    bookingId: string,
    input: { checkIn: string; checkOut: string; roomId?: string | null; guests?: number },
  ): Promise<StaffActionResult> {
    if (!UUID.test(bookingId)) return { ok: false, reason: "not_found" };
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      const old = await lockForStaff(tx, bookingId);
      if (!old) return { ok: false, reason: "not_found" };
      const ctx = staffCtx({ ...s, locationId: old.location_id });
      if (!["pending", "confirmed"].includes(old.status) || !(await isStay(tx, old.service_id))) {
        return { ok: false, reason: "not_allowed" };
      }
      await expireStaleHoldsAt(tx, now);

      await tx.query("SAVEPOINT staff_move");
      await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [old.id]);
      const giveUp = async (reason: StaffActionFailure) => {
        await tx.query("ROLLBACK TO SAVEPOINT staff_move"); // la reserva original queda intacta
        return { ok: false as const, reason };
      };
      const loaded = await this.loadStay(tx, old.location_id, old.service_id, input.checkIn, input.checkOut, now, { lock: true });
      const guests: number = input.guests ?? old.party_size;
      const placed = this.placeStayForStaff(loaded, { ...input, guests }, now);
      if (!placed.ok) return giveUp(placed.reason);

      const lost = new ConflictTally();
      for (const resourceId of placed.candidates) {
        try {
          const newId = await savepoint(tx, async () => {
            const id = await insertHold(tx, {
              ctx,
              customerId: old.customer_id,
              serviceId: old.service_id,
              slot: placed.stay,
              resourceId,
              bufferMin: loaded.service.bufferAfterMin,
              partySize: guests,
              notes: old.notes ?? undefined,
              guestName: old.guest_name,
              expiresAt: now,
              nights: placed.stay.nights,
              unitPrice: old.unit_price,
            });
            await tx.query(
              "UPDATE bookings SET status = $2, hold_expires_at = NULL, external_ref = $3, conversation_id = $4 WHERE id = $1",
              [id, old.status, old.external_ref, old.conversation_id],
            );
            return id;
          });
          await tx.query("UPDATE bookings SET status = 'cancelled', updated_at = $2 WHERE id = $1", [old.id, now]);
          await logEvent(tx, ctx, old.id, "rescheduled", { new_booking_id: newId });
          await logEvent(tx, ctx, newId, "rescheduled_from", { old_booking_id: old.id });
          return { ok: true, booking: await this.view(tx, newId), notice: await customerNotice(tx, newId) };
        } catch (err) {
          if (!isBookingConflict(err)) throw err;
          lost.add(err);
        }
      }
      return giveUp(lost.reason());
    });
  }

  /**
   * Habitaciones libres para el equipo (sin anticipación mínima ni límite de días). Con `roomId` se
   * mira una habitación concreta; con `excludeBookingId`, las noches de esa reserva cuentan como libres.
   */
  async staffStayAvailability(
    s: StaffContext,
    input: {
      serviceId: string;
      checkIn: string;
      checkOut: string;
      guests?: number;
      roomId?: string | null;
      excludeBookingId?: string | null;
    },
  ): Promise<StaffStayAvailability> {
    validateStayInput(input.checkIn, input.checkOut, input.guests);
    return withTenant(this.db, s.tenantId, async (tx) => {
      const now = this.clock();
      await tx.query("SAVEPOINT staff_stay_availability");
      try {
        if (input.excludeBookingId && UUID.test(input.excludeBookingId)) {
          await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1 AND tenant_id = $2", [
            input.excludeBookingId,
            s.tenantId,
          ]);
        }
        const loaded = await this.loadStay(tx, s.locationId, input.serviceId, input.checkIn, input.checkOut, now);
        const result = findAvailableRooms({
          ...loaded.query,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          guests: input.guests ?? 1,
          now: startOfLocalToday(now, loaded.query.timezone),
          policy: { ...loaded.query.policy, minLeadTimeMin: 0, maxAdvanceDays: 3650 },
        });
        const view = this.stayAvailability(loaded, input, result);
        return {
          nights: view.nights,
          checkInTime: view.checkInTime,
          checkOutTime: view.checkOutTime,
          rooms: view.options.filter((o) => !input.roomId || o.roomId === input.roomId),
          pricePerNight: view.pricePerNight,
          totalPrice: view.totalPrice,
          currency: view.currency,
          reason: view.reason,
          alternatives: view.alternatives,
        };
      } finally {
        await tx.query("ROLLBACK TO SAVEPOINT staff_stay_availability"); // solo se leyó
      }
    });
  }

  /**
   * Dónde cabe una estadía del equipo: sin anticipación mínima ni límite de días, pero nunca con la
   * entrada en un día ya pasado (la de hoy sí, aunque la hora de entrada ya haya pasado).
   */
  private placeStayForStaff(
    loaded: Awaited<ReturnType<BookingService["loadStay"]>>,
    input: { checkIn: string; checkOut: string; guests: number; roomId?: string | null },
    now: Date,
  ): { ok: true; stay: NonNullable<StayResult["stay"]>; candidates: string[] } | { ok: false; reason: StaffActionFailure } {
    const tz = loaded.query.timezone;
    const today = DateTime.fromJSDate(now, { zone: tz }).toISODate()!;
    if (input.checkIn < today) return { ok: false, reason: "in_past" };
    const doers = loaded.query.resources.filter((r) => r.isActive && loaded.service.resourceIds.includes(r.id));
    if (input.roomId && !doers.some((r) => r.id === input.roomId)) return { ok: false, reason: "staff_not_found" };
    const chosen = input.roomId ? doers.find((r) => r.id === input.roomId) : undefined;
    if (chosen && (input.guests < chosen.capacityMin || input.guests > chosen.capacityMax)) return { ok: false, reason: "party_too_large" };

    const result = findAvailableRooms({
      ...loaded.query,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      guests: input.guests,
      now: startOfLocalToday(now, tz),
      policy: { ...loaded.query.policy, minLeadTimeMin: 0, maxAdvanceDays: 3650 },
    });
    const stay = result.stay;
    if (!stay) {
      const r = result.reason;
      // las reglas de fechas y de grupo se dicen tal cual; sin lugar (ocupada) es slot_unavailable
      const known = ["min_nights", "max_nights", "invalid_dates", "outside_booking_window", "party_too_large", "closed"] as const;
      return { ok: false, reason: known.find((k) => k === r) ?? "slot_unavailable" };
    }
    const candidates = input.roomId ? stay.candidateResourceIds.filter((id) => id === input.roomId) : stay.candidateResourceIds;
    if (!candidates.length) return { ok: false, reason: "slot_unavailable" };
    return { ok: true, stay, candidates };
  }

  /** Precio por noche y total (unitario x noches) a partir del servicio: siempre calculados aquí. */
  private stayAvailability(
    loaded: Awaited<ReturnType<BookingService["loadStay"]>>,
    input: { checkIn: string; checkOut: string },
    result: StayResult,
  ): Omit<StayAvailability, "site"> {
    const nights = stayNights(input.checkIn, input.checkOut);
    const price = loaded.service.price;
    return {
      timezone: loaded.query.timezone,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      nights,
      checkInTime: loaded.policy.checkInTime,
      checkOutTime: loaded.policy.checkOutTime,
      options: (result.stay?.candidateResourceIds ?? []).map((id) => ({
        roomId: id,
        name: loaded.resourceNames.get(id) ?? "",
        capacity: loaded.query.resources.find((r) => r.id === id)!.capacityMax,
      })),
      pricePerNight: price,
      totalPrice: price == null ? null : price * nights,
      currency: loaded.service.currency,
      reason: result.reason,
      alternatives: result.alternatives,
    };
  }

  /**
   * Lo que el motor de estadías necesita: servicio de tipo habitación, política (horas de entrada y
   * salida), habitaciones, cierres y ocupación. El rango cubre las fechas pedidas y las
   * alternativas (una semana más).
   */
  private async loadStay(
    tx: Tx,
    locationId: string,
    serviceId: string,
    checkIn: string,
    checkOut: string,
    now: Date,
    /** true en los caminos que escriben una estadía: serializa las escrituras del sitio (ver `lockStays`) */
    opts: { lock?: boolean } = {},
  ) {
    if (opts.lock) await lockStays(tx, locationId);
    const timezone = await getLocationTimezone(tx, locationId);
    if (!timezone) throw new BookingError("location_not_found", "Sucursal no encontrada");
    if (!UUID.test(serviceId)) throw new BookingError("service_not_found", "Servicio no encontrado");
    const service = await getService(tx, locationId, serviceId);
    if (!service) throw new BookingError("service_not_found", "Servicio no encontrado");
    if (service.resourceKind !== "room") throw new BookingError("invalid_input", "Este servicio no se reserva por noches");

    const policy = await getPolicy(tx, locationId, serviceId);
    const first = stayInstants(timezone, checkIn, checkOut, policy.checkInTime, policy.checkOutTime);
    const last = stayInstants(timezone, checkIn, addDaysIso(checkOut, 8), policy.checkInTime, policy.checkOutTime);
    const stayRange: [Date, Date] = [
      new Date(first.start.getTime() - 86_400_000),
      new Date(last.end.getTime() + service.bufferAfterMin * 60_000),
    ];
    // secuencial: una misma conexión no admite consultas en paralelo
    const resources = await getResources(tx, locationId);
    const exceptions = await getExceptions(tx, locationId, stayRange);
    const busy = await getStayBusy(tx, locationId, stayRange, now);
    const query: Omit<StayQuery, "checkIn" | "checkOut" | "guests"> = {
      timezone,
      now,
      service,
      resources,
      exceptions,
      busy,
      policy,
    };
    return { query, service, policy, stayRange, resourceNames: new Map(resources.map((r) => [r.id, r.name])) };
  }

  // -------------------------------------------------------------------

  private async load(
    tx: Tx,
    locationId: string,
    serviceId: string,
    date: string,
    now: Date,
    /** true en los caminos que insertan una reserva por hora: serializa el ritmo (ver `lockPacing`) */
    opts: { lockPacing?: boolean } = {},
  ) {
    const timezone = await getLocationTimezone(tx, locationId);
    if (!timezone) throw new BookingError("location_not_found", "Sucursal no encontrada");
    if (!UUID.test(serviceId)) throw new BookingError("service_not_found", "Servicio no encontrado");
    const service = await getService(tx, locationId, serviceId);
    if (!service) throw new BookingError("service_not_found", "Servicio no encontrado");
    // las habitaciones se reservan por noches (métodos *Stay), nunca por hora
    if (service.resourceKind === "room") throw new BookingError("invalid_input", "Este servicio se reserva por noches");

    const range = serviceDayRange(date, timezone);
    // secuencial: una misma conexión no admite consultas en paralelo
    const policy = await getPolicy(tx, locationId, serviceId);
    // el candado va ANTES de leer la ocupación (getBusy): así quien entra después ve lo ya confirmado
    if (opts.lockPacing) await lockPacing(tx, locationId, policy, date);
    const resources = await getResources(tx, locationId);
    const rules = await getRules(tx, locationId);
    const exceptions = await getExceptions(tx, locationId, range);
    const busy = await getBusy(tx, locationId, range, now);
    const query: Omit<SlotQuery, "partySize"> = {
      timezone,
      date,
      now,
      service,
      resources,
      rules,
      exceptions,
      busy,
      policy,
    };
    return {
      query,
      service,
      policy,
      resourceNames: new Map(resources.map((r) => [r.id, r.name])),
    };
  }

  private async view(tx: Tx, bookingId: string): Promise<BookingView> {
    const { rows } = await tx.query(
      `SELECT b.id, b.status, b.starts_at, b.ends_at, b.party_size, b.hold_expires_at, b.guest_name, b.nights, b.unit_price,
              s.name AS service_name, s.resource_kind, t.currency,
              l.timezone, b.location_id, coalesce(l.public_name, l.name) AS site_name, l.web_chat_slug AS site_slug,
              coalesce(array_agg(r.name ORDER BY r.name) FILTER (WHERE r.name IS NOT NULL), '{}') AS resource_names
         FROM bookings b
         JOIN services s ON s.id = b.service_id
         JOIN locations l ON l.id = b.location_id
         JOIN tenants t ON t.id = b.tenant_id
         LEFT JOIN booking_resources br ON br.booking_id = b.id
         LEFT JOIN resources r ON r.id = br.resource_id
        WHERE b.id = $1
        GROUP BY b.id, s.name, s.resource_kind, t.currency, l.timezone, l.name, l.public_name, l.web_chat_slug`,
      [bookingId],
    );
    const r = rows[0];
    const local = DateTime.fromJSDate(r.starts_at, { zone: r.timezone });
    const view: BookingView = {
      id: r.id,
      status: r.status,
      serviceName: r.service_name,
      date: local.toISODate()!,
      time: local.toFormat("HH:mm"),
      partySize: r.party_size,
      resourceNames: r.resource_names,
      site: { id: r.location_id, name: r.site_name, slug: r.site_slug ?? null },
      holdExpiresAt: r.hold_expires_at?.toISOString(),
      guestName: r.guest_name,
    };
    if (r.resource_kind === "room") {
      const out = DateTime.fromJSDate(r.ends_at, { zone: r.timezone });
      view.endDate = out.toISODate()!;
      view.endTime = out.toFormat("HH:mm");
      view.currency = r.currency;
      if (r.nights != null) view.nights = r.nights;
      if (r.unit_price != null) {
        view.unitPrice = r.unit_price;
        if (r.nights != null) view.totalPrice = r.unit_price * r.nights;
      }
    }
    return view;
  }
}

// ---------------------------------------------------------------------

type Loaded = { query: { timezone: string }; resourceNames: Map<string, string> };

function offer(s: Slot, loaded: Loaded): OfferedSlot {
  const local = DateTime.fromJSDate(s.start, { zone: loaded.query.timezone });
  return {
    date: local.toISODate()!,
    time: s.localTime,
    startsAt: s.start.toISOString(),
    resourceName: loaded.resourceNames.get(s.resourceId) ?? "",
  };
}

function nearest(slots: Slot[], target: number, n: number): Slot[] {
  return [...slots]
    .sort(
      (a, b) =>
        Math.abs(a.start.getTime() - target) - Math.abs(b.start.getTime() - target) ||
        a.start.getTime() - b.start.getTime(),
    )
    .slice(0, n)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

function validateDate(d: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !DateTime.fromISO(d).isValid) {
    throw new BookingError("invalid_input", `Fecha inválida: ${d} (formato YYYY-MM-DD)`);
  }
}

/** Fechas y huéspedes de una estadía (las mismas cotas que el contrato; el servicio no confía en la capa de arriba). */
function validateStayInput(checkIn: string, checkOut: string, guests?: number) {
  if (!isCalendarDate(checkIn)) throw new BookingError("invalid_input", `Fecha de entrada inválida: ${checkIn} (formato YYYY-MM-DD)`);
  if (!isCalendarDate(checkOut)) throw new BookingError("invalid_input", `Fecha de salida inválida: ${checkOut} (formato YYYY-MM-DD)`);
  const nights = stayNights(checkIn, checkOut);
  if (nights < 1) throw new BookingError("invalid_input", "La salida debe ser después de la entrada");
  if (nights > MAX_STAY_NIGHTS) throw new BookingError("invalid_input", `Máximo ${MAX_STAY_NIGHTS} noches por reserva`);
  if (guests !== undefined && (!Number.isInteger(guests) || guests < 1 || guests > MAX_STAY_GUESTS)) {
    throw new BookingError("invalid_input", `Huéspedes inválidos: entre 1 y ${MAX_STAY_GUESTS}`);
  }
}

/**
 * "Ahora" para el equipo: el comienzo del día local. Así una estadía que empieza hoy se acepta aunque
 * la hora de entrada ya haya pasado (el huésped llega tarde); los días pasados los rechaza el servicio.
 */
function startOfLocalToday(now: Date, timezone: string): Date {
  return DateTime.fromJSDate(now, { zone: timezone }).startOf("day").toJSDate();
}

/** ¿El servicio es un tipo de habitación (se reserva por noches)? */
async function isStay(tx: Tx, serviceId: string): Promise<boolean> {
  const { rows } = await tx.query("SELECT resource_kind FROM services WHERE id = $1", [serviceId]);
  return rows[0]?.resource_kind === "room";
}

function validateTime(t: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) {
    throw new BookingError("invalid_input", `Hora inválida: ${t} (formato HH:mm)`);
  }
}

async function insertHold(
  tx: Tx,
  a: {
    ctx: ConversationContext;
    customerId: string;
    serviceId: string;
    slot: Pick<Slot, "start" | "end">;
    resourceId: string;
    bufferMin: number;
    partySize: number;
    notes?: string;
    /** a nombre de quién es, si no es el cliente */
    guestName?: string | null;
    expiresAt: Date;
    /** solo estadías: noches y precio por noche congelados al apartar */
    nights?: number | null;
    unitPrice?: number | null;
  },
): Promise<string> {
  const { rows } = await tx.query(
    `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at,
                           party_size, status, hold_expires_at, source, conversation_id, notes, guest_name,
                           nights, unit_price)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'hold', $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      a.ctx.tenantId,
      a.ctx.locationId,
      a.serviceId,
      a.customerId,
      a.slot.start,
      a.slot.end,
      a.partySize,
      a.expiresAt,
      a.ctx.channel,
      a.ctx.conversationId ?? null,
      a.notes ?? null,
      a.guestName ?? null,
      a.nights ?? null,
      a.unitPrice ?? null,
    ],
  );
  const bookingId: string = rows[0].id;
  const occupiedUntil = new Date(a.slot.end.getTime() + a.bufferMin * 60_000);
  await tx.query(
    `INSERT INTO booking_resources (booking_id, resource_id, tenant_id, period)
     VALUES ($1, $2, $3, tstzrange($4, $5, '[)'))`,
    [bookingId, a.resourceId, a.ctx.tenantId, a.slot.start, occupiedUntil],
  );
  await logEvent(tx, a.ctx, bookingId, "created", { status: "hold" });
  return bookingId;
}

/**
 * Cuenta por qué se perdió cada recurso candidato. Si todos se perdieron porque el recurso está ocupado en el
 * calendario externo del negocio, el equipo recibe ese motivo (más claro que "se acaba de ocupar").
 */
class ConflictTally {
  private external = 0;
  private other = 0;
  add(err: unknown) {
    if (isExternalBusyConflict(err)) this.external++;
    else this.other++;
  }
  reason(): "slot_taken" | "external_busy" {
    return this.external > 0 && this.other === 0 ? "external_busy" : "slot_taken";
  }
}

/** Apartados vigentes que puede tener una conversación a la vez (varias horas, una por persona). */
export const MAX_HOLDS_PER_CONVERSATION = 4;

async function liveConversationHolds(tx: Tx, conversationId: string, now: Date): Promise<number> {
  const { rows } = await tx.query(
    "SELECT count(*)::int AS n FROM bookings WHERE conversation_id = $1 AND status = 'hold' AND hold_expires_at >= $2",
    [conversationId, now],
  );
  return rows[0].n;
}

/**
 * El nombre pedido para una reserva, si es de otra persona (distinto del nombre del cliente,
 * sin contar mayúsculas ni espacios); si es el mismo o no se dio, null.
 */
async function guestNameFor(tx: Tx, customerId: string, name: string | undefined): Promise<string | null> {
  const wanted = name?.trim();
  if (!wanted) return null;
  const { rows } = await tx.query("SELECT name FROM customers WHERE id = $1", [customerId]);
  const own: string | null = rows[0]?.name ?? null;
  const same = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
  return own && !same(own.trim().replace(/\s+/g, " "), wanted.replace(/\s+/g, " ")) ? wanted.slice(0, 120) : null;
}

/**
 * Quién es el cliente de esta conversación:
 * 1. el que ya está asociado a la conversación;
 * 2. en WhatsApp, el del teléfono verificado (se crea al apartar y se asocia);
 * 3. si no, nadie: en la web el cliente aún no dejó su contacto.
 */
export async function resolveCustomer(
  tx: Tx,
  ctx: ConversationContext,
  opts: { create: boolean; name?: string },
): Promise<string | null> {
  if (ctx.customerId) {
    // el nombre solo completa un cliente sin nombre: si ya tiene, uno distinto es de otra persona
    // (queda en la reserva como guest_name) y se corrige con save_customer_contact
    if (opts.name) await tx.query("UPDATE customers SET name = coalesce(name, $2) WHERE id = $1", [ctx.customerId, opts.name]);
    return ctx.customerId;
  }
  if (!ctx.verifiedPhone) return null;
  const id = opts.create
    ? await upsertVerifiedCustomer(tx, ctx.tenantId, ctx.verifiedPhone, ctx.channel, opts.name)
    : await findVerifiedCustomer(tx, ctx.verifiedPhone);
  if (id && ctx.conversationId) {
    await tx.query("UPDATE conversations SET customer_id = $2 WHERE id = $1 AND customer_id IS NULL", [
      ctx.conversationId,
      id,
    ]);
  }
  return id;
}

/**
 * Clientes cuyas reservas puede ver y tocar esta conversación: el suyo y,
 * si el cliente probó su email con un código, todos los del negocio con ese email.
 */
export async function ownedCustomerIds(tx: Tx, ctx: ConversationContext): Promise<string[]> {
  const ids = new Set<string>();
  const own = await resolveCustomer(tx, ctx, { create: false });
  if (own) ids.add(own);
  if (ctx.verifiedEmail) {
    const { rows } = await tx.query("SELECT id FROM customers WHERE lower(email) = lower($1)", [ctx.verifiedEmail]);
    for (const r of rows) ids.add(r.id);
  }
  return [...ids];
}

/**
 * Lo que falta para reservar. Web: nombre, teléfono y email. Instagram y Messenger: nombre y, de teléfono o email,
 * basta uno (el cliente no trae teléfono y pedirle todo ahí espanta; los avisos por correo solo salen si dejó correo).
 * WhatsApp: solo el nombre (el teléfono ya está probado por el canal).
 * Sin ninguno de los dos devuelve ambos: el agente pide "teléfono o email".
 */
const needsContact = (channel: ConversationContext["channel"]) => capturesContact(channel) || channel === "whatsapp";

async function missingContact(tx: Tx, customerId: string, channel: ConversationContext["channel"] = "web"): Promise<ContactField[]> {
  const { rows } = await tx.query("SELECT name, phone_e164, email FROM customers WHERE id = $1", [customerId]);
  const c = rows[0] ?? {};
  const missing: ContactField[] = [];
  if (!c.name) missing.push("name");
  if (channel === "whatsapp") return missing;
  if (channel === "web") {
    if (!c.phone_e164) missing.push("phone");
    if (!c.email) missing.push("email");
  } else if (!c.phone_e164 && !c.email) {
    missing.push("phone", "email");
  }
  return missing;
}

async function lockOwnBooking(tx: Tx, bookingId: string, customerIds: string[]) {
  if (!customerIds.length) return null;
  const { rows } = await tx.query("SELECT * FROM bookings WHERE id = $1 AND customer_id = ANY($2) FOR UPDATE", [
    bookingId,
    customerIds,
  ]);
  return rows[0] ?? null;
}

/**
 * Teléfono a E.164, con la validación de libphonenumber-js.
 * - Forma internacional explícita ("+…" o "00…"): se acepta si el número es POSIBLE (país
 *   conocido y largo plausible). Es laxo a propósito: un rango nuevo de numeración no se rechaza.
 * - Forma nacional (sin "+"): se interpreta con el país del negocio y debe ser VÁLIDA ahí. No se
 *   adivina otro país: un turista que escribe su número sin código queda sin resolver, y el
 *   agente le pide el código. Ambigüedad inherente: un número extranjero sin código que además
 *   sea válido en el país del negocio se lee como del negocio. Para reducirla, algunos países
 *   (`STRICT_NATIONAL`) solo aceptan sin "+" las formas más comunes (en Chile, móviles y fijos de
 *   Santiago); el resto exige el código de país.
 * Nunca lanza: devuelve null ante basura.
 */
/** Sin "+", solo estas formas del número nacional (lo demás pide código de país). Países ausentes: cualquier número válido. */
const STRICT_NATIONAL: Partial<Record<CountryCode, RegExp>> = { CL: /^[92]\d{8}$/ };

export function normalizePhone(raw: string, country: CountryCode): string | null {
  const s = raw.trim();
  // Solo dígitos y separadores habituales: sin letras, extensiones ni "tel:".
  if (!s || s.length > 40 || !/^[+\d\s().-]+$/.test(s)) return null;
  const international = s.startsWith("+") || /^00\d/.test(s);
  const input = /^00\d/.test(s) ? `+${s.slice(2)}` : s;
  try {
    const parsed = parsePhoneNumberFromString(input, country);
    if (!parsed) return null;
    if (international) return parsed.isPossible() ? parsed.number : null;
    if (!parsed.isValid()) return null;
    const strict = STRICT_NATIONAL[country];
    return strict && !strict.test(parsed.nationalNumber) ? null : parsed.number;
  } catch {
    return null;
  }
}

export async function tenantCountry(tx: Tx, tenantId: string): Promise<CountryCode> {
  const { rows } = await tx.query("SELECT country FROM tenants WHERE id = $1", [tenantId]);
  return rows[0].country;
}

export function normalizeEmail(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  return s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

async function setStatus(
  tx: Tx,
  ctx: ConversationContext,
  bookingId: string,
  status: "cancelled" | "expired",
  now: Date,
) {
  await tx.query("UPDATE bookings SET status = $2, updated_at = $3 WHERE id = $1", [bookingId, status, now]);
  await tx.query("UPDATE booking_resources SET is_active = false WHERE booking_id = $1", [bookingId]);
  await logEvent(tx, ctx, bookingId, status);
}

async function logEvent(
  tx: Tx,
  ctx: ConversationContext,
  bookingId: string,
  event: string,
  payload: Record<string, unknown> = {},
) {
  await tx.query(
    `INSERT INTO booking_events (tenant_id, booking_id, event, actor, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      ctx.tenantId,
      bookingId,
      event,
      ctx.channel === "staff" ? (ctx.actorUserId ? `staff:${ctx.actorUserId}` : "staff") : "agent",
      { ...payload, channel: ctx.channel },
    ],
  );
}

// ---------------------------------------------------------------------
// Apoyo de las acciones del equipo
// ---------------------------------------------------------------------

function staffCtx(s: StaffContext): ConversationContext {
  return { tenantId: s.tenantId, locationId: s.locationId, channel: "staff", actorUserId: s.userId };
}

/** Una reserva de cualquier sitio del negocio (RLS limita al tenant): la agenda es de toda la empresa. */
async function lockForStaff(tx: Tx, bookingId: string) {
  const { rows } = await tx.query("SELECT * FROM bookings WHERE id = $1 FOR UPDATE", [bookingId]);
  return rows[0] ?? null;
}

/** Cliente existente (por id) o nuevo (nombre + teléfono y/o email válidos). */
async function staffCustomer(tx: Tx, tenantId: string, c: ManualBookingInput["customer"]): Promise<string | null> {
  if ("id" in c) {
    if (!UUID.test(c.id)) return null;
    const { rows } = await tx.query("SELECT id FROM customers WHERE id = $1", [c.id]);
    return rows[0]?.id ?? null;
  }
  const name = c.name?.trim();
  const phone = c.phone?.trim() ? normalizePhone(c.phone, await tenantCountry(tx, tenantId)) : null;
  const email = c.email?.trim() ? normalizeEmail(c.email) : null;
  if (!name || (c.phone?.trim() && !phone) || (c.email?.trim() && !email) || (!phone && !email)) return null;
  const { rows } = await tx.query("INSERT INTO customers (tenant_id, name, phone_e164, email) VALUES ($1, $2, $3, $4) RETURNING id", [
    tenantId,
    name,
    phone,
    email,
  ]);
  return rows[0].id;
}

/** Contacto e idioma del cliente de una reserva, para avisarle por email. */
async function customerNotice(tx: Tx, bookingId: string): Promise<CustomerNotice> {
  const { rows } = await tx.query(
    `SELECT c.email, c.name, coalesce(l.public_name, t.name) AS business, coalesce(cv.locale, l.default_locale) AS locale
       FROM bookings b
       JOIN locations l ON l.id = b.location_id
       JOIN tenants t ON t.id = b.tenant_id
       LEFT JOIN customers c ON c.id = b.customer_id
       LEFT JOIN conversations cv ON cv.id = b.conversation_id
      WHERE b.id = $1`,
    [bookingId],
  );
  const r = rows[0];
  return { email: r?.email ?? null, name: r?.name ?? null, locale: r?.locale === "en" ? "en" : "es", business: r?.business ?? "" };
}

/**
 * Serializa las reservas por hora de una sucursal y un día cuando la política limita el ritmo
 * (`pacing_max_covers`). Sin el candado, dos transacciones simultáneas leen la misma ocupación
 * (no ven los inserts sin confirmar del otro), las dos pasan el límite y juntas lo exceden; la
 * `EXCLUDE` solo evita doble uso de un mismo recurso, no este tope. El candado es de la
 * transacción (se suelta al confirmar o deshacer) y solo se toma si hay límite, para no
 * serializar a los negocios que no lo usan. `date` es el día de servicio, el mismo rango que
 * lee `getBusy`, así que un turno que cruza medianoche queda bajo el día en que abre y no hace
 * falta un segundo candado (si hiciera falta, se tomarían en orden de clave para no
 * producir interbloqueos). La clave solo lleva ids y fechas generados por el servidor.
 */
/**
 * Serializa las escrituras de estadías de un sitio. Dos clientes que apartan las mismas noches prueban las
 * habitaciones en el mismo orden, pero la EXCLUDE (gist) hace que quien inserta espere al otro: si uno se
 * queda con la habitación A y el otro con la B y luego cada uno quiere la del otro, Postgres detecta un
 * interbloqueo (40P01) y aborta a uno con un error. Con este candado la búsqueda y el insert de cada
 * estadía van de a uno por sitio (se libera al terminar la transacción); la EXCLUDE sigue siendo la red
 * de seguridad. La clave solo lleva el id del sitio, generado por el servidor.
 */
export async function lockStays(tx: Tx, locationId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`stay:${locationId}`]);
}

export async function lockPacing(tx: Tx, locationId: string, policy: FullPolicy, date: string): Promise<void> {
  if (policy.pacingMaxCovers == null) return;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`pacing:${locationId}:${date}`]);
}
