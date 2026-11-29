import { z } from "zod";
import { ChatSettings } from "./chat.js";
import { BookingModel, Country, HideablePage, Currency, Id, LocalDate, LocalTime, Locale, ModuleKey, Slug, TimeZone, WeeklySchedule } from "./common.js";

// ---------- Negocio ----------

const LabelPair = z.object({ one: z.string().trim().min(1, "Escribe el nombre").max(40), other: z.string().trim().min(1, "Escribe el nombre").max(40) }).strict();

/** Cómo se llama a quien atiende (singular y plural), por idioma. */
export const StaffLabel = z.object({ es: LabelPair, en: LabelPair }).strict();
export type StaffLabel = z.infer<typeof StaffLabel>;



/** Estilo de las respuestas del agente. */
export const AgentTone = z.enum(["warm", "professional", "brief"]);
export type AgentTone = z.infer<typeof AgentTone>;

export const Business = z.object({
  name: z.string(),
  locationName: z.string(),
  /** nombre que ven los clientes de este sitio (chat, agente, correos); null = el del negocio */
  publicName: z.string().nullable(),
  address: z.string().nullable(),
  /** ficha del sitio: datos propios de esta sucursal que el agente siempre conoce (texto libre, en el idioma del negocio) */
  phone: z.string().nullable(),
  directions: z.string().nullable(),
  parking: z.string().nullable(),
  publicHours: z.string().nullable(),
  website: z.string().nullable(),
  social: z.string().nullable(),
  /** se fijan en el alta (solo lectura): la moneda de los precios */
  country: Country,
  currency: Currency,
  timezone: z.string(),
  defaultLocale: Locale,
  agentTone: AgentTone,
  /** lo que el agente debe saber del negocio (dirección, estacionamiento, preguntas frecuentes) */
  agentInstructions: z.string().nullable(),
  agentInstructionsEn: z.string().nullable(),
  /** cuándo pasar la conversación a una persona */
  agentHandoff: z.string().nullable(),
  agentHandoffEn: z.string().nullable(),
  /** notas comunes a todos los sitios de la empresa (se editan con el administrador; valen igual en cada sitio) */
  companyInstructions: z.string().nullable(),
  companyInstructionsEn: z.string().nullable(),
  webChatSlug: z.string().nullable(),
  /** el chat público atiende (solo se activa con lo mínimo configurado) */
  chatEnabled: z.boolean(),
  /** estilo del chat público */
  chatSettings: ChatSettings,
  /** rubro del negocio: define cómo se llama a quien atiende */
  businessType: z.object({ key: z.string(), name: z.string(), nameEn: z.string(), bookingModel: BookingModel, staffLabel: StaffLabel, hiddenPages: z.array(HideablePage) }),
  /** módulos del negocio (tenants.modules): 'orders' enciende los pedidos */
  modules: z.array(ModuleKey),
});
export type Business = z.infer<typeof Business>;

/** URL http o https, sin usuario ni contraseña; vacío = sin dato. */
const WebsiteUrl = z
  .string()
  .trim()
  .max(300)
  .refine(
    (v) => {
      if (!v) return true;
      try {
        const u = new URL(v);
        return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
      } catch {
        return false;
      }
    },
    { message: "Escribe una dirección web que empiece con http:// o https://, sin usuario ni contraseña" },
  );

export const BusinessPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    locationName: z.string().trim().min(1).max(120),
    publicName: z.string().trim().max(120).nullable(),
    address: z.string().trim().max(300).nullable(),
    phone: z.string().trim().max(40).nullable(),
    directions: z.string().trim().max(400).nullable(),
    parking: z.string().trim().max(300).nullable(),
    publicHours: z.string().trim().max(400).nullable(),
    website: WebsiteUrl.nullable(),
    social: z.string().trim().max(300).nullable(),
    timezone: TimeZone,
    defaultLocale: Locale,
    agentTone: AgentTone,
    agentInstructions: z.string().trim().max(8000).nullable(),
    agentInstructionsEn: z.string().trim().max(8000).nullable(),
    agentHandoff: z.string().trim().max(2000).nullable(),
    agentHandoffEn: z.string().trim().max(2000).nullable(),
    companyInstructions: z.string().trim().max(8000).nullable(),
    companyInstructionsEn: z.string().trim().max(8000).nullable(),
    webChatSlug: Slug.nullable(),
    chatEnabled: z.boolean(),
    chatSettings: ChatSettings,
  })
  .partial()
  .strict();
export type BusinessPatch = z.infer<typeof BusinessPatch>;

// ---------- Sitios ----------

/** Un sitio (sucursal) de la empresa: tiene su horario, servicios, políticas y chat. */
export const Location = z.object({
  id: Id,
  name: z.string(),
  address: z.string().nullable(),
  webChatSlug: z.string().nullable(),
  chatEnabled: z.boolean(),
});
export type Location = z.infer<typeof Location>;

export const LocationList = z.object({
  items: z.array(Location),
  /** sitios que permite el plan (null = sin límite) */
  maxLocations: z.number().int().nullable(),
});
export type LocationList = z.infer<typeof LocationList>;

/** POST /api/merchant/locations: la zona horaria y el idioma son los del negocio. */
export const LocationCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    address: z.string().trim().max(300).nullable().default(null),
  })
  .strict();
export type LocationCreate = z.infer<typeof LocationCreate>;

// ---------- Servicios ----------

/** Duración según el tamaño del grupo: hasta `partyMax` personas dura `minutes` (modelo de mesas). */
export const DurationRule = z.object({ partyMax: z.number().int().min(1).max(50), minutes: z.number().int().min(5).max(720) }).strict();
export type DurationRule = z.infer<typeof DurationRule>;

/** Hasta 10 tramos, con `partyMax` estrictamente ascendente (el motor toma el primero que cubre al grupo). */
const DurationRules = z
  .array(DurationRule)
  .max(10)
  .refine((rules) => rules.every((r, i) => i === 0 || r.partyMax > rules[i - 1].partyMax), {
    message: "Los tramos van de menor a mayor número de personas, sin repetir",
  });

export const Service = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  /** versión en inglés (opcional): el agente la usa con clientes en inglés */
  nameEn: z.string().nullable(),
  descriptionEn: z.string().nullable(),
  durationMin: z.number().int(),
  /** limpieza o preparación después del servicio */
  bufferAfterMin: z.number().int(),
  price: z.number().int().nullable(),
  active: z.boolean(),
  /** recursos que lo hacen: profesionales o mesas, según el modelo del negocio (se llama `staffIds` por compatibilidad) */
  staffIds: z.array(Id),
  /** duración según el grupo; vacío = siempre `durationMin` */
  durationRules: z.array(DurationRule),
  /** alojamiento: noches mínimas y máximas por reserva de este tipo de habitación (null = sin tope) */
  minNights: z.number().int().nullable(),
  maxNights: z.number().int().nullable(),
});
export type Service = z.infer<typeof Service>;

const serviceFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable(),
  nameEn: z.string().trim().min(1).max(120).nullable(),
  descriptionEn: z.string().trim().max(1000).nullable(),
  durationMin: z.number().int().min(5).max(720),
  bufferAfterMin: z.number().int().min(0).max(240),
  price: z.number().int().min(0).max(10_000_000).nullable(),
  active: z.boolean(),
  staffIds: z.array(Id).max(200),
  durationRules: DurationRules,
  minNights: z.number().int().min(1).max(60).nullable(),
  maxNights: z.number().int().min(1).max(60).nullable(),
};

const nightsOk = (s: { minNights?: number | null; maxNights?: number | null }) =>
  s.minNights == null || s.maxNights == null || s.minNights <= s.maxNights;
const nightsIssue = { message: "Las noches mínimas no pueden superar a las máximas", path: ["minNights"] };

/**
 * En un negocio de alojamiento el servicio es un tipo de habitación y su precio es por noche;
 * `durationMin` no se usa (el servidor lo fija; se pide por compatibilidad con los otros modelos).
 */
export const ServiceCreate = z
  .object({
    ...serviceFields,
    description: serviceFields.description.default(null),
    nameEn: serviceFields.nameEn.default(null),
    descriptionEn: serviceFields.descriptionEn.default(null),
    bufferAfterMin: serviceFields.bufferAfterMin.default(0),
    price: serviceFields.price.default(null),
    active: serviceFields.active.default(true),
    durationRules: serviceFields.durationRules.default([]),
    minNights: serviceFields.minNights.default(null),
    maxNights: serviceFields.maxNights.default(null),
  })
  .strict()
  .refine(nightsOk, nightsIssue);
export type ServiceCreate = z.infer<typeof ServiceCreate>;

export const ServicePatch = z.object(serviceFields).partial().strict().refine(nightsOk, nightsIssue);
export type ServicePatch = z.infer<typeof ServicePatch>;

// ---------- Equipo ----------

/** El equipo es de la empresa: cada persona atiende en uno o más sitios. */
export const Staff = z.object({
  id: Id,
  name: z.string(),
  active: z.boolean(),
  /** servicios que hace en el sitio elegido */
  serviceIds: z.array(Id),
  /** sitios donde atiende (al menos uno) */
  locationIds: z.array(Id),
  /** horario semanal propio, el mismo en todos sus sitios; null = el de cada sitio */
  schedule: WeeklySchedule.nullable(),
  /** personas que atiende a la vez en una misma cita (1..20); el mínimo siempre es 1 */
  capacityMax: z.number().int().min(1).max(20),
});
export type Staff = z.infer<typeof Staff>;

const LocationIds = z.array(Id).min(1, "Elige al menos un sitio").max(50);

export const StaffCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    active: z.boolean().default(true),
    /** servicios del sitio elegido */
    serviceIds: z.array(Id).max(200).default([]),
    /** sin indicar: el sitio elegido */
    locationIds: LocationIds.optional(),
    /** personas por cita (solo con profesionales); 1 por defecto */
    capacityMax: z.number().int().min(1).max(20).default(1),
  })
  .strict();
export type StaffCreate = z.infer<typeof StaffCreate>;

export const StaffPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    active: z.boolean(),
    /** reemplaza los servicios del sitio elegido (los de otros sitios no cambian) */
    serviceIds: z.array(Id).max(200),
    locationIds: LocationIds,
    /** cambia solo las citas nuevas: las reservas ya hechas no se revisan */
    capacityMax: z.number().int().min(1).max(20),
  })
  .partial()
  .strict();
export type StaffPatch = z.infer<typeof StaffPatch>;

/** Respuesta al modificar un profesional: avisos si se desactivó (no se cancela nada). */
export const StaffPatchResult = Staff.extend({
  /** reservas futuras pendientes o confirmadas con este profesional */
  futureBookings: z.number().int(),
  /** servicios activos que quedaron sin ningún profesional activo */
  servicesWithoutStaff: z.array(z.string()),
});
export type StaffPatchResult = z.infer<typeof StaffPatchResult>;

export const StaffSchedulePut = z.object({ schedule: WeeklySchedule.nullable() }).strict();
export type StaffSchedulePut = z.infer<typeof StaffSchedulePut>;

// ---------- Mesas (modelo de mesas) ----------

/** Una mesa del negocio: como el equipo, es de la empresa y puede estar en varios sitios. */
export const Table = z.object({
  id: Id,
  name: z.string(),
  capacityMin: z.number().int(),
  capacityMax: z.number().int(),
  active: z.boolean(),
  /** servicios que atiende en el sitio elegido */
  serviceIds: z.array(Id),
  /** sitios donde está (al menos uno) */
  locationIds: z.array(Id),
});
export type Table = z.infer<typeof Table>;

/** Respuesta al modificar una mesa: avisos si se desactivó (no se cancela nada). */
export const TablePatchResult = Table.extend({
  /** reservas pendientes o confirmadas que aún no terminan (futuras o en curso) en esta mesa */
  futureBookings: z.number().int(),
  /** servicios activos que quedaron sin ninguna mesa activa */
  servicesWithoutTables: z.array(z.string()),
});
export type TablePatchResult = z.infer<typeof TablePatchResult>;

const Capacity = z.number().int().min(1).max(50);
const capacityOk = (t: { capacityMin?: number; capacityMax?: number }) =>
  t.capacityMin === undefined || t.capacityMax === undefined || t.capacityMin <= t.capacityMax;
const capacityIssue = { message: "El mínimo no puede superar al máximo", path: ["capacityMin"] };

export const TableCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    capacityMin: Capacity.default(1),
    capacityMax: Capacity,
    active: z.boolean().default(true),
    /** servicios del sitio elegido */
    serviceIds: z.array(Id).max(200).default([]),
    /** sin indicar: el sitio elegido */
    locationIds: LocationIds.optional(),
  })
  .strict()
  .refine(capacityOk, capacityIssue);
export type TableCreate = z.infer<typeof TableCreate>;

export const TablePatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    capacityMin: Capacity,
    capacityMax: Capacity,
    active: z.boolean(),
    /** reemplaza los servicios del sitio elegido (los de otros sitios no cambian) */
    serviceIds: z.array(Id).max(200),
    locationIds: LocationIds,
  })
  .partial()
  .strict()
  .refine(capacityOk, capacityIssue);
export type TablePatch = z.infer<typeof TablePatch>;

// ---------- Habitaciones (modelo de alojamiento) ----------

/** Una habitación del negocio: un recurso de tipo 'room'; sus "servicios" son los tipos de habitación. */
export const Room = z.object({
  id: Id,
  name: z.string(),
  /** huéspedes que caben */
  capacity: z.number().int(),
  active: z.boolean(),
  /** tipos de habitación a los que pertenece en el sitio elegido */
  serviceIds: z.array(Id),
  locationIds: z.array(Id),
});
export type Room = z.infer<typeof Room>;

const RoomCapacity = z.number().int().min(1).max(20);

export const RoomCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    capacity: RoomCapacity,
    active: z.boolean().default(true),
    /** tipos de habitación del sitio elegido */
    serviceIds: z.array(Id).max(200).default([]),
    /** sin indicar: el sitio elegido */
    locationIds: LocationIds.optional(),
  })
  .strict();
export type RoomCreate = z.infer<typeof RoomCreate>;

export const RoomPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    capacity: RoomCapacity,
    active: z.boolean(),
    /** reemplaza los tipos del sitio elegido (los de otros sitios no cambian) */
    serviceIds: z.array(Id).max(200),
    locationIds: LocationIds,
  })
  .partial()
  .strict();
export type RoomPatch = z.infer<typeof RoomPatch>;

/** Respuesta al modificar una habitación: aviso si se desactivó (no se cancela nada). */
export const RoomPatchResult = Room.extend({
  /** estadías pendientes o confirmadas que aún no terminan (futuras o en curso) en esta habitación */
  futureBookings: z.number().int(),
  /** tipos de habitación activos que quedaron sin ninguna habitación activa */
  servicesWithoutRooms: z.array(z.string()),
});
export type RoomPatchResult = z.infer<typeof RoomPatchResult>;

// ---------- Horario del local y cierres ----------

export const Hours = z.object({ schedule: WeeklySchedule }).strict();
export type Hours = z.infer<typeof Hours>;

export const Closure = z.object({
  id: Id,
  /** primer y último día cerrado, en fecha local (días completos) */
  from: LocalDate,
  to: LocalDate,
  /** null = todo el local; si no, solo ese profesional (vacaciones) */
  staffId: Id.nullable(),
  reason: z.string().nullable(),
  /** reservas activas (pendientes o confirmadas) que el cierre toca; no se cancelan solas */
  affectedBookings: z.number().int().min(0),
});
export type Closure = z.infer<typeof Closure>;

export const ClosureCreate = z
  .object({
    from: LocalDate,
    to: LocalDate,
    staffId: Id.nullable().default(null),
    reason: z.string().trim().max(200).nullable().default(null),
  })
  .strict()
  .refine((c) => c.from <= c.to, { message: "La fecha final no puede ser anterior a la inicial", path: ["to"] })
  .refine((c) => (Date.parse(c.to) - Date.parse(c.from)) / 86_400_000 <= 366, {
    message: "Un cierre puede durar hasta un año",
    path: ["to"],
  });
export type ClosureCreate = z.infer<typeof ClosureCreate>;

// ---------- Políticas ----------

/** Hora de entrada o salida ("HH:mm"); las 00:00 no se permiten (caen en un salto de horario de verano). */
export const StayTime = LocalTime.refine((t) => t !== "00:00", "Las 00:00 no se permiten");

/** La salida es antes que la entrada: el mismo día se puede limpiar y recibir a otro huésped. */
export const stayTimesOk = (t: { checkInTime?: string; checkOutTime?: string }) =>
  t.checkInTime === undefined || t.checkOutTime === undefined || t.checkOutTime < t.checkInTime;
export const stayTimesIssue = { message: "La hora de salida debe ser antes que la de entrada", path: ["checkOutTime"] };

/** Sin refinamientos: los rubros reutilizan esta forma (`extend`/`omit`). */
export const PoliciesBase = z
  .object({
    /** cada cuánto se ofrecen horarios (minutos) */
    slotIntervalMin: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(20), z.literal(30), z.literal(60)]),
    /** anticipación mínima para reservar (minutos) */
    minLeadTimeMin: z.number().int().min(0).max(10_080),
    /** hasta cuántos días hacia adelante se puede reservar */
    maxAdvanceDays: z.number().int().min(1).max(730),
    /** hasta cuántos minutos antes se puede cancelar o mover */
    cancelCutoffMin: z.number().int().min(0).max(20_160),
    /** true: la reserva queda confirmada; false: queda pendiente hasta que el negocio la confirme */
    autoConfirm: z.boolean(),
    /** modelo de mesas: personas máximas por reserva (null = sin límite) */
    maxPartySize: z.number().int().min(1).max(50).nullable(),
    /** modelo de mesas: comensales que pueden empezar en un mismo intervalo (null = sin límite) */
    pacingMaxCovers: z.number().int().min(1).max(500).nullable(),
    /** alojamiento: hora de entrada y de salida del sitio (sin indicar, no cambian). No mueven reservas ya hechas. */
    checkInTime: StayTime.optional(),
    checkOutTime: StayTime.optional(),
  })
  .strict();
export const Policies = PoliciesBase.refine(stayTimesOk, stayTimesIssue);
export type Policies = z.infer<typeof Policies>;

// ---------- Canal web ----------

export const WebChatInfo = z.object({
  slug: z.string().nullable(),
  /** el chat atiende */
  enabled: z.boolean(),
  /** enlace público del chat */
  publicUrl: z.string().nullable(),
  /** script para incrustar el chat en el sitio del negocio */
  embedScriptUrl: z.string().nullable(),
  /** logo del negocio en el chat (URL con versión) */
  logoUrl: z.string().nullable(),
});
export type WebChatInfo = z.infer<typeof WebChatInfo>;
