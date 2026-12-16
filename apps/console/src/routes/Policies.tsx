import { useQuery } from "@tanstack/react-query";
import type { Policies } from "@hablahora/contracts";
import { Button, Field, Input, Select, SwitchField } from "@hablahora/ui";
import { useState } from "react";
import { PageHeader, useSite } from "../components/AppShell.js";
import { Card, Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useBookingModel } from "../booking-model.js";
import { useI18n, type Messages } from "../i18n.js";
import { policiesQuery, write } from "../queries.js";
import { EmailReminderCard } from "./EmailReminderCard.js";
import { useSave } from "./save.js";

const SLOT = [5, 10, 15, 20, 30, 60] as const;
const LEAD = [0, 15, 30, 60, 120, 180, 240, 720, 1440, 2880];
const ADVANCE = [7, 14, 30, 60, 90, 180, 365];
const CUTOFF = [0, 60, 120, 240, 720, 1440, 2880];
// alojamiento: se reserva y se cancela con más anticipación (hasta 730 días y 14 días)
const STAY_LEAD = [0, 60, 120, 180, 240, 720, 1440, 2880, 4320, 10080];
const STAY_ADVANCE = [30, 60, 90, 180, 365, 540, 730];
const STAY_CUTOFF = [0, 720, 1440, 2880, 4320, 10080, 20160];
const DEFAULT_CHECK_IN = "15:00";
const DEFAULT_CHECK_OUT = "11:00";

/** "HH:mm" → minutos desde la medianoche. */
const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** 90 → "90 minutos"; 120 → "2 horas"; 1440 → "1 día". */
function duration(min: number, p: Messages["cfg"]["policies"]): string {
  if (min === 0) return p.none;
  if (min % 1440 === 0) return p.days(min / 1440);
  if (min % 60 === 0) return p.hours(min / 60);
  return p.minutes(min);
}

/** Las opciones, más el valor actual si alguien lo configuró por fuera de la lista. */
const withCurrent = (list: readonly number[], current: number) => (list.includes(current) ? list : [...list, current].sort((a, b) => a - b));

export function PoliciesPage() {
  const { t } = useI18n();
  const policies = useQuery(policiesQuery);
  return (
    <>
      <PageHeader title={t.nav.policies} subtitle={t.cfg.policies.subtitle} perSite />
      <ReadOnlyNote />
      <Loaded query={policies}>{(p) => <PoliciesForm initial={p} />}</Loaded>
      <SiteEmailReminder />
    </>
  );
}

/** El recordatorio por correo es del sitio elegido; se guarda por su cuenta (no forma parte del formulario de políticas). */
function SiteEmailReminder() {
  const { current } = useSite();
  return current ? <EmailReminderCard key={current.id} locationId={current.id} /> : null;
}

function PoliciesForm({ initial }: { initial: Policies }) {
  const { t } = useI18n();
  const p = t.cfg.policies;
  const canEdit = useCanEdit();
  const model = useBookingModel();
  const table = model === "table";
  const stay = model === "stay";
  const [v, setV] = useState<Policies>(initial);
  // alojamiento: horas de entrada y salida, y huéspedes máximos por reserva (vacío = sin límite)
  const [checkIn, setCheckIn] = useState(initial.checkInTime ?? DEFAULT_CHECK_IN);
  const [checkOut, setCheckOut] = useState(initial.checkOutTime ?? DEFAULT_CHECK_OUT);
  const [timeErrors, setTimeErrors] = useState<{ checkIn?: string; checkOut?: string }>({});
  const [guests, setGuests] = useState(initial.maxPartySize == null ? "" : String(initial.maxPartySize));
  const [guestsError, setGuestsError] = useState<string>();
  const sp = t.stay.policies;
  // límites de mesas: texto libre; vacío = sin límite
  const [party, setParty] = useState(initial.maxPartySize == null ? "" : String(initial.maxPartySize));
  const [covers, setCovers] = useState(initial.pacingMaxCovers == null ? "" : String(initial.pacingMaxCovers));
  const [limitErrors, setLimitErrors] = useState<{ party?: string; covers?: string }>({});
  const save = useSave({ mutation: (x: Policies) => write<Policies>("PUT", "/api/merchant/policies", x), updates: policiesQuery.queryKey });
  const num = (key: keyof Policies) => (e: React.ChangeEvent<HTMLSelectElement>) => setV({ ...v, [key]: Number(e.target.value) });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (stay) {
          const errors = timesProblems(checkIn, checkOut, sp);
          const maxPartySize = parseLimit(guests, 20);
          setTimeErrors(errors);
          setGuestsError(maxPartySize === undefined ? sp.guestsRange : undefined);
          if (errors.checkIn || errors.checkOut || maxPartySize === undefined) return;
          return save.mutate({ ...v, maxPartySize, checkInTime: checkIn, checkOutTime: checkOut });
        }
        if (!table) return save.mutate(v);
        // en un negocio de profesionales los dos límites se envían tal como llegaron
        const maxPartySize = parseLimit(party, 50);
        const pacingMaxCovers = parseLimit(covers, 500);
        const next = { party: maxPartySize === undefined ? p.partyRange : undefined, covers: pacingMaxCovers === undefined ? p.pacingRange : undefined };
        setLimitErrors(next);
        if (next.party || next.covers) return;
        save.mutate({ ...v, maxPartySize: maxPartySize ?? null, pacingMaxCovers: pacingMaxCovers ?? null });
      }}
    >
      <fieldset disabled={!canEdit} className="flex flex-col gap-6">
        <Card>
          {stay ? null : (
            <Field id="slotIntervalMin" label={p.slotInterval} hint={p.slotIntervalHint}>
              <Select id="slotIntervalMin" value={v.slotIntervalMin} onChange={num("slotIntervalMin")}>
                {SLOT.map((n) => (
                  <option key={n} value={n}>
                    {p.every(n)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field id="minLeadTimeMin" label={p.minLead} hint={stay ? sp.minLeadHint : p.minLeadHint}>
            <Select id="minLeadTimeMin" value={v.minLeadTimeMin} onChange={num("minLeadTimeMin")}>
              {withCurrent(stay ? STAY_LEAD : LEAD, v.minLeadTimeMin).map((n) => (
                <option key={n} value={n}>
                  {duration(n, p)}
                </option>
              ))}
            </Select>
          </Field>
          <Field id="maxAdvanceDays" label={p.maxAdvance}>
            <Select id="maxAdvanceDays" value={v.maxAdvanceDays} onChange={num("maxAdvanceDays")}>
              {withCurrent(stay ? STAY_ADVANCE : ADVANCE, v.maxAdvanceDays).map((n) => (
                <option key={n} value={n}>
                  {p.days(n)}
                </option>
              ))}
            </Select>
          </Field>
          <Field id="cancelCutoffMin" label={p.cancelCutoff} hint={stay ? sp.cancelCutoffHint : p.cancelCutoffHint}>
            <Select id="cancelCutoffMin" value={v.cancelCutoffMin} onChange={num("cancelCutoffMin")}>
              {withCurrent(stay ? STAY_CUTOFF : CUTOFF, v.cancelCutoffMin).map((n) => (
                <option key={n} value={n}>
                  {duration(n, p)}
                </option>
              ))}
            </Select>
          </Field>
        </Card>
        {stay ? (
          <Card title={sp.timesTitle} hint={sp.timesHint}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="checkInTime" label={sp.checkIn} error={timeErrors.checkIn}>
                <Input id="checkInTime" type="time" value={checkIn} aria-invalid={!!timeErrors.checkIn} onChange={(e) => setCheckIn(e.target.value)} />
              </Field>
              <Field id="checkOutTime" label={sp.checkOut} error={timeErrors.checkOut}>
                <Input id="checkOutTime" type="time" value={checkOut} aria-invalid={!!timeErrors.checkOut} onChange={(e) => setCheckOut(e.target.value)} />
              </Field>
            </div>
            {/* el hueco del mismo día entre una salida y la siguiente entrada */}
            {checkIn && checkOut && toMinutes(checkOut) < toMinutes(checkIn) ? (
              <p className="text-sm text-muted">{sp.gap(Math.floor((toMinutes(checkIn) - toMinutes(checkOut)) / 60), (toMinutes(checkIn) - toMinutes(checkOut)) % 60)}</p>
            ) : null}
            <Field id="maxPartySize" label={sp.maxGuests} hint={sp.maxGuestsHint} error={guestsError}>
              <Input id="maxPartySize" inputMode="numeric" className="sm:w-40" value={guests} aria-invalid={!!guestsError} onChange={(e) => setGuests(e.target.value)} />
            </Field>
          </Card>
        ) : null}
        {table ? (
          <Card>
            <Field id="maxPartySize" label={p.maxParty} hint={p.maxPartyHint} error={limitErrors.party}>
              <Input id="maxPartySize" inputMode="numeric" className="sm:w-40" value={party} aria-invalid={!!limitErrors.party} onChange={(e) => setParty(e.target.value)} />
            </Field>
            <Field id="pacingMaxCovers" label={p.pacing} hint={p.pacingHint} error={limitErrors.covers}>
              <Input id="pacingMaxCovers" inputMode="numeric" className="sm:w-40" value={covers} aria-invalid={!!limitErrors.covers} onChange={(e) => setCovers(e.target.value)} />
            </Field>
          </Card>
        ) : null}
        <Card>
          <SwitchField
            id="autoConfirm"
            label={p.autoConfirm}
            hint={v.autoConfirm ? p.autoConfirmOn : undefined}
            checked={v.autoConfirm}
            disabled={!canEdit}
            onCheckedChange={(autoConfirm) => setV({ ...v, autoConfirm })}
          />
          {!v.autoConfirm ? <p className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">{p.autoConfirmOff}</p> : null}
        </Card>
        {canEdit ? (
          <div>
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {t.cfg.common.save}
            </Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}

/** Las horas de entrada y salida: las dos escritas, ninguna a las 00:00 y la salida antes que la entrada. */
function timesProblems(checkIn: string, checkOut: string, sp: { timesRequired: string; timesMidnight: string; timesOrder: string }) {
  const errors: { checkIn?: string; checkOut?: string } = {};
  if (!checkIn) errors.checkIn = sp.timesRequired;
  else if (checkIn === "00:00") errors.checkIn = sp.timesMidnight;
  if (!checkOut) errors.checkOut = sp.timesRequired;
  else if (checkOut === "00:00") errors.checkOut = sp.timesMidnight;
  if (!errors.checkIn && !errors.checkOut && checkOut >= checkIn) errors.checkOut = sp.timesOrder;
  return errors;
}

/** "" → null (sin límite); un entero 1..max → ese número; otra cosa → undefined (inválido). */
function parseLimit(text: string, max: number): number | null | undefined {
  const t = text.trim();
  if (!t) return null;
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n >= 1 && n <= max ? n : undefined;
}
