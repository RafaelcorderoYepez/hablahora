import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { MerchantBooking, StaysCalendar } from "@hablahora/contracts";
import { Button, cn, Input, Select, Sheet } from "@hablahora/ui";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useState } from "react";
import { addDays, todayIn } from "../agenda.js";
import { PageHeader, useSite } from "../components/AppShell.js";
import { BookingDetails, BLOCK_TONE, bookingName, formatDay, STATUS_TONE } from "../components/BookingPanel.js";
import { NewStayForm } from "../components/StayPanel.js";
import { Loaded } from "../components/common.js";
import { useI18n, type Locale } from "../i18n.js";
import { bookingsQuery, businessQuery, staysCalendarQuery } from "../queries.js";
import { siteColor } from "../site.js";
import { assignLanes, coveredDays, isWeekend, placeBar, STEP_DAYS, todayColumn, WINDOW_DAYS, windowDays, windowEnd } from "../stay-calendar.js";

type CalendarStay = StaysCalendar["bookings"][number];

/** Ancho de la columna de habitaciones y mínimo de cada día. */
const ROOM_COL = "10rem";
const DAY_COL = "minmax(3.25rem, 1fr)";
const GRID = `${ROOM_COL} repeat(${WINDOW_DAYS}, ${DAY_COL})`;

/** Calendario de habitaciones: una fila por habitación, 14 días, cada estadía una barra. */
export function StayCalendarPage({ from: fromParam }: { from?: string }) {
  const { t, locale } = useI18n();
  const c = t.stay.calendar;
  const navigate = useNavigate();
  const business = useQuery(businessQuery);
  const timezone = business.data?.timezone;
  const today = timezone ? todayIn(timezone) : undefined;
  const from = fromParam ?? today;
  const { items: sites, current } = useSite();
  // "" = toda la empresa
  const [site, setSite] = useState("");
  const calendar = useQuery({ ...staysCalendarQuery(from ?? "", from ? windowEnd(from) : "", site || undefined), enabled: !!from });
  const [open, setOpen] = useState<CalendarStay | null>(null);
  const [creating, setCreating] = useState<{ roomId?: string; date: string } | null>(null);

  const go = (d: string) => void navigate({ to: "/agenda", search: d === today ? {} : { from: d } });
  // dónde se atiende una estadía nueva: el sitio filtrado; si no, el elegido arriba si la habitación está ahí; si no, uno suyo
  const newStaySite = (roomId?: string): string | null => {
    if (site) return site;
    const theirs = calendar.data?.rooms.find((r) => r.id === roomId)?.locationIds ?? [];
    if (!roomId || !current || theirs.includes(current.id)) return current?.id ?? null;
    return theirs[0] ?? current.id;
  };

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={c.title} subtitle={c.subtitle} />
        <Button variant="brand" onClick={() => from && today && setCreating({ date: today })} disabled={!from}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {c.newStay}
        </Button>
      </div>

      {from ? (
        <div className="mb-6 flex flex-wrap items-center gap-2">
          <Button variant="outline" size="icon" aria-label={c.prev} onClick={() => go(addDays(from, -STEP_DAYS))}>
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button variant="outline" onClick={() => today && go(today)} disabled={from === today}>
            {c.today}
          </Button>
          <Button variant="outline" size="icon" aria-label={c.next} onClick={() => go(addDays(from, STEP_DAYS))}>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Button>
          <h2 className="min-w-0 flex-1 px-2 text-lg font-semibold">{rangeLabel(from, locale)}</h2>
          <label className="sr-only" htmlFor="calendar-from">
            {c.from}
          </label>
          <Input id="calendar-from" type="date" className="w-auto" value={from} onChange={(e) => e.target.value && go(e.target.value)} />
          {sites.length > 1 ? (
            <>
              <label className="sr-only" htmlFor="calendar-site">
                {t.sites.filter}
              </label>
              <Select id="calendar-site" className="w-auto" value={site} onChange={(e) => setSite(e.target.value)}>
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

      {from && today ? (
        <Loaded query={calendar}>
          {(data) => <RoomGrid data={data} from={from} today={today} onOpen={setOpen} onCreate={(roomId, date) => setCreating({ roomId, date })} />}
        </Loaded>
      ) : (
        <Loaded query={business}>{() => null}</Loaded>
      )}

      <Sheet open={open !== null} onOpenChange={(o) => !o && setOpen(null)} title={t.agenda.details}>
        {open && timezone ? <StayDetails key={open.id} stay={open} timezone={timezone} onClose={() => setOpen(null)} /> : null}
      </Sheet>
      <Sheet open={creating !== null} onOpenChange={(o) => !o && setCreating(null)} title={t.stay.form.title}>
        {creating ? (
          <NewStayForm
            key={`${creating.roomId}-${creating.date}`}
            initial={{ checkIn: creating.date, roomId: creating.roomId, locationId: newStaySite(creating.roomId) }}
            onDone={(b) => {
              setCreating(null);
              // si la estadía queda fuera de la ventana, el calendario va a su entrada
              if (from && (b.date < from || b.date > windowEnd(from))) go(b.date);
            }}
          />
        ) : null}
      </Sheet>
    </>
  );
}

/** "14 oct – 27 oct 2026" en el idioma de la consola. */
function rangeLabel(from: string, locale: Locale): string {
  const short = { day: "numeric", month: "short" } as const;
  return `${formatDay(from, locale, short)} – ${formatDay(windowEnd(from), locale, { ...short, year: "numeric" })}`;
}

/** El detalle de una estadía del calendario: el calendario trae un resumen y la reserva completa se pide aparte. */
function StayDetails({ stay, timezone, onClose }: { stay: CalendarStay; timezone: string; onClose: () => void }) {
  const { t } = useI18n();
  const list = useQuery(bookingsQuery({ from: stay.checkIn, to: stay.checkIn, locationId: stay.locationId }));
  const [changed, setChanged] = useState<MerchantBooking | null>(null);
  const booking = changed ?? list.data?.items.find((b) => b.id === stay.id);
  if (!booking) {
    return list.isError || list.data ? (
      <p className="text-danger">{t.common.loadError}</p>
    ) : (
      <p className="text-muted">{t.stay.calendar.loadingStay}</p>
    );
  }
  return <BookingDetails booking={booking} timezone={timezone} onChange={setChanged} onClose={onClose} />;
}

function RoomGrid({
  data,
  from,
  today,
  onOpen,
  onCreate,
}: {
  data: StaysCalendar;
  from: string;
  today: string;
  onOpen: (b: CalendarStay) => void;
  onCreate: (roomId: string, date: string) => void;
}) {
  const { t, locale } = useI18n();
  const c = t.stay.calendar;
  const days = windowDays(from);
  const todayCol = todayColumn(days, today);
  const showSite = data.locations.length > 1;
  const siteIndex = (id: string) => data.locations.findIndex((l) => l.id === id);
  const rows: { id: string | null; name: string; capacityMax?: number; active: boolean; stays: CalendarStay[] }[] = data.rooms.map((r) => ({
    ...r,
    stays: data.bookings.filter((b) => b.roomId === r.id),
  }));
  const unassigned = data.bookings.filter((b) => b.roomId === null || !data.rooms.some((r) => r.id === b.roomId));
  if (unassigned.length) rows.push({ id: null, name: c.unassigned, active: true, stays: unassigned });

  if (data.rooms.length === 0) return <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{c.noRooms}</p>;

  return (
    <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
      <div role="table" aria-label={c.gridLabel} style={{ minWidth: `calc(${ROOM_COL} + ${WINDOW_DAYS} * 3.25rem)` }}>
        <div role="row" className="grid border-b border-line" style={{ gridTemplateColumns: GRID }}>
          <div role="columnheader" className="sticky left-0 z-20 flex items-center border-r border-line bg-surface px-3 py-2 text-sm font-semibold">
            {c.room}
          </div>
          {days.map((d, i) => (
            <div
              key={d}
              role="columnheader"
              aria-current={i === todayCol ? "date" : undefined}
              className={cn(
                "flex flex-col items-center justify-center border-r border-line/70 py-1.5 leading-tight last:border-r-0",
                isWeekend(d) && "bg-bg/70",
                i === todayCol && "bg-brand/10 font-semibold text-brand-text",
              )}
            >
              <span className="text-xs text-muted first-letter:uppercase">{formatDay(d, locale, { weekday: "short" })}</span>
              <span className="tabular-nums">{formatDay(d, locale, { day: "numeric" })}</span>
            </div>
          ))}
        </div>
        {rows.map((row) => (
          <RoomRow
            key={row.id ?? "none"}
            row={row}
            days={days}
            todayCol={todayCol}
            showSite={showSite}
            siteIndex={siteIndex}
            onOpen={onOpen}
            onCreate={onCreate}
          />
        ))}
      </div>
    </div>
  );
}

function RoomRow({
  row,
  days,
  todayCol,
  showSite,
  siteIndex,
  onOpen,
  onCreate,
}: {
  row: { id: string | null; name: string; capacityMax?: number; active: boolean; stays: CalendarStay[] };
  days: string[];
  todayCol: number;
  showSite: boolean;
  siteIndex: (locationId: string) => number;
  onOpen: (b: CalendarStay) => void;
  onCreate: (roomId: string, date: string) => void;
}) {
  const { t, locale } = useI18n();
  const c = t.stay.calendar;
  const placed = row.stays.flatMap((stay) => {
    const bar = placeBar(stay, days);
    return bar ? [{ stay, ...bar }] : [];
  });
  const { items: bars, lanes } = assignLanes(placed);
  const covered = coveredDays(row.stays, days);

  return (
    <div role="row" className="relative grid border-b border-line last:border-b-0" style={{ gridTemplateColumns: GRID, gridTemplateRows: `repeat(${lanes}, minmax(2.75rem, auto))` }}>
      <div
        role="rowheader"
        className="sticky left-0 z-20 flex flex-col justify-center border-r border-line bg-surface px-3 py-1.5 leading-tight"
        style={{ gridColumn: 1, gridRow: `1 / span ${lanes}` }}
      >
        <span className={cn("truncate font-semibold", !row.active && "text-muted")}>{row.name}</span>
        <span className="truncate text-xs text-muted">
          {row.capacityMax != null ? c.capacity(row.capacityMax) : ""}
          {!row.active ? ` · ${c.inactive}` : ""}
        </span>
      </div>
      {/* fondo de cada día (fin de semana y hoy) y, en los días libres, el botón para reservar */}
      {days.map((d, i) => (
        <div
          key={d}
          role="cell"
          className={cn("border-r border-line/70 last:border-r-0", isWeekend(d) && "bg-bg/70", i === todayCol && "bg-brand/10")}
          style={{ gridColumn: i + 2, gridRow: `1 / span ${lanes}` }}
        >
          {row.id && row.active && !covered.has(d) ? (
            <button
              type="button"
              aria-label={c.cell(row.name, formatDay(d, locale, { weekday: "long", day: "numeric", month: "long" }))}
              className="block h-full w-full cursor-copy hover:bg-ink/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              onClick={() => onCreate(row.id!, d)}
            />
          ) : null}
        </div>
      ))}
      {bars.map(({ stay, start, span, clippedStart, clippedEnd, lane }) => {
        const name = bookingNameOf(stay);
        const tone = STATUS_TONE[stay.status] ?? "neutral";
        const status = t.agenda.status[stay.status] ?? stay.status;
        return (
          <button
            key={stay.id}
            type="button"
            aria-label={`${c.bar(name, dayLabel(stay.checkIn, locale), dayLabel(stay.checkOut, locale), t.stay.nights(stay.nights))} · ${status}`}
            onClick={() => onOpen(stay)}
            className={cn(
              "z-10 m-0.5 flex min-w-0 items-center gap-1 overflow-hidden border px-2 py-1 text-left text-xs leading-tight shadow-sm focus-visible:outline-2 focus-visible:outline-accent",
              BLOCK_TONE[tone],
              clippedStart ? "rounded-l-none border-l-0" : "rounded-l-lg",
              clippedEnd ? "rounded-r-none border-r-0" : "rounded-r-lg",
              showSite && !clippedStart && "border-l-4",
            )}
            style={{
              gridColumn: `${start + 2} / span ${span}`,
              gridRow: lane + 1,
              ...(showSite && !clippedStart ? { borderLeftColor: siteColor(siteIndex(stay.locationId)), borderLeftStyle: "solid" } : {}),
            }}
          >
            {clippedStart ? <ChevronLeft className="h-3.5 w-3.5 flex-none" aria-hidden="true" /> : null}
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold text-ink">{name}</span>
              <span className="block truncate">
                {t.stay.nights(stay.nights)} · {t.stay.guests(stay.guests)}
                {stay.status !== "confirmed" ? ` · ${status}` : ""}
              </span>
            </span>
            {clippedEnd ? <ChevronRight className="h-3.5 w-3.5 flex-none" aria-hidden="true" /> : null}
          </button>
        );
      })}
    </div>
  );
}

function bookingNameOf(stay: CalendarStay): string {
  return bookingName({ guestName: stay.guestName, customer: stay.customerName ? { id: "", name: stay.customerName, phone: null, email: null } : null }) ?? "—";
}

function dayLabel(date: string, locale: Locale): string {
  return formatDay(date, locale, { day: "numeric", month: "short" });
}
