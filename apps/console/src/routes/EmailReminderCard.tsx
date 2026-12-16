import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EmailReminderSetting } from "@hablahora/contracts";
import { Badge, Button, Field, Input, SwitchField } from "@hablahora/ui";
import { useState } from "react";
import { toast } from "sonner";
import { errorText } from "../api.js";
import { Card, Loaded, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { emailReminderQuery, emailRemindersRecentQuery, write } from "../queries.js";
import { createdOn, localWhen } from "./WhatsAppCard.js";

const STATE_TONE: Record<string, "success" | "warning" | "danger" | "info" | undefined> = { sent: "success", failed: "danger", pending: "warning", sending: "warning" };

/** Recordatorio de citas por correo del sitio elegido: apagado por defecto; el administrador lo enciende y elige las horas. */
export function EmailReminderCard({ locationId }: { locationId: string }) {
  const { t } = useI18n();
  const e = t.cfg.policies.emailReminder;
  const setting = useQuery(emailReminderQuery(locationId));
  return (
    <div className="mt-6">
      <Card title={e.title} hint={e.hint}>
        <Loaded query={setting}>{(s) => <ReminderForm locationId={locationId} initial={s} />}</Loaded>
        <RecentList locationId={locationId} />
      </Card>
    </div>
  );
}

function ReminderForm({ locationId, initial }: { locationId: string; initial: EmailReminderSetting }) {
  const { t } = useI18n();
  const e = t.cfg.policies.emailReminder;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [hours, setHours] = useState(String(initial.hoursBefore));
  const [tried, setTried] = useState(false);
  const hoursNum = Number(hours);
  const hoursProblem = hours.trim() !== "" && Number.isInteger(hoursNum) && hoursNum >= 1 && hoursNum <= 168 ? undefined : e.hoursInvalid;
  const save = useMutation({
    mutationFn: () => write<EmailReminderSetting>("PUT", `/api/merchant/email-reminders/${locationId}`, { enabled, hoursBefore: hoursNum }),
    onSuccess: async () => {
      toast.success(e.saved);
      await queryClient.invalidateQueries({ queryKey: ["email-reminders"] });
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
  });
  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(ev) => {
        ev.preventDefault();
        setTried(true);
        if (!hoursProblem) save.mutate();
      }}
    >
      <SwitchField id="email-reminder-enabled" label={e.enabled} checked={enabled} onCheckedChange={setEnabled} disabled={!canEdit} />
      <Field id="email-reminder-hours" label={e.hoursBefore} hint={e.hoursHint} error={tried ? hoursProblem : undefined}>
        <Input id="email-reminder-hours" inputMode="numeric" className="sm:w-40" value={hours} disabled={!canEdit} aria-invalid={tried && !!hoursProblem} onChange={(ev) => setHours(ev.target.value)} />
      </Field>
      {canEdit ? (
        <div>
          <Button type="submit" disabled={save.isPending}>
            {e.save}
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function RecentList({ locationId }: { locationId: string }) {
  const { t, locale } = useI18n();
  const e = t.cfg.policies.emailReminder;
  const recent = useQuery(emailRemindersRecentQuery(locationId));
  const items = recent.data ?? [];
  // la lista es un complemento: si no carga, no estorba al formulario
  if (recent.isError) return null;
  return (
    <section className="flex flex-col gap-2" aria-label={e.recentTitle}>
      <h3 className="font-semibold">{e.recentTitle}</h3>
      {recent.isPending ? <p className="text-sm text-muted">{t.common.loading}</p> : null}
      {recent.data && items.length === 0 ? <p className="text-sm text-muted">{e.recentEmpty}</p> : null}
      {items.length ? (
        <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
          {items.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
              <Badge tone={STATE_TONE[r.state]}>{e.states[r.state] ?? r.state}</Badge>
              {r.bookingStart ? <span className="text-muted">{e.recentFor(localWhen(r.bookingStart, locale))}</span> : null}
              <span className="text-muted">{createdOn(r.createdAt, locale)}</span>
              {r.reason && r.state !== "sent" ? <span className="text-muted">{Object.hasOwn(e.reasons, r.reason) ? e.reasons[r.reason] : e.genericReason}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
