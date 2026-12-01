import { useQuery } from "@tanstack/react-query";
import type { MerchantBooking, Service } from "@hablahora/contracts";
import { Button, cn, ConfirmDialog, Field, Input, Select, Textarea } from "@hablahora/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { hasStarted } from "../agenda.js";
import { hasEnded } from "../stay-calendar.js";
import { ApiError } from "../api.js";
import { useI18n } from "../i18n.js";
import { useBookingModel, useResources } from "../booking-model.js";
import { availabilityQuery, locationsQuery, servicesAtQuery, write } from "../queries.js";
import { useStaffLabel } from "../staff-label.js";
import { bookingName, formatDay, Row, StatusBadge, useBookingAction } from "./booking-ui.js";
import { CustomerFields, useCustomerChoice } from "./CustomerFields.js";
import { MoveStayForm, StayRows } from "./StayPanel.js";

// ---------------------------------------------------------------------
// Lo que comparten el detalle y los formularios está en booking-ui.tsx
// ---------------------------------------------------------------------

export { BLOCK_TONE, bookingName, formatDay, Row, STATUS_TONE, StatusBadge, useBookingAction } from "./booking-ui.js";

// ---------------------------------------------------------------------
// Detalle de una reserva
// ---------------------------------------------------------------------

/** Detalle y acciones de una reserva: confirmar, atendida / no vino, mover, cancelar. */
export function BookingDetails({
  booking,
  timezone,
  onChange,
  onClose,
}: {
  booking: MerchantBooking;
  timezone: string;
  /** la reserva tal como quedó después de confirmar o marcar su estado */
  onChange: (b: MerchantBooking) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  const staffLabel = useStaffLabel();
  const [mode, setMode] = useState<"view" | "move" | "cancel">("view");
  const [reason, setReason] = useState("");
  const multiSite = (useQuery(locationsQuery).data?.items.length ?? 0) > 1;
  const stay = useBookingModel() === "stay";
  const id = booking.id;

  const confirm = useBookingAction(() => write<MerchantBooking>("POST", `/api/merchant/bookings/${id}/confirm`), a.confirmed, onChange);
  const status = useBookingAction(
    (s: "completed" | "no_show") => write<MerchantBooking>("POST", `/api/merchant/bookings/${id}/status`, { status: s }),
    a.statusSaved,
    onChange,
  );
  const cancel = useBookingAction(
    () => write<MerchantBooking>("POST", `/api/merchant/bookings/${id}/cancel`, { reason: reason.trim() || null }),
    a.cancelled,
    onClose,
  );

  if (mode === "move") {
    return stay ? (
      <MoveStayForm booking={booking} onDone={onClose} onBack={() => setMode("view")} />
    ) : (
      <MoveForm booking={booking} onDone={onClose} onBack={() => setMode("view")} />
    );
  }

  const active = ["hold", "pending", "confirmed"].includes(booking.status);
  // las horas de una reserva son su inicio; en una estadía, la entrada (y la salida es `endDate` + `endTime`)
  const started = hasStarted(booking, timezone);
  const ended = stay && hasEnded(booking, timezone);
  const busy = confirm.isPending || status.isPending || cancel.isPending;
  const c = booking.customer;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={booking.status} />
          <span className="text-sm text-muted">{a.source[booking.source] ?? booking.source}</span>
        </div>
        <p className="text-2xl font-display font-bold">{bookingName(booking) ?? a.noContact}</p>
        {booking.guestName && c?.name ? <p className="text-sm text-muted">{a.bookedBy(c.name)}</p> : null}
      </div>
      <dl className="flex flex-col divide-y divide-line">
        {stay ? (
          <StayRows booking={booking} multiSite={multiSite} />
        ) : (
          <>
            <Row label={a.when}>
              <span className="block first-letter:uppercase">{formatDay(booking.date, locale)}</span>
              <span className="block tabular-nums">
                {booking.time}–{booking.endTime}
              </span>
            </Row>
            <Row label={a.service}>{booking.service.name}</Row>
            {multiSite ? <Row label={t.sites.where}>{booking.location.name}</Row> : null}
            {booking.partySize > 1 ? <Row label={a.people}>{booking.partySize}</Row> : null}
            <Row label={staffLabel.one}>{booking.staff?.name ?? "—"}</Row>
          </>
        )}
        <Row label={a.contact}>
          {c?.phone || c?.email ? (
            <span className="flex flex-col">
              {c.phone ? <a href={`tel:${c.phone}`} className="tabular-nums underline-offset-4 hover:underline">{c.phone}</a> : null}
              {c.email ? <a href={`mailto:${c.email}`} className="underline-offset-4 hover:underline">{c.email}</a> : null}
            </span>
          ) : (
            <span className="text-muted">{a.noContact}</span>
          )}
        </Row>
        {booking.notes ? <Row label={a.notes}>{booking.notes}</Row> : null}
      </dl>
      {booking.conversationId ? (
        <Link
          to="/conversaciones/$id"
          params={{ id: booking.conversationId }}
          className="self-start text-sm font-semibold text-brand-text underline-offset-4 hover:underline"
        >
          {t.inbox.openConversation}
        </Link>
      ) : null}

      {mode === "cancel" ? (
        <form
          className="flex flex-col gap-4 rounded-2xl border border-line p-4"
          onSubmit={(e) => {
            e.preventDefault();
            cancel.mutate(undefined);
          }}
        >
          <h3 className="font-semibold">{a.cancelTitle}</h3>
          <Field id="cancel-reason" label={a.cancelReason} hint={a.cancelReasonHint}>
            <Textarea id="cancel-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <p className="text-sm text-muted">{a.notifies}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="brand" disabled={busy}>
              {a.cancelSubmit}
            </Button>
            <Button variant="outline" onClick={() => setMode("view")}>
              {a.keep}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          {booking.status === "pending" || booking.status === "hold" ? (
            <Button variant="brand" disabled={busy} onClick={() => confirm.mutate(undefined)}>
              {a.confirm}
            </Button>
          ) : null}
          {/* en una estadía, atendida solo cuando termina (la salida) y no llegó desde la entrada */}
          {(stay ? ended : started) && ["pending", "confirmed", "completed", "no_show"].includes(booking.status) ? (
            <Button variant="outline" disabled={busy || booking.status === "completed"} onClick={() => status.mutate("completed")}>
              {a.markCompleted}
            </Button>
          ) : null}
          {started && ["pending", "confirmed", "completed", "no_show"].includes(booking.status) ? (
            <Button variant="outline" disabled={busy || booking.status === "no_show"} onClick={() => status.mutate("no_show")}>
              {stay ? t.stay.panel.noShow : a.markNoShow}
            </Button>
          ) : null}
          {booking.status === "pending" || booking.status === "confirmed" ? (
            <Button variant="outline" disabled={busy} onClick={() => setMode("move")}>
              {a.move}
            </Button>
          ) : null}
          {active ? (
            <Button variant="ghost" className="text-danger" disabled={busy} onClick={() => setMode("cancel")}>
              {a.cancel}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------
// Elegir día, profesional y hora (mover y nueva reserva)
// ---------------------------------------------------------------------

interface Slot {
  date: string;
  staffId: string;
  time: string;
  outsideHours: boolean;
  /** personas, tal como se escribe (solo se pide en mesas) */
  party: string;
}

/** Personas válidas (1–50) o undefined mientras el campo está vacío o mal escrito. */
function partyNumber(party: string): number | undefined {
  return /^\d+$/.test(party.trim()) && Number(party) >= 1 && Number(party) <= 50 ? Number(party) : undefined;
}

function SlotPicker({
  idPrefix,
  service,
  value,
  onChange,
  bookingId,
  locationId,
  allowAnyStaff,
  error,
}: {
  idPrefix: string;
  service: Service | undefined;
  value: Slot;
  onChange: (v: Slot) => void;
  bookingId?: string;
  /** sitio de la reserva nueva (al mover, el servidor usa el de la reserva) */
  locationId?: string;
  allowAnyStaff: boolean;
  error?: string;
}) {
  const { t } = useI18n();
  const a = t.agenda;
  const staffLabel = useStaffLabel();
  const table = useBookingModel() === "table";
  const doers = useResources().filter((s) => s.active && service?.staffIds.includes(s.id));
  const party = partyNumber(value.party);
  const free = useQuery({
    ...availabilityQuery({
      serviceId: service?.id ?? "",
      date: value.date,
      staffId: value.staffId || undefined,
      bookingId,
      locationId,
      // solo las mesas dependen del grupo; así las URLs de profesionales no cambian
      partySize: table ? party : undefined,
    }),
    enabled: !!service && !!value.date && !value.outsideHours && (!table || party !== undefined),
  });
  const set = (patch: Partial<Slot>) => onChange({ ...value, ...patch });

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id={`${idPrefix}-date`} label={a.date}>
          <Input id={`${idPrefix}-date`} type="date" value={value.date} onChange={(e) => set({ date: e.target.value, time: "" })} />
        </Field>
        <Field id={`${idPrefix}-staff`} label={staffLabel.one}>
          <Select id={`${idPrefix}-staff`} value={value.staffId} onChange={(e) => set({ staffId: e.target.value, time: "" })}>
            {allowAnyStaff ? <option value="">{a.anyStaff}</option> : null}
            {doers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        {table ? (
          <Field id={`${idPrefix}-party`} label={a.people}>
            <Input
              id={`${idPrefix}-party`}
              type="number"
              min={1}
              max={50}
              value={value.party}
              onChange={(e) => set({ party: e.target.value, time: "" })}
            />
          </Field>
        ) : null}
      </div>
      <label className="flex items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 accent-[var(--ui-accent)]"
          checked={value.outsideHours}
          onChange={(e) => set({ outsideHours: e.target.checked, time: "" })}
        />
        <span>
          <span className="font-semibold">{a.outsideHours}</span>
          <span className="block text-muted">{a.outsideHoursHint}</span>
        </span>
      </label>
      {value.outsideHours ? (
        <Field id={`${idPrefix}-time`} label={a.time} error={error}>
          <Input id={`${idPrefix}-time`} type="time" step={300} value={value.time} onChange={(e) => set({ time: e.target.value })} />
        </Field>
      ) : (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-semibold">{a.freeTimes}</legend>
          {!service || free.isPending ? (
            <p className="text-sm text-muted">{t.common.loading}</p>
          ) : free.isError ? (
            <p className="text-sm text-danger">{t.common.loadError}</p>
          ) : free.data.times.length === 0 ? (
            <p className="text-sm text-muted">{a.noFreeTimes}</p>
          ) : (
            <div className="flex max-h-56 flex-wrap gap-1.5 overflow-y-auto">
              {free.data.times.map((x) => (
                <button
                  key={x.time}
                  type="button"
                  aria-pressed={value.time === x.time}
                  onClick={() => set({ time: x.time })}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-sm tabular-nums focus-visible:outline-2 focus-visible:outline-accent",
                    value.time === x.time ? "border-ink bg-ink font-semibold text-bg" : "border-line hover:border-ink",
                  )}
                >
                  {x.time}
                </button>
              ))}
            </div>
          )}
          {error ? <p className="text-sm text-danger">{error}</p> : null}
        </fieldset>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------
// Mover
// ---------------------------------------------------------------------

function MoveForm({ booking, onDone, onBack }: { booking: MerchantBooking; onDone: () => void; onBack: () => void }) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  // se mueve dentro de su sitio: sus servicios (y quién los hace) son los de ese sitio
  const service = useQuery(servicesAtQuery(booking.location.id)).data?.find((s) => s.id === booking.service.id);
  const [slot, setSlot] = useState<Slot>({ date: booking.date, staffId: booking.staff?.id ?? "", time: "", outsideHours: false, party: String(booking.partySize) });
  const table = useBookingModel() === "table";
  const [error, setError] = useState<string>();
  const [confirmOutside, setConfirmOutside] = useState(false);
  const move = useBookingAction(
    () =>
      write<MerchantBooking>("POST", `/api/merchant/bookings/${booking.id}/reschedule`, {
        date: slot.date,
        time: slot.time,
        staffId: slot.staffId || null,
        outsideHours: slot.outsideHours,
        ...(table ? { partySize: partyNumber(slot.party) } : {}),
      }),
    a.moved,
    onDone,
  );

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!slot.time || (table && partyNumber(slot.party) === undefined)) return setError(a.pickTime);
        setError(undefined);
        // fuera de horario se pide confirmación: es una excepción que se hace a propósito
        if (slot.outsideHours) setConfirmOutside(true);
        else move.mutate(undefined);
      }}
    >
      <ConfirmDialog
        open={confirmOutside}
        onOpenChange={setConfirmOutside}
        title={a.outsideConfirmTitle}
        description={a.outsideConfirmBody(slot.time)}
        confirmLabel={a.move}
        cancelLabel={a.keep}
        onConfirm={() => {
          setConfirmOutside(false);
          move.mutate(undefined);
        }}
      />
      <div className="flex flex-col gap-1">
        <h3 className="text-lg font-semibold">{a.moveTitle}</h3>
        <p className="text-sm text-muted">
          {bookingName(booking)} · {booking.service.name} ·{" "}
          {formatDay(booking.date, locale, { weekday: "short", day: "numeric", month: "short" })} {booking.time}
        </p>
      </div>
      <SlotPicker idPrefix="move" service={service} value={slot} onChange={setSlot} bookingId={booking.id} allowAnyStaff={false} error={error} />
      <p className="text-sm text-muted">{a.notifies}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="brand" disabled={move.isPending}>
          {a.move}
        </Button>
        <Button variant="outline" onClick={onBack}>
          {a.keep}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------
// Nueva reserva
// ---------------------------------------------------------------------

/** Reserva hecha por el equipo: servicio, profesional, hora y cliente (existente o nuevo). */
export function NewBookingForm({
  initial,
  onDone,
}: {
  /** `locationId`: el sitio donde se atiende (con varios, se puede cambiar) */
  initial: { date: string; staffId?: string; time?: string; locationId: string | null };
  onDone: (b: MerchantBooking) => void;
}) {
  const { t } = useI18n();
  const a = t.agenda;
  const sites = useQuery(locationsQuery).data?.items ?? [];
  const [locationId, setLocationId] = useState(initial.locationId);
  const services = (useQuery(servicesAtQuery(locationId)).data ?? []).filter((s) => s.active && s.staffIds.length > 0);
  const [serviceId, setServiceId] = useState("");
  const service = services.find((s) => s.id === (serviceId || pickService(services, initial.staffId)));
  const table = useBookingModel() === "table";
  const [slot, setSlot] = useState<Slot>({
    date: initial.date,
    staffId: initial.staffId ?? "",
    time: initial.time ?? "",
    outsideHours: false,
    // una mesa se reserva para un grupo: de a dos por defecto
    party: table ? "2" : "1",
  });
  const customer = useCustomerChoice();
  const [notes, setNotes] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [confirmOutside, setConfirmOutside] = useState(false);

  const create = useBookingAction(
    () =>
      write<MerchantBooking>("POST", "/api/merchant/bookings", {
        serviceId: service!.id,
        ...(locationId ? { locationId } : {}),
        date: slot.date,
        time: slot.time,
        staffId: slot.staffId || null,
        outsideHours: slot.outsideHours,
        ...(table ? { partySize: partyNumber(slot.party) } : {}),
        notes: notes.trim() || null,
        customer: customer.body(),
      }),
    a.created,
    onDone,
  );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!slot.time || (table && partyNumber(slot.party) === undefined)) next.time = a.pickTime;
    Object.assign(next, customer.problems());
    setErrors(next);
    if (Object.keys(next).length === 0 && service) {
      // fuera de horario se pide confirmación: es una excepción que se hace a propósito
      if (slot.outsideHours) setConfirmOutside(true);
      else send();
    }
  };

  const send = () =>
    create.mutate(undefined, {
      onError: (err) => {
        if (err instanceof ApiError && err.reason === "invalid_customer") setErrors({ phone: a.errors.invalid_customer });
      },
    });

  // si el profesional elegido no hace el servicio, se vuelve a "el primero libre"
  const changeService = (id: string) => {
    setServiceId(id);
    const s = services.find((x) => x.id === id);
    setSlot((v) => ({ ...v, time: "", staffId: s && v.staffId && !s.staffIds.includes(v.staffId) ? "" : v.staffId }));
  };

  // otro sitio: otros servicios, y vuelve a "el primero libre"
  const changeSite = (id: string) => {
    setLocationId(id);
    setServiceId("");
    setSlot((v) => ({ ...v, time: "", staffId: "" }));
  };

  return (
    <form className="flex flex-col gap-6" onSubmit={submit} noValidate>
      <ConfirmDialog
        open={confirmOutside}
        onOpenChange={setConfirmOutside}
        title={a.outsideConfirmTitle}
        description={a.outsideConfirmBody(slot.time)}
        confirmLabel={a.save}
        cancelLabel={a.keep}
        onConfirm={() => {
          setConfirmOutside(false);
          send();
        }}
      />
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
      <Field id="new-service" label={a.service}>
        <Select id="new-service" value={service?.id ?? ""} onChange={(e) => changeService(e.target.value)}>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.durationMin} {t.cfg.common.minutes}
            </option>
          ))}
        </Select>
      </Field>
      <SlotPicker
        idPrefix="new"
        service={service}
        value={slot}
        onChange={setSlot}
        locationId={locationId ?? undefined}
        allowAnyStaff
        error={errors.time}
      />

      <CustomerFields choice={customer} errors={errors} />

      <Field id="new-notes" label={a.notes} hint={t.cfg.common.optional}>
        <Textarea id="new-notes" rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <p className="text-sm text-muted">{a.notifies}</p>
      <Button type="submit" variant="brand" className="self-start" disabled={create.isPending || !service}>
        {a.save}
      </Button>
    </form>
  );
}

/** Servicio inicial: el primero que haga el profesional de la columna donde se hizo clic. */
function pickService(services: Service[], staffId?: string): string | undefined {
  return (staffId ? services.find((s) => s.staffIds.includes(staffId)) : undefined)?.id ?? services[0]?.id;
}
