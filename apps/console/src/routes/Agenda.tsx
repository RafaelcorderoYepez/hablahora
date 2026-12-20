import { useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { AgendaBooking, DayAgenda, MerchantBooking } from "@hablahora/contracts";
import { Button, cn, ConfirmDialog, Input, Select, Sheet } from "@hablahora/ui";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { toast } from "sonner";
import {
  addDays,
  dropStart,
  formatWeekRange,
  hourMarks,
  isOutside,
  minuteToDateTime,
  minuteAt,
  minutesNowIn,
  minuteToTime,
  overlapsOther,
  offHours,
  placeBlocks,
  toPercent,
  todayIn,
  visibleRange,
  weekDays,
  weekVisibleRange,
  type MinuteRange,
} from "../agenda.js";
import { PageHeader, useSite } from "../components/AppShell.js";
import { BookingDetails, BLOCK_TONE, bookingName, formatDay, NewBookingForm, STATUS_TONE, useBookingAction } from "../components/BookingPanel.js";
import { Loaded } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { agendaQuery, businessQuery, staffQuery, write } from "../queries.js";
import { siteColor } from "../site.js";
import { useBookingModel } from "../booking-model.js";
import { useStaffLabel } from "../staff-label.js";

/** Alto de una hora en la grilla. */
const HOUR_PX = 72;

/** Agenda: del día (una columna por profesional) o de la semana (una pestaña por profesional, una columna por día). */
export function AgendaPage({ date: dateParam, view: viewParam }: { date?: string; view?: "day" | "week" }) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  const navigate = useNavigate();
  const business = useQuery(businessQuery);
  const timezone = business.data?.timezone;
  const today = timezone ? todayIn(timezone) : undefined;
  const date = dateParam ?? today;
  const { items: sites, current } = useSite();
  const model = useBookingModel();
  // "" = toda la empresa
  const [site, setSite] = useState("");
  // sin vista elegida: la semana si atiende una sola persona, el día si son varias (las mesas, siempre el día)
  const staffList = useQuery({ ...staffQuery, enabled: model === "staff" && !viewParam });
  const canWeek = model === "staff";
  const defaultView: "day" | "week" | undefined =
    model !== "staff" ? "day" : staffList.isPending ? undefined : staffList.data ? (staffList.data.filter((s) => s.active).length <= 1 ? "week" : "day") : "day";
  const view: "day" | "week" | undefined = canWeek ? (viewParam ?? defaultView) : "day";
  const week = view === "week";
  const shown = date ? (week ? weekDays(date) : [date]) : [];
  const days = useQueries({
    queries: shown.map((d) => ({ ...agendaQuery(d, site || undefined), enabled: !!date && view !== undefined })),
  });
  const [open, setOpen] = useState<MerchantBooking | null>(null);
  const [creating, setCreating] = useState<{ staffId?: string; time?: string; date?: string } | null>(null);
  // dónde se atiende una reserva nueva: el sitio filtrado; si no, el elegido arriba si la persona atiende ahí; si no, uno suyo
  const newBookingSite = (staffId?: string): string | null => {
    if (site) return site;
    const theirs = days[0]?.data?.staff.find((s) => s.id === staffId)?.locationIds ?? [];
    if (!staffId || !current || theirs.includes(current.id)) return current?.id ?? null;
    return theirs[0] ?? current.id;
  };

  const go = (d: string, v: "day" | "week" | undefined = viewParam) =>
    void navigate({ to: "/agenda", search: { ...(d === today ? {} : { date: d }), ...(v ? { view: v } : {}) } });
  const step = week ? 7 : 1;
  const inToday = !!today && shown.includes(today);

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={a.title} subtitle={week ? a.subtitleWeek : a.subtitle} />
        <Button variant="brand" onClick={() => setCreating({})} disabled={!date}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {a.newBooking}
        </Button>
      </div>

      {date ? (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          <Button variant="outline" size="icon" aria-label={week ? a.prevWeek : a.prevDay} onClick={() => go(addDays(date, -step))}>
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button variant="outline" onClick={() => today && go(today)} disabled={inToday}>
            {a.today}
          </Button>
          <Button variant="outline" size="icon" aria-label={week ? a.nextWeek : a.nextDay} onClick={() => go(addDays(date, step))}>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Button>
          <h2 className="min-w-0 flex-1 px-2 text-lg font-semibold first-letter:uppercase">
            {week ? formatWeekRange(shown, locale) : formatDay(date, locale)}
          </h2>
          {canWeek && view ? (
            <div role="group" aria-label={a.viewLabel} className="inline-flex overflow-hidden rounded-lg border border-line">
              {(["day", "week"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={view === v}
                  onClick={() => go(date, v)}
                  className={cn("px-3 py-2 text-sm font-semibold", view === v ? "bg-brand text-brand-ink" : "bg-surface text-muted hover:text-ink")}
                >
                  {v === "day" ? a.viewDay : a.viewWeek}
                </button>
              ))}
            </div>
          ) : null}
          <label className="sr-only" htmlFor="agenda-date">
            {a.date}
          </label>
          <Input id="agenda-date" type="date" className="w-auto" value={date} onChange={(e) => e.target.value && go(e.target.value)} />
          {sites.length > 1 ? (
            <>
              <label className="sr-only" htmlFor="agenda-site">
                {t.sites.filter}
              </label>
              <Select id="agenda-site" className="w-auto" value={site} onChange={(e) => setSite(e.target.value)}>
                <option value="">{t.sites.all}</option>
                {sites.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </Select>
            </>
          ) : null}
        </div>
      ) : null}

      {date && timezone && view ? (
        days.some((q) => q.isPending || q.isError) ? (
          <Loaded query={(days.find((q) => q.isError) ?? days.find((q) => q.isPending))!}>{() => null}</Loaded>
        ) : week ? (
          <WeekGrid
            days={days.map((q) => q.data!)}
            today={today}
            timezone={timezone}
            onOpen={setOpen}
            onCreate={(staffId, time, d) => setCreating({ staffId, time, date: d })}
          />
        ) : (
          <DayGrid
            day={days[0]!.data!}
            isToday={days[0]!.data!.date === today}
            timezone={timezone}
            onOpen={setOpen}
            onCreate={(staffId, time) => setCreating({ staffId, time })}
          />
        )
      ) : (
        <Loaded query={business}>{() => null}</Loaded>
      )}

      <Sheet open={open !== null} onOpenChange={(o) => !o && setOpen(null)} title={a.details}>
        {open && timezone ? <BookingDetails key={open.id} booking={open} timezone={timezone} onChange={setOpen} onClose={() => setOpen(null)} /> : null}
      </Sheet>
      <Sheet open={creating !== null} onOpenChange={(o) => !o && setCreating(null)} title={a.newTitle}>
        {creating && date ? (
          <NewBookingForm
            key={`${creating.staffId}-${creating.date}-${creating.time}`}
            initial={{ date, ...creating, locationId: newBookingSite(creating.staffId) }}
            onDone={(b) => {
              setCreating(null);
              if (!shown.includes(b.date)) go(b.date);
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

function DayGrid({
  day,
  isToday,
  timezone,
  onOpen,
  onCreate,
}: {
  day: DayAgenda;
  isToday: boolean;
  timezone: string;
  onOpen: (b: AgendaBooking) => void;
  onCreate: (staffId: string, time: string) => void;
}) {
  const { t } = useI18n();
  const a = t.agenda;
  const staffLabel = useStaffLabel();
  const table = useBookingModel() === "table";
  const range = visibleRange(day);
  const height = ((range.end - range.start) / 60) * HOUR_PX;
  const [mobileStaff, setMobileStaff] = useState(day.staff[0]?.id ?? "");
  const now = isToday ? minutesNowIn(timezone) : null;
  const { drag, pending, setPending, startDrag, suppressClick } = useDragMove([day], range);
  const pendingStaff = pending ? day.staff.find((s) => s.id === pending.staffId) : undefined;
  const target = pending ? minuteToDateTime(pending.date, pending.start) : null;
  const move = useMoveBooking();

  if (day.staff.length === 0) return <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{table ? a.noTables : a.noStaff}</p>;

  return (
    <div className="flex flex-col gap-4">
      {day.open.length === 0 ? <p className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">{a.closed}</p> : null}
      {/* en el teléfono, un profesional a la vez */}
      <div className="md:hidden">
        <label htmlFor="agenda-staff" className="mb-1.5 block text-sm font-semibold">
          {staffLabel.one}
        </label>
        <Select id="agenda-staff" value={mobileStaff} onChange={(e) => setMobileStaff(e.target.value)}>
          {day.staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <div className="flex min-w-full">
          <HoursColumn range={range} height={height} />
          {day.staff.map((s) => (
            <StaffColumn
              key={s.id}
              name={s.name}
              sites={day.locations.length > 1 ? day.locations.filter((l) => s.locationIds.includes(l.id)).map((l) => l.name) : []}
              siteIndex={(id) => day.locations.findIndex((l) => l.id === id)}
              showSite={day.locations.length > 1}
              windows={s.windows}
              bookings={day.bookings.filter((b) => b.staff?.id === s.id)}
              busy={(day.busy ?? []).filter((x) => x.resourceId === s.id)}
              range={range}
              height={height}
              now={now}
              className={cn(s.id !== mobileStaff && "hidden md:flex")}
              staffId={s.id}
              date={day.date}
              drag={drag}
              onGrab={startDrag}
              onOpen={(b) => !suppressClick.current && onOpen(b)}
              onCreate={(time) => !suppressClick.current && onCreate(s.id, time)}
            />
          ))}
        </div>
      </div>
      <MoveConfirm
        pending={pending}
        target={target}
        staffName={pendingStaff?.name}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending && target) {
            move.mutate({ bookingId: pending.booking.id, ...target, staffId: pending.staffId, outsideHours: pending.outside });
          }
          setPending(null);
        }}
      />
    </div>
  );
}

interface Pending {
  booking: AgendaBooking;
  staffId: string;
  date: string;
  start: number;
  outside: boolean;
}

/** Mover una reserva (atómico: lo decide el servidor, que también avisa al cliente). */
function useMoveBooking() {
  const { t } = useI18n();
  return useBookingAction(
    (m: { bookingId: string; date: string; time: string; staffId: string; outsideHours: boolean }) =>
      write<MerchantBooking>("POST", `/api/merchant/bookings/${m.bookingId}/reschedule`, {
        date: m.date,
        time: m.time,
        staffId: m.staffId,
        outsideHours: m.outsideHours,
      }),
    t.agenda.moved,
  );
}

/** Confirmación al soltar una reserva en otro lugar. En la semana el título dice también el día. */
function MoveConfirm({
  pending,
  target,
  staffName,
  withDay,
  onCancel,
  onConfirm,
}: {
  pending: Pending | null;
  target: { date: string; time: string } | null;
  staffName: string | undefined;
  withDay?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  const title =
    pending && staffName && target
      ? withDay
        ? a.dragTitleDay(staffName, formatDay(target.date, locale, { weekday: "long", day: "numeric", month: "long" }), target.time)
        : a.dragTitle(staffName, target.time)
      : "";
  return (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(o) => !o && onCancel()}
      title={title}
      description={
        pending && staffName
          ? [a.dragBody(bookingName(pending.booking) ?? "—", pending.booking.service.name), pending.outside ? a.dragOutside(staffName) : "", a.notifies]
              .filter(Boolean)
              .join(" ")
          : ""
      }
      confirmLabel={a.move}
      cancelLabel={a.keep}
      onConfirm={onConfirm}
    />
  );
}

/** La columna de horas de la izquierda. */
function HoursColumn({ range, height }: { range: MinuteRange; height: number }) {
  return (
    <div className="sticky left-0 z-10 w-14 flex-none border-r border-line bg-surface">
      <div className="h-11 border-b border-line" />
      <div className="relative" style={{ height }}>
        {hourMarks(range).map((m) => (
          <span
            key={m}
            className="absolute right-2 -translate-y-1/2 text-xs text-muted tabular-nums first:translate-y-0"
            style={{ top: `${toPercent(m, range)}%` }}
          >
            {minuteToTime(m)}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * Agenda de la semana: una pestaña por profesional y, debajo, sus 7 días (lunes a domingo).
 * Comparte columnas, arrastre y confirmación con la del día; arrastrar también cambia de día.
 */
function WeekGrid({
  days,
  today,
  timezone,
  onOpen,
  onCreate,
}: {
  days: DayAgenda[];
  today: string | undefined;
  timezone: string;
  onOpen: (b: AgendaBooking) => void;
  onCreate: (staffId: string, time: string, date: string) => void;
}) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  const staffLabel = useStaffLabel();
  const staff = days[0]?.staff ?? [];
  const [picked, setPicked] = useState("");
  const staffId = staff.some((s) => s.id === picked) ? picked : (staff[0]?.id ?? "");
  const person = staff.find((s) => s.id === staffId);
  const range = weekVisibleRange(days, staffId);
  const height = ((range.end - range.start) / 60) * HOUR_PX;
  const now = today && days.some((d) => d.date === today) ? minutesNowIn(timezone) : null;
  // en el teléfono, un día a la vez
  const [mobileDay, setMobileDay] = useState(today && days.some((d) => d.date === today) ? today : (days[0]?.date ?? ""));
  const shownDay = days.some((d) => d.date === mobileDay) ? mobileDay : (days[0]?.date ?? "");
  const { drag, pending, setPending, startDrag, suppressClick } = useDragMove(days, range);
  const target = pending ? minuteToDateTime(pending.date, pending.start) : null;
  const move = useMoveBooking();

  if (staff.length === 0 || !person) return <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{a.noStaff}</p>;

  return (
    <div className="flex flex-col gap-4">
      <div role="tablist" aria-label={a.staffTabs || staffLabel.one} className="flex gap-1 overflow-x-auto border-b border-line">
        {staff.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={s.id === staffId}
            onClick={() => setPicked(s.id)}
            className={cn(
              "-mb-px flex-none border-b-2 px-4 py-2 text-sm font-semibold",
              s.id === staffId ? "border-brand text-brand" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {s.name}
          </button>
        ))}
      </div>

      <div className="md:hidden">
        <label htmlFor="agenda-week-day" className="mb-1.5 block text-sm font-semibold">
          {a.date}
        </label>
        <Select id="agenda-week-day" value={shownDay} onChange={(e) => setMobileDay(e.target.value)}>
          {days.map((d) => (
            <option key={d.date} value={d.date}>
              {formatDay(d.date, locale)}
            </option>
          ))}
        </Select>
      </div>

      <div role="tabpanel" className="overflow-x-auto rounded-2xl border border-line bg-surface">
        <div className="flex min-w-full">
          <HoursColumn range={range} height={height} />
          {days.map((d) => {
            const mine = d.staff.find((s) => s.id === staffId);
            return (
              <StaffColumn
                key={d.date}
                name={formatDay(d.date, locale, { weekday: "short", day: "numeric" })}
                sites={!mine || mine.windows.length ? [] : [a.dayClosed]}
                siteIndex={(id) => d.locations.findIndex((l) => l.id === id)}
                showSite={d.locations.length > 1}
                windows={mine?.windows ?? []}
                bookings={d.bookings.filter((b) => b.staff?.id === staffId)}
                busy={(d.busy ?? []).filter((x) => x.resourceId === staffId)}
                range={range}
                height={height}
                now={d.date === today ? now : null}
                // siete columnas: más angostas que las del día, para que la semana quepa sin desplazarse
                className={cn("min-w-28", d.date !== shownDay && "hidden md:flex")}
                staffId={staffId}
                date={d.date}
                headerTone={d.date === today ? "today" : undefined}
                drag={drag}
                onGrab={startDrag}
                onOpen={(b) => !suppressClick.current && onOpen(b)}
                onCreate={(time) => !suppressClick.current && onCreate(staffId, time, d.date)}
              />
            );
          })}
        </div>
      </div>
      <MoveConfirm
        withDay
        pending={pending}
        target={target}
        staffName={person.name}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending && target) {
            move.mutate({ bookingId: pending.booking.id, ...target, staffId: pending.staffId, outsideHours: pending.outside });
          }
          setPending(null);
        }}
      />
    </div>
  );
}

interface Drag {
  booking: AgendaBooking;
  /** día de la columna donde cae */
  date: string;
  /** minutos entre el inicio de la reserva y el punto donde se tomó */
  grabOffsetMin: number;
  staffId: string;
  start: number;
  moved: boolean;
  /** cae encima de otra reserva de ese profesional */
  blocked: boolean;
}

/**
 * Mover arrastrando (mouse o lápiz; en pantallas táctiles queda el botón Mover).
 * Mientras se arrastra, una silueta muestra dónde caería; al soltar en otro
 * lugar se pide confirmación, porque se le avisa al cliente.
 */
function useDragMove(days: DayAgenda[], range: MinuteRange) {
  const { t } = useI18n();
  const [drag, setDrag] = useState<Drag | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const dragRef = useRef<Drag | null>(null);
  // tras soltar, el navegador manda un clic: no debe abrir el panel ni crear una reserva
  const suppressClick = useRef(false);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);

  const minuteIn = (el: Element, clientY: number) => {
    const rect = el.getBoundingClientRect();
    return range.start + ((clientY - rect.top) / rect.height) * (range.end - range.start);
  };

  const startDrag = (e: ReactPointerEvent<HTMLElement>, booking: AgendaBooking, staffId: string) => {
    if (e.button !== 0 || e.pointerType === "touch" || !["pending", "confirmed"].includes(booking.status)) return;
    const column = e.currentTarget.closest("[data-drop-staff]");
    if (!column || !(column instanceof HTMLElement)) return;
    const origin = { x: e.clientX, y: e.clientY };
    const duration = booking.endMin - booking.startMin;
    dragRef.current = {
      booking,
      date: column.dataset.dropDate ?? booking.date,
      grabOffsetMin: minuteIn(column, e.clientY) - booking.startMin,
      staffId,
      start: booking.startMin,
      moved: false,
      blocked: false,
    };

    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (!d.moved && Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < 5) return;
      const over = document.elementsFromPoint(ev.clientX, ev.clientY).find((el) => el instanceof HTMLElement && el.dataset.dropStaff);
      const staffId = over instanceof HTMLElement ? over.dataset.dropStaff! : d.staffId;
      const date = over instanceof HTMLElement ? (over.dataset.dropDate ?? d.date) : d.date;
      const start = over ? dropStart(minuteIn(over, ev.clientY), d.grabOffsetMin, duration, range) : d.start;
      const others = (days.find((x) => x.date === date)?.bookings ?? []).filter((b) => b.staff?.id === staffId);
      const next: Drag = { ...d, moved: true, staffId, date, start, blocked: overlapsOther(others, start, start + duration, booking.id) };
      dragRef.current = next;
      setDrag(next);
    };
    const onUp = () => {
      const d = dragRef.current;
      cleanup.current?.();
      dragRef.current = null;
      setDrag(null);
      if (!d?.moved) return;
      suppressClick.current = true;
      setTimeout(() => (suppressClick.current = false), 0);
      if (d.staffId === booking.staff?.id && d.date === booking.date && d.start === booking.startMin) return;
      if (d.blocked) return void toast.error(t.agenda.dragBusy);
      const windows = days.find((x) => x.date === d.date)?.staff.find((s) => s.id === d.staffId)?.windows ?? [];
      setPending({ booking, staffId: d.staffId, date: d.date, start: d.start, outside: isOutside(windows, d.start, d.start + duration) });
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      cleanup.current?.();
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("keydown", onKey);
    cleanup.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("keydown", onKey);
      cleanup.current = null;
    };
  };

  return { drag: drag?.moved ? drag : null, pending, setPending, startDrag, suppressClick };
}

function StaffColumn({
  name,
  sites,
  siteIndex,
  showSite,
  windows,
  bookings,
  busy,
  range,
  height,
  now,
  className,
  staffId,
  date,
  headerTone,
  drag,
  onGrab,
  onOpen,
  onCreate,
}: {
  name: string;
  /** sitios donde atiende (solo si la empresa tiene varios) */
  sites: string[];
  siteIndex: (locationId: string) => number;
  showSite: boolean;
  windows: MinuteRange[];
  bookings: AgendaBooking[];
  /** tramos ocupados importados de Google (solo lectura, sin título) */
  busy: { start: number; end: number }[];
  range: MinuteRange;
  height: number;
  now: number | null;
  className?: string;
  staffId: string;
  /** el día que muestra la columna */
  date: string;
  /** resalta el encabezado (el día de hoy en la semana) */
  headerTone?: "today";
  drag: Drag | null;
  onGrab: (e: ReactPointerEvent<HTMLElement>, b: AgendaBooking, staffId: string) => void;
  onOpen: (b: AgendaBooking) => void;
  onCreate: (time: string) => void;
}) {
  const { t } = useI18n();
  const a = t.agenda;
  return (
    <div className={cn("flex min-w-44 flex-1 flex-col border-r border-line last:border-r-0", className)}>
      <div
        className={cn(
          "flex h-11 flex-col items-center justify-center border-b border-line px-2 leading-tight",
          headerTone === "today" && "bg-brand/10 text-brand",
        )}
      >
        <span className="max-w-full truncate font-semibold">{name}</span>
        {sites.length ? <span className="max-w-full truncate text-xs text-muted">{sites.join(" · ")}</span> : null}
      </div>
      <div
        className="relative cursor-copy"
        data-drop-staff={staffId}
        data-drop-date={date}
        style={{ height }}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          onCreate(minuteToTime(minuteAt((e.clientY - rect.top) / rect.height, range)));
        }}
      >
        {/* líneas de cada hora */}
        {hourMarks(range).map((m) => (
          <div key={m} aria-hidden="true" className="absolute inset-x-0 border-t border-line/70" style={{ top: `${toPercent(m, range)}%` }} />
        ))}
        {/* fuera de horario, sombreado */}
        {offHours(windows, range).map((g) => (
          <div
            key={g.start}
            title={a.offHours}
            className="absolute inset-x-0 bg-[repeating-linear-gradient(135deg,transparent_0_6px,var(--ui-line)_6px_7px)] bg-bg/60"
            style={{ top: `${toPercent(g.start, range)}%`, height: `${toPercent(g.end, range) - toPercent(g.start, range)}%` }}
          />
        ))}
        {busy
          .filter((x) => x.end > range.start && x.start < range.end)
          .map((x) => {
            const top = toPercent(Math.max(x.start, range.start), range);
            const bottom = toPercent(Math.min(x.end, range.end), range);
            const label = a.busyGoogleRange(minuteToTime(x.start), minuteToTime(x.end));
            return (
              <div
                key={`${x.start}-${x.end}`}
                role="group"
                data-busy-google=""
                aria-label={label}
                title={label}
                onClick={(e) => e.stopPropagation()}
                className="absolute inset-x-[3px] z-[5] cursor-not-allowed overflow-hidden rounded-lg border border-line bg-bg/80 bg-[repeating-linear-gradient(135deg,transparent_0_5px,var(--ui-line)_5px_7px)] px-2 py-1 text-xs font-semibold leading-tight text-muted"
                style={{ top: `${top}%`, height: `calc(${Math.max(bottom - top, 0)}% - 2px)` }}
              >
                {a.busyGoogle}
              </div>
            );
          })}
        {now !== null && now >= range.start && now <= range.end ? (
          <div
            aria-label={a.now}
            className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-brand"
            style={{ top: `${toPercent(now, range)}%` }}
          />
        ) : null}
        {drag?.staffId === staffId && drag.date === date ? (
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-x-[3px] z-30 flex flex-col rounded-lg border-2 border-dashed px-2 py-1 text-xs font-semibold tabular-nums",
              drag.blocked ? "border-danger bg-danger-bg/90 text-danger" : "border-ink bg-raised/80",
            )}
            style={{
              top: `${toPercent(drag.start, range)}%`,
              height: `calc(${toPercent(drag.start + drag.booking.endMin - drag.booking.startMin, range) - toPercent(drag.start, range)}% - 2px)`,
            }}
          >
            {minuteToTime(drag.start)}–{minuteToTime(drag.start + drag.booking.endMin - drag.booking.startMin)}
            <span className="truncate font-normal">{drag.blocked ? a.dragBlocked : bookingName(drag.booking)}</span>
          </div>
        ) : null}
        {placeBlocks(bookings, range).map(({ item: b, top, height: h, lane, lanes }) => (
          <button
            key={b.id}
            type="button"
            onPointerDown={(e) => onGrab(e, b, staffId)}
            onClick={(e) => {
              e.stopPropagation();
              onOpen(b);
            }}
            className={cn(
              "absolute z-10 flex touch-manipulation flex-col overflow-hidden rounded-lg border px-2 py-1 text-left text-xs leading-tight shadow-sm select-none focus-visible:outline-2 focus-visible:outline-accent",
              BLOCK_TONE[STATUS_TONE[b.status] ?? "neutral"],
              ["pending", "confirmed"].includes(b.status) && "md:cursor-grab",
              drag?.booking.id === b.id && "opacity-40",
              showSite && "border-l-4",
            )}
            style={{
              ...(showSite ? { borderLeftColor: siteColor(siteIndex(b.location.id)), borderLeftStyle: "solid" } : {}),
              top: `${top}%`,
              height: `calc(${h}% - 2px)`,
              left: `calc(${(lane / lanes) * 100}% + 3px)`,
              width: `calc(${100 / lanes}% - 6px)`,
            }}
          >
            <span className="font-semibold tabular-nums">
              {b.time}–{b.endTime}
            </span>
            <span className="truncate font-semibold text-ink">{bookingName(b) ?? "—"}</span>
            <span className="truncate">
              {b.service.name}
              {b.partySize > 1 ? ` · ${a.partyShort(b.partySize)}` : ""}
              {b.status !== "confirmed" ? ` · ${a.status[b.status] ?? b.status}` : ""}
            </span>
            {showSite ? <span className="truncate">{b.location.name}</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
