import { z } from "zod";
import { Id, LocalDate, LocalTime } from "./common.js";

// ---------- Reservas hechas o cambiadas por el equipo (consola) ----------

/** Personas de la reserva (mesas); 1 en el modelo de profesionales. */
const PartySize = z.number().int().min(1).max(50);

const Notes = z.string().trim().max(500);

/** Cliente existente (por id) o nuevo: nombre y al menos teléfono o email. */
export const BookingCustomerInput = z.union([
  z.object({ id: Id }).strict(),
  z
    .object({
      name: z.string().trim().min(1, "Escribe el nombre").max(120),
      phone: z.string().trim().max(30).nullish(),
      email: z.string().trim().max(200).nullish(),
    })
    .strict()
    .refine((c) => !!c.phone || !!c.email, { message: "Indica teléfono o email", path: ["phone"] }),
]);
export type BookingCustomerInput = z.infer<typeof BookingCustomerInput>;

/** POST /api/merchant/bookings */
export const ManualBookingCreate = z
  .object({
    serviceId: Id,
    date: LocalDate,
    time: LocalTime,
    /** null: el primer profesional libre que haga el servicio */
    staffId: Id.nullish(),
    /** sitio donde se atiende; sin indicar, el elegido en la consola */
    locationId: Id.optional(),
    customer: BookingCustomerInput,
    notes: Notes.nullish(),
    /** a propósito fuera del horario (nunca encima de otra reserva) */
    outsideHours: z.boolean().default(false),
    partySize: PartySize.default(1),
  })
  .strict();
export type ManualBookingCreate = z.infer<typeof ManualBookingCreate>;

/** POST /api/merchant/bookings/:id/reschedule */
export const StaffReschedule = z
  .object({
    date: LocalDate,
    time: LocalTime,
    staffId: Id.nullish(),
    outsideHours: z.boolean().default(false),
    /** sin indicar: las personas que ya tenía la reserva */
    partySize: PartySize.optional(),
  })
  .strict();
export type StaffReschedule = z.infer<typeof StaffReschedule>;

/** POST /api/merchant/bookings/:id/cancel */
export const StaffCancel = z.object({ reason: z.string().trim().max(300).nullish() }).strict();
export type StaffCancel = z.infer<typeof StaffCancel>;

/** POST /api/merchant/bookings/:id/status (desde la hora de inicio) */
export const StaffStatus = z.object({ status: z.enum(["completed", "no_show"]) }).strict();
export type StaffStatus = z.infer<typeof StaffStatus>;

/** Querystring: GET /api/merchant/availability?serviceId=…&date=…&staffId=…&bookingId=… */
export const StaffAvailabilityQuery = z
  .object({
    serviceId: Id,
    date: LocalDate,
    staffId: Id.optional(),
    /** sitio; sin indicar, el de la reserva que se mueve o el elegido en la consola */
    locationId: Id.optional(),
    /** al mover una reserva: su horario actual cuenta como libre */
    bookingId: Id.optional(),
    /** querystring: llega como texto */
    partySize: z.coerce.number().int().min(1).max(50).default(1),
  })
  .strict();
export type StaffAvailabilityQuery = z.infer<typeof StaffAvailabilityQuery>;

export const StaffAvailability = z.object({
  /** horas libres y quién puede atender en cada una */
  times: z.array(z.object({ time: LocalTime, staffIds: z.array(Id) })),
});
export type StaffAvailability = z.infer<typeof StaffAvailability>;

// ---------- Alojamiento (modelo "stay"): habitaciones por noche ----------

/** Huéspedes de una estadía. */
const Guests = z.number().int().min(1).max(20);

/** Noches: entre 1 y 60 (el servidor lo vuelve a comprobar). */
const stayDatesOk = (d: { checkIn: string; checkOut: string }) => {
  const nights = (Date.parse(`${d.checkOut}T00:00:00Z`) - Date.parse(`${d.checkIn}T00:00:00Z`)) / 86_400_000;
  return nights >= 1 && nights <= 60;
};
const stayDatesIssue = { message: "La salida debe ser entre 1 y 60 noches después de la entrada", path: ["checkOut"] };

/** POST /api/merchant/stays: reserva de una habitación creada por el equipo (queda confirmada). */
export const StayBookingCreate = z
  .object({
    serviceId: Id,
    checkIn: LocalDate,
    checkOut: LocalDate,
    guests: Guests,
    /** habitación concreta; sin indicar, la más ajustada que esté libre */
    roomId: Id.nullish(),
    /** sitio donde se atiende; sin indicar, el elegido en la consola */
    locationId: Id.optional(),
    customer: BookingCustomerInput,
    notes: Notes.nullish(),
  })
  .strict()
  .refine(stayDatesOk, stayDatesIssue);
export type StayBookingCreate = z.infer<typeof StayBookingCreate>;

/** POST /api/merchant/stays/:id/reschedule */
export const StayReschedule = z
  .object({
    checkIn: LocalDate,
    checkOut: LocalDate,
    roomId: Id.nullish(),
    /** sin indicar: los huéspedes que ya tenía la reserva */
    guests: Guests.optional(),
  })
  .strict()
  .refine(stayDatesOk, stayDatesIssue);
export type StayReschedule = z.infer<typeof StayReschedule>;

/** Querystring: GET /api/merchant/stay-availability?serviceId=…&checkIn=…&checkOut=…&guests=… */
export const StayAvailabilityQuery = z
  .object({
    serviceId: Id,
    checkIn: LocalDate,
    checkOut: LocalDate,
    /** querystring: llega como texto */
    guests: z.coerce.number().int().min(1).max(20).default(1),
    locationId: Id.optional(),
    /** mirar solo esta habitación */
    roomId: Id.optional(),
    /** al mover una reserva: sus noches actuales cuentan como libres */
    bookingId: Id.optional(),
  })
  .strict()
  .refine(stayDatesOk, stayDatesIssue);
export type StayAvailabilityQuery = z.infer<typeof StayAvailabilityQuery>;

/** Una entrada alternativa (mismas noches) cuando no hay lugar en las fechas pedidas. */
const StayDatesAlternative = z.object({ checkIn: LocalDate, checkOut: LocalDate, nights: z.number().int() });

/**
 * Respuesta de GET /api/merchant/stay-availability: habitaciones libres para las fechas, con el precio y el
 * total que calcula el servidor. Sin lugar (o fechas que no cumplen las reglas), `rooms` va vacío y viene `reason`.
 */
export const StayAvailability = z.object({
  /** habitaciones libres, la más ajustada primero */
  rooms: z.array(z.object({ id: Id, name: z.string(), capacityMax: z.number().int() })),
  nights: z.number().int(),
  /** por noche, en la unidad mínima de `currency`; null = el tipo no tiene precio */
  unitPrice: z.number().int().nullable(),
  totalPrice: z.number().int().nullable(),
  currency: z.string(),
  checkInTime: LocalTime,
  checkOutTime: LocalTime,
  /** por qué no hay lugar (min_nights, max_nights, fully_booked, closed, party_too_large, outside_booking_window…) */
  reason: z.string().optional(),
  alternatives: z.array(StayDatesAlternative),
});
export type StayAvailability = z.infer<typeof StayAvailability>;
