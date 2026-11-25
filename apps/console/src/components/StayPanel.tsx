import { useQuery } from "@tanstack/react-query";
import { formatMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import type { MerchantBooking, Service, StayAvailability } from "@hablahora/contracts";
import { Button, Field, Input, Select, Textarea } from "@hablahora/ui";
import { useState } from "react";
import { addDays } from "../agenda.js";
import { useResources } from "../booking-model.js";
import { useI18n } from "../i18n.js";
import { businessQuery, locationsQuery, servicesAtQuery, stayAvailabilityQuery, write } from "../queries.js";
import { daysBetween } from "../stay-calendar.js";
import { bookingName, formatDay, Row, useBookingAction } from "./booking-ui.js";
import { CustomerFields, useCustomerChoice } from "./CustomerFields.js";

// Las estadías (alojamiento) en el detalle de una reserva y en los formularios de nueva estadía y mover.

/** Un monto en la moneda del negocio; sin precio, el aviso. */
export function useMoney(): (minor: number | null, currency?: string) => string {
  const { t } = useI18n();
  const business = useQuery(businessQuery).data?.currency;
  return (minor, currency) => (minor == null ? t.stay.noPrice : formatMoney(minor, (currency ?? business ?? "CLP") as CurrencyCode));
}

/** Las filas del detalle de una estadía: entrada, salida, noches, habitación y precio. */
export function StayRows({ booking, multiSite }: { booking: MerchantBooking; multiSite: boolean }) {
  const { t, locale } = useI18n();
  const p = t.stay.panel;
  const money = useMoney();
  return (
    <>
      <Row label={p.checkIn}>
        <span className="block first-letter:uppercase">{formatDay(booking.date, locale)}</span>
        <span className="block tabular-nums">{booking.time}</span>
      </Row>
      <Row label={p.checkOut}>
        <span className="block first-letter:uppercase">{booking.endDate ? formatDay(booking.endDate, locale) : "—"}</span>
        <span className="block tabular-nums">{booking.endTime}</span>
      </Row>
      <Row label={p.nights}>{booking.nights ?? "—"}</Row>
      <Row label={p.roomType}>{booking.service.name}</Row>
      <Row label={p.room}>{booking.staff?.name ?? "—"}</Row>
      {multiSite ? <Row label={t.sites.where}>{booking.location.name}</Row> : null}
      <Row label={p.guests}>{booking.partySize}</Row>
      <Row label={p.perNight}>{money(booking.unitPrice)}</Row>
      <Row label={p.total}>{money(booking.totalPrice)}</Row>
    </>
  );
}

// ---------------------------------------------------------------------
// Fechas, huéspedes y búsqueda de habitaciones libres
// ---------------------------------------------------------------------

interface StayDates {
  checkIn: string;
  checkOut: string;
  /** huéspedes, tal como se escribe */
  guests: string;
}

interface Probe {
  serviceId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  bookingId?: string;
  locationId?: string;
}

/** Huéspedes válidos (1–20) o undefined mientras el campo está vacío o mal escrito. */
function guestsNumber(guests: string): number | undefined {
  return /^\d+$/.test(guests.trim()) && Number(guests) >= 1 && Number(guests) <= 20 ? Number(guests) : undefined;
}

/** Lo que está mal en las fechas y los huéspedes antes de buscar (el servidor vuelve a comprobarlo). */
function datesProblem(v: StayDates, f: { datesRequired: string; datesOrder: string; datesRange: string }): string | undefined {
  if (!v.checkIn || !v.checkOut) return f.datesRequired;
  const nights = daysBetween(v.checkIn, v.checkOut);
  if (nights < 1) return f.datesOrder;
  if (nights > 60) return f.datesRange;
  return undefined;
}

function DatesFields({
  idPrefix,
  value,
  onChange,
  errors,
}: {
  idPrefix: string;
  value: StayDates;
  onChange: (patch: Partial<StayDates>) => void;
  errors: { dates?: string; guests?: string };
}) {
  const { t } = useI18n();
  const f = t.stay.form;
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <Field id={`${idPrefix}-in`} label={f.checkIn}>
        <Input id={`${idPrefix}-in`} type="date" value={value.checkIn} onChange={(e) => onChange({ checkIn: e.target.value })} />
      </Field>
      <Field id={`${idPrefix}-out`} label={f.checkOut} error={errors.dates}>
        <Input id={`${idPrefix}-out`} type="date" value={value.checkOut} aria-invalid={!!errors.dates} onChange={(e) => onChange({ checkOut: e.target.value })} />
      </Field>
      <Field id={`${idPrefix}-guests`} label={f.guests} error={errors.guests}>
        <Input
          id={`${idPrefix}-guests`}
          type="number"
          min={1}
          max={20}
          value={value.guests}
          aria-invalid={!!errors.guests}
          onChange={(e) => onChange({ guests: e.target.value })}
        />
      </Field>
    </div>
  );
}

/** Lo que encontró la búsqueda: habitaciones libres con el total, o por qué no hay y otras fechas. */
function Results({
  query,
  roomId,
  onRoom,
  onAlternative,
  error,
}: {
  query: { isPending: boolean; isError: boolean; data?: StayAvailability };
  roomId: string;
  onRoom: (id: string) => void;
  onAlternative: (a: { checkIn: string; checkOut: string }) => void;
  error?: string;
}) {
  const { t, locale } = useI18n();
  const f = t.stay.form;
  const money = useMoney();
  if (query.isPending) return <p className="text-sm text-muted">{f.loading}</p>;
  if (query.isError || !query.data) return <p className="text-sm text-danger">{t.common.loadError}</p>;
  const r = query.data;
  const day = (d: string) => formatDay(d, locale, { day: "numeric", month: "short" });

  if (r.rooms.length === 0) {
    return (
      <div className="flex flex-col gap-3" role="status">
        <p className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">{reasonText(t.stay.reasons, r.reason)}</p>
        {r.alternatives.length ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-semibold">{f.alternatives}</legend>
            <div className="flex flex-wrap gap-2">
              {r.alternatives.map((a) => (
                <Button key={a.checkIn} variant="outline" size="sm" onClick={() => onAlternative(a)}>
                  {f.alternative(day(a.checkIn), day(a.checkOut), t.stay.nights(a.nights))}
                </Button>
              ))}
            </div>
          </fieldset>
        ) : null}
      </div>
    );
  }

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-semibold">{f.freeRooms}</legend>
      <p className="text-sm font-semibold">
        {f.summary(t.stay.nights(r.nights), r.unitPrice == null ? null : money(r.unitPrice, r.currency), r.totalPrice == null ? null : money(r.totalPrice, r.currency))}
      </p>
      <p className="text-sm text-muted">{f.times(r.checkInTime, r.checkOutTime)}</p>
      <div className="flex flex-col gap-1.5">
        <label className="flex items-start gap-2.5 rounded-lg border border-line px-3 py-2 text-sm">
          <input type="radio" name="stay-room" className="mt-0.5 accent-[var(--ui-accent)]" checked={roomId === ""} onChange={() => onRoom("")} />
          <span>
            <span className="font-semibold">{f.anyRoom}</span>
            <span className="block text-muted">{f.anyRoomHint}</span>
          </span>
        </label>
        {r.rooms.map((room) => (
          <label key={room.id} className="flex items-center gap-2.5 rounded-lg border border-line px-3 py-2 text-sm">
            <input type="radio" name="stay-room" className="accent-[var(--ui-accent)]" checked={roomId === room.id} onChange={() => onRoom(room.id)} />
            {f.roomOption(room.name, room.capacityMax)}
          </label>
        ))}
      </div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
    </fieldset>
  );
}

/** El motivo traducido; uno que no conocemos se explica como "sin lugar". */
function reasonText(reasons: Record<string, string>, reason?: string): string {
  return (reason && reasons[reason]) || reasons.fully_booked;
}

// ---------------------------------------------------------------------
// Mover una estadía
// ---------------------------------------------------------------------

export function MoveStayForm({ booking, onDone, onBack }: { booking: MerchantBooking; onDone: () => void; onBack: () => void }) {
  const { t } = useI18n();
  const f = t.stay.form;
  const [dates, setDates] = useState<StayDates>({ checkIn: booking.date, checkOut: booking.endDate ?? addDays(booking.date, 1), guests: String(booking.partySize) });
  const [probe, setProbe] = useState<Probe | null>(null);
  const [roomId, setRoomId] = useState("");
  const [errors, setErrors] = useState<{ dates?: string; guests?: string; search?: string }>({});
  const avail = useQuery({ ...stayAvailabilityQuery(probe ?? { serviceId: "", checkIn: "", checkOut: "", guests: 1 }), enabled: !!probe });
  const rooms = avail.data?.rooms ?? [];
  const chosen = rooms.some((r) => r.id === roomId) ? roomId : "";

  const change = (patch: Partial<StayDates>) => {
    setDates((d) => ({ ...d, ...patch }));
    setProbe(null);
    setErrors({});
  };
  const search = (next: StayDates = dates) => {
    const problem = datesProblem(next, f);
    const guests = guestsNumber(next.guests);
    setErrors({ dates: problem, guests: guests === undefined ? f.guestsRange : undefined });
    if (problem || guests === undefined) return;
    setProbe({ serviceId: booking.service.id, checkIn: next.checkIn, checkOut: next.checkOut, guests, bookingId: booking.id });
  };

  const move = useBookingAction(
    () =>
      write<MerchantBooking>("POST", `/api/merchant/stays/${booking.id}/reschedule`, {
        checkIn: probe!.checkIn,
        checkOut: probe!.checkOut,
        guests: probe!.guests,
        roomId: chosen || null,
      }),
    f.moved,
    onDone,
  );

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!probe || rooms.length === 0) return setErrors({ search: f.searchFirst });
        move.mutate(undefined);
      }}
      noValidate
    >
      <div className="flex flex-col gap-1">
        <h3 className="text-lg font-semibold">{f.moveTitle}</h3>
        <p className="text-sm text-muted">
          {bookingName(booking)} · {booking.service.name} · {t.stay.panel.list(booking.date, booking.endDate ?? "", t.stay.nights(booking.nights ?? 1), t.stay.guests(booking.partySize))}
        </p>
      </div>
      <DatesFields idPrefix="move" value={dates} onChange={change} errors={errors} />
      <Button variant="outline" className="self-start" onClick={() => search()}>
        {f.search}
      </Button>
      {probe ? (
        <Results
          query={avail}
          roomId={chosen}
          onRoom={setRoomId}
          onAlternative={(a) => {
            const next = { ...dates, checkIn: a.checkIn, checkOut: a.checkOut };
            setDates(next);
            search(next);
          }}
          error={errors.search}
        />
      ) : errors.search ? (
        <p className="text-sm text-danger">{errors.search}</p>
      ) : null}
      <p className="text-sm text-muted">{t.agenda.notifies}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="brand" disabled={move.isPending}>
          {f.move}
        </Button>
        <Button variant="outline" onClick={onBack}>
          {t.agenda.keep}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------
// Nueva estadía
// ---------------------------------------------------------------------

/** Tipo inicial: el primero que incluya la habitación donde se hizo clic. */
function pickType(types: Service[], roomId?: string): string | undefined {
  return (roomId ? types.find((s) => s.staffIds.includes(roomId)) : undefined)?.id ?? types[0]?.id;
}

/** Estadía hecha por el equipo: fechas, huéspedes, habitación libre y cliente (existente o nuevo). */
export function NewStayForm({
  initial,
  onDone,
}: {
  /** `roomId`: la habitación donde se hizo clic; `locationId`: el sitio donde se atiende (con varios, se puede cambiar) */
  initial: { checkIn: string; roomId?: string; locationId: string | null };
  onDone: (b: MerchantBooking) => void;
}) {
  const { t } = useI18n();
  const a = t.agenda;
  const f = t.stay.form;
  const sites = useQuery(locationsQuery).data?.items ?? [];
  const [locationId, setLocationId] = useState(initial.locationId);
  const types = (useQuery(servicesAtQuery(locationId)).data ?? []).filter((s) => s.active && s.staffIds.length > 0);
  const [serviceId, setServiceId] = useState("");
  const service = types.find((s) => s.id === (serviceId || pickType(types, initial.roomId)));
  const [dates, setDates] = useState<StayDates>({ checkIn: initial.checkIn, checkOut: addDays(initial.checkIn, 1), guests: "1" });
  const [probe, setProbe] = useState<Probe | null>(null);
  const [roomId, setRoomId] = useState(initial.roomId ?? "");
  const customer = useCustomerChoice();
  const [notes, setNotes] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const preferred = useResources().find((r) => r.id === initial.roomId);
  const avail = useQuery({ ...stayAvailabilityQuery(probe ?? { serviceId: "", checkIn: "", checkOut: "", guests: 1 }), enabled: !!probe });
  const rooms = avail.data?.rooms ?? [];
  const chosen = rooms.some((r) => r.id === roomId) ? roomId : "";

  const change = (patch: Partial<StayDates>) => {
    setDates((d) => ({ ...d, ...patch }));
    setProbe(null);
    setErrors({});
  };
  const search = (next: StayDates = dates) => {
    const problem = datesProblem(next, f);
    const guests = guestsNumber(next.guests);
    setErrors({ ...(problem ? { dates: problem } : {}), ...(guests === undefined ? { guests: f.guestsRange } : {}) });
    if (problem || guests === undefined || !service) return;
    setProbe({ serviceId: service.id, checkIn: next.checkIn, checkOut: next.checkOut, guests, ...(locationId ? { locationId } : {}) });
  };

  const create = useBookingAction(
    () =>
      write<MerchantBooking>("POST", "/api/merchant/stays", {
        serviceId: service!.id,
        ...(locationId ? { locationId } : {}),
        checkIn: probe!.checkIn,
        checkOut: probe!.checkOut,
        guests: probe!.guests,
        roomId: chosen || null,
        notes: notes.trim() || null,
        customer: customer.body(),
      }),
    f.created,
    onDone,
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!probe || rooms.length === 0) next.search = f.searchFirst;
    Object.assign(next, customer.problems());
    setErrors(next);
    if (Object.keys(next).length === 0 && service) create.mutate(undefined);
  };

  const changeSite = (id: string) => {
    setLocationId(id);
    setServiceId("");
    setRoomId("");
    setProbe(null);
  };

  return (
    <form className="flex flex-col gap-6" onSubmit={submit} noValidate>
      {sites.length > 1 ? (
        <Field id="new-site" label={t.sites.where}>
          <Select id="new-site" value={locationId ?? sites[0].id} onChange={(e) => changeSite(e.target.value)}>
            {sites.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {types.length === 0 ? (
        <p className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">{f.noRoomTypes}</p>
      ) : (
        <Field id="new-type" label={f.roomType}>
          <Select
            id="new-type"
            value={service?.id ?? ""}
            onChange={(e) => {
              setServiceId(e.target.value);
              setRoomId("");
              setProbe(null);
            }}
          >
            {types.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <DatesFields idPrefix="new" value={dates} onChange={change} errors={errors} />
      <Button variant="outline" className="self-start" disabled={!service} onClick={() => search()}>
        {f.search}
      </Button>
      {probe ? (
        <>
          {preferred && avail.data && rooms.length > 0 && !rooms.some((r) => r.id === preferred.id) ? (
            <p className="text-sm text-muted">{f.preferredBusy(preferred.name)}</p>
          ) : null}
          <Results
            query={avail}
            roomId={chosen}
            onRoom={setRoomId}
            onAlternative={(alt) => {
              const next = { ...dates, checkIn: alt.checkIn, checkOut: alt.checkOut };
              setDates(next);
              search(next);
            }}
            error={errors.search}
          />
        </>
      ) : errors.search ? (
        <p className="text-sm text-danger">{errors.search}</p>
      ) : null}

      <CustomerFields choice={customer} errors={errors} />

      <Field id="new-notes" label={a.notes} hint={t.cfg.common.optional}>
        <Textarea id="new-notes" rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <p className="text-sm text-muted">{a.notifies}</p>
      <Button type="submit" variant="brand" className="self-start" disabled={create.isPending || !service}>
        {f.save}
      </Button>
    </form>
  );
}
