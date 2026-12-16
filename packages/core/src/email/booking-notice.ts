import { DateTime } from "luxon";
import type { BookingChange, CustomerNotice } from "../booking/service.js";
import type { EmailMessage } from "./sender.js";

export type BookingNoticeKind = "confirmed" | "rescheduled" | "cancelled";

/**
 * Alojamiento: lo que tiene una estadía además de `date` y `time` (que son la entrada). Todo viene
 * calculado por el servidor; los montos ya formateados en la moneda del negocio.
 */
export interface StayNoticeFields {
  /** fecha local de salida, YYYY-MM-DD */
  endDate?: string;
  /** hora local de salida, HH:mm */
  endTime?: string;
  nights?: number;
  /** huéspedes */
  guests?: number;
  /** total y precio por noche ya formateados (null o ausentes si el tipo no tiene precio) */
  total?: string | null;
  pricePerNight?: string | null;
}

/**
 * Aviso al cliente cuando el negocio confirma, mueve o cancela su reserva desde
 * la consola, en el idioma del cliente. Sin email del cliente no hay aviso.
 */
export function bookingNoticeEmail(
  kind: BookingNoticeKind,
  notice: CustomerNotice,
  b: { serviceName: string; date: string; time: string; staffName?: string | null; partySize?: number } & StayNoticeFields,
): EmailMessage | null {
  if (!notice.email) return null;
  const en = notice.locale === "en";
  const stay = isStay(b);
  const when = whenOf(b, en);
  const hello = notice.name ? (en ? `Hi ${notice.name},` : `Hola, ${notice.name}:`) : en ? "Hi," : "Hola:";
  const withWho = b.staffName ? `${b.serviceName} ${en ? "with" : "con"} ${b.staffName}` : b.serviceName;
  // las mesas dicen para cuántas personas es; una sola persona no se menciona
  const party = b.partySize && b.partySize > 1 ? (en ? ` for ${b.partySize} people` : ` para ${b.partySize} personas`) : "";
  // una estadía dice cuántos huéspedes (no "personas") y no tiene profesional
  const what = stay ? [b.serviceName, guestsText(b.guests ?? b.partySize, en)].filter(Boolean).join(", ") : withWho + party;
  const totalLine = stay ? totalText(b, en) : null;

  const text = en
    ? {
        confirmed: [`Your booking at ${notice.business} is confirmed.`, `${what}, ${when}.`],
        rescheduled: [`${notice.business} moved your booking.`, `New time: ${what}, ${when}.`],
        cancelled: [`${notice.business} cancelled your booking.`, `It was: ${what}, ${when}.`],
      }[kind]
    : {
        confirmed: [`Tu reserva en ${notice.business} está confirmada.`, `${what}, ${when}.`],
        rescheduled: [`${notice.business} movió tu reserva.`, `Nuevo horario: ${what}, ${when}.`],
        cancelled: [`${notice.business} canceló tu reserva.`, `Era: ${what}, ${when}.`],
      }[kind];
  const subject = en
    ? { confirmed: "Booking confirmed", rescheduled: "Booking moved", cancelled: "Booking cancelled" }[kind]
    : { confirmed: "Reserva confirmada", rescheduled: "Reserva movida", cancelled: "Reserva cancelada" }[kind];
  const footer = en
    ? "If you have questions, reply through the business chat."
    : "Si tienes dudas, escríbele al negocio por su chat.";

  return { to: notice.email, subject: `${subject} — ${notice.business}`, text: [hello, ...text, ...(totalLine ? [totalLine] : []), footer].join("\n") };
}

/**
 * Recordatorio de la cita unas horas antes, en el idioma del cliente. Va al correo que dejó al reservar, que puede no estar
 * verificado: por eso dice cómo actuar si no fue él. No lleva teléfonos ni datos de otras personas; los textos son fijos y
 * solo se incrustan el nombre, el negocio, el servicio y el profesional de la propia reserva.
 */
export function reminderEmail(
  r: {
    to: string;
    name: string | null;
    locale: "es" | "en";
    business: string;
    /** nombre del sitio, solo si la empresa tiene varios */
    siteName?: string | null;
    serviceName: string;
    date: string;
    time: string;
    staffName?: string | null;
    partySize?: number;
  } & StayNoticeFields,
): EmailMessage {
  const en = r.locale === "en";
  const stay = isStay(r);
  const when = whenOf(r, en);
  const first = (r.name ?? "").trim().split(/\s+/)[0] ?? "";
  const hello = first ? (en ? `Hi ${first},` : `Hola, ${first}:`) : en ? "Hi," : "Hola:";
  const withWho = r.staffName ? `${r.serviceName} ${en ? "with" : "con"} ${r.staffName}` : r.serviceName;
  const party = r.partySize && r.partySize > 1 ? (en ? ` for ${r.partySize} people` : ` para ${r.partySize} personas`) : "";
  const what = stay ? [r.serviceName, guestsText(r.guests ?? r.partySize, en)].filter(Boolean).join(", ") : withWho + party;
  const where = r.siteName ? (en ? ` Location: ${r.siteName}.` : ` Sitio: ${r.siteName}.`) : "";
  const business = r.business.replace(/\s+/g, " ").trim();

  const lines = en
    ? [
        hello,
        `This is a reminder of your ${stay ? "booking" : "appointment"} at ${business}.`,
        `${what}, ${when}.${where}`,
        "If you need to change or cancel it, write to the business through its chat.",
        "If you did not make this booking, just ignore this email.",
      ]
    : [
        hello,
        `Te recordamos tu ${stay ? "reserva" : "cita"} en ${business}.`,
        `${what}, ${when}.${where}`,
        "Si necesitas cambiarla o cancelarla, escríbele al negocio por su chat.",
        "Si no hiciste esta reserva, ignora este correo.",
      ];
  const subject = en ? `Reminder of your ${stay ? "booking" : "appointment"} — ${business}` : `Recordatorio de tu ${stay ? "reserva" : "cita"} — ${business}`;
  return { to: r.to, subject, text: lines.join("\n") };
}

function whenText(b: { date: string; time: string }, en: boolean): string {
  return DateTime.fromISO(`${b.date}T${b.time}`)
    .setLocale(en ? "en-US" : "es")
    .toFormat(en ? "cccc, LLLL d 'at' h:mm a" : "cccc d 'de' LLLL 'a las' HH:mm");
}

const isStay = (b: StayNoticeFields) => b.endDate !== undefined;

const clock = (time: string, en: boolean) => (en ? DateTime.fromISO(`2000-01-01T${time}`).toFormat("h:mm a") : time);

const guestsText = (n: number | undefined, en: boolean): string | null =>
  n ? (en ? `${n} ${n === 1 ? "guest" : "guests"}` : `${n} ${n === 1 ? "huésped" : "huéspedes"}`) : null;

const nightsText = (n: number, en: boolean) => (en ? `${n} ${n === 1 ? "night" : "nights"}` : `${n} ${n === 1 ? "noche" : "noches"}`);

/** "Total: $120.000 ($60.000 por noche)"; null si no hay precio. */
function totalText(b: StayNoticeFields, en: boolean): string | null {
  if (!b.total) return null;
  const each = b.pricePerNight ? (en ? ` (${b.pricePerNight} per night)` : ` (${b.pricePerNight} por noche)`) : "";
  return `Total: ${b.total}${each}`;
}

/**
 * Las fechas de una estadía: "del jueves 3 al sábado 5 de diciembre de 2026 (2 noches), entrada 15:00 y
 * salida 11:00". El mes y el año solo se repiten si cambian.
 */
function stayWhenText(b: { date: string; time: string } & StayNoticeFields, en: boolean): string {
  const nights = b.nights ? ` (${nightsText(b.nights, en)})` : "";
  const times = b.endTime
    ? en
      ? `, check-in ${clock(b.time, en)}, check-out ${clock(b.endTime, en)}`
      : `, entrada ${clock(b.time, en)} y salida ${clock(b.endTime, en)}`
    : "";
  return `${stayRangeText(b, en)}${nights}${times}`;
}

/** Solo las fechas: "del jueves 3 al sábado 5 de diciembre de 2026". */
function stayRangeText(b: { date: string } & StayNoticeFields, en: boolean): string {
  const from = DateTime.fromISO(b.date).setLocale(en ? "en-US" : "es");
  const to = DateTime.fromISO(b.endDate!).setLocale(en ? "en-US" : "es");
  const sameYear = from.year === to.year;
  const sameMonth = sameYear && from.month === to.month;
  let range: string;
  if (en) {
    const day = (d: DateTime, withYear: boolean) => d.toFormat(withYear ? "cccc, LLLL d, yyyy" : "cccc, LLLL d");
    range = `${day(from, !sameYear)} to ${day(to, true)}`;
  } else {
    const head = (d: DateTime) => d.toFormat(sameMonth ? "cccc d" : sameYear ? "cccc d 'de' LLLL" : "cccc d 'de' LLLL 'de' yyyy");
    range = `del ${head(from)} al ${to.toFormat("cccc d 'de' LLLL 'de' yyyy")}`;
  }
  return range;
}

const whenOf = (b: { date: string; time: string } & StayNoticeFields, en: boolean) => (isStay(b) ? stayWhenText(b, en) : whenText(b, en));

export interface BookingAlert extends StayNoticeFields {
  kind: BookingChange["kind"];
  business: string;
  serviceName: string;
  date: string;
  time: string;
  /** al mover: el horario anterior */
  previous?: ({ date: string; time: string } & StayNoticeFields) | null;
  staffName?: string | null;
  /** el sitio de la reserva (nombre público); solo si la empresa tiene más de un sitio: la reserva puede ser de otro sitio que el de la conversación */
  siteName?: string | null;
  customer: { name: string | null; phone: string | null; email: string | null };
  notes?: string | null;
  /** la agenda de ese día en la consola */
  link: string;
}

/** Aviso a un administrador del negocio cuando un cliente reserva, mueve o cancela. */
export function bookingAlertEmail(a: BookingAlert, to: { email: string; locale: string }): EmailMessage {
  const en = to.locale === "en";
  const when = whenOf(a, en);
  const title = en
    ? {
        confirmed: "New booking",
        requested: "Booking waiting for your confirmation",
        rescheduled: "A customer moved their booking",
        cancelled: "A customer cancelled their booking",
      }[a.kind]
    : {
        confirmed: "Nueva reserva",
        requested: "Reserva esperando tu confirmación",
        rescheduled: "Un cliente movió su reserva",
        cancelled: "Un cliente canceló su reserva",
      }[a.kind];
  const row = (label: string, value: string | null | undefined) => (value ? [`${label}: ${value}`] : []);
  const lines = [
    `${title}.`,
    "",
    ...row(en ? "Location" : "Sitio", a.siteName),
    ...row(en ? "Service" : "Servicio", a.serviceName),
    ...row(en ? "When" : "Cuándo", when),
    ...(a.previous ? row(en ? "It was" : "Antes era", whenOf(a.previous, en)) : []),
    ...row(en ? "With" : "Con", a.staffName),
    ...(isStay(a) ? [...row(en ? "Guests" : "Huéspedes", guestsText(a.guests, en)), ...row("Total", totalText(a, en)?.replace(/^Total: /, ""))] : []),
    ...row(en ? "Customer" : "Cliente", a.customer.name),
    ...row(en ? "Phone" : "Teléfono", a.customer.phone),
    ...row(en ? "Email" : "Correo", a.customer.email),
    ...row(en ? "Notes" : "Notas", a.notes),
    "",
    // la consola abre el sitio que el administrador eligió: con varios sitios, que mire el de esta reserva
    `${en ? "Open the agenda" : "Abre la agenda"}${a.siteName ? (en ? ` (location ${a.siteName})` : ` (sitio ${a.siteName})`) : ""}: ${a.link}`,
  ];
  return { to: to.email, subject: `${a.business}: ${title.toLowerCase()} (${isStay(a) ? when.split(" (")[0].split(en ? ", check-in" : ", entrada")[0] : when})`, text: lines.join("\n") };
}
