import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import type { Service } from "@hablahora/contracts";
import { formatMoney, formatMoneyInput, parseMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import { Badge, Button, Field, Input, Sheet, SwitchField, Textarea } from "@hablahora/ui";
import { AlertTriangle, Plus } from "lucide-react";
import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { z } from "zod";
import { PageHeader, useSite } from "../components/AppShell.js";
import { LangTabs, Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { useBookingModel, useResources, type Resource } from "../booking-model.js";
import { businessQuery, roomsQuery, servicesQuery, staffQuery, tablesQuery, write } from "../queries.js";
import { useSave } from "./save.js";
import { useStaffLabel } from "../staff-label.js";

export function ServicesPage() {
  const { t } = useI18n();
  const s = t.cfg.services;
  const canEdit = useCanEdit();
  const services = useQuery(servicesQuery);
  const staff = useResources();
  const model = useBookingModel();
  const table = model === "table";
  const stay = model === "stay";
  const { current } = useSite();
  // los precios van en la moneda del negocio (se fija en el alta)
  const currency = useQuery(businessQuery).data?.currency;
  // null: cerrado; "new": crear; un servicio: editarlo
  const [editing, setEditing] = useState<Service | "new" | null>(null);

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={stay ? t.nav.roomTypes : t.nav.services} subtitle={stay ? t.stay.types.subtitle : s.subtitle} perSite />
        {canEdit ? (
          <Button variant="brand" onClick={() => setEditing("new")}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {stay ? t.stay.types.add : s.add}
          </Button>
        ) : null}
      </div>
      <ReadOnlyNote />
      <Loaded query={services}>
        {(list) =>
          list.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{stay ? t.stay.types.empty : s.empty}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
              {list.map((svc) => {
                const who = staff.filter((m) => svc.staffIds.includes(m.id));
                const bookable = who.some((m) => m.active);
                return (
                  <li key={svc.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="flex flex-wrap items-center gap-2 font-semibold">
                        {svc.name}
                        {!svc.active ? <Badge>{t.cfg.common.inactive}</Badge> : null}
                      </p>
                      {stay ? (
                        <p className="text-sm text-muted">
                          {svc.price == null ? s.free : currency ? t.stay.types.perNight(formatMoney(svc.price, currency)) : ""} · {t.stay.types.nightsRule(svc.minNights, svc.maxNights)} ·{" "}
                          {who.length ? who.map((m) => m.name).join(", ") : t.stay.types.noRooms}
                        </p>
                      ) : (
                        <p className="text-sm text-muted">
                          {svc.durationMin} {t.cfg.common.minutes}
                          {svc.bufferAfterMin ? ` + ${svc.bufferAfterMin}` : ""}
                          {svc.durationRules.length ? ` (${svc.durationRules.map((r) => s.ruleSummary(r.partyMax, r.minutes)).join("; ")})` : ""} · {svc.price == null ? s.free : currency ? formatMoney(svc.price, currency) : ""} ·{" "}
                          {who.length ? who.map((m) => m.name).join(", ") : table ? s.noTables : s.noStaff}
                        </p>
                      )}
                    </div>
                    {svc.active && !bookable ? (
                      <span className="inline-flex items-center gap-1 text-sm text-warning">
                        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                        {stay ? t.stay.types.noRooms : table ? s.noTables : s.noStaff}
                      </span>
                    ) : null}
                    <Button variant="outline" size="sm" onClick={() => setEditing(svc)}>
                      {canEdit ? t.cfg.common.edit : t.cfg.common.open}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )
        }
      </Loaded>
      <Sheet open={editing !== null} onOpenChange={(open) => !open && setEditing(null)} title={editing === "new" ? (stay ? t.stay.types.newTitle : s.newTitle) : stay ? t.stay.types.editTitle : s.editTitle}>
        {editing && currency ? (
          <ServiceForm
            key={editing === "new" ? "new" : editing.id}
            service={editing === "new" ? null : editing}
            // quienes atienden en el sitio elegido
            staff={staff.filter((m) => !current || m.locationIds.includes(current.id))}
            currency={currency}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </Sheet>
    </>
  );
}

/** Ejemplo de precio en el formato de cada moneda (para el mensaje de error). */
const PRICE_EXAMPLE: Record<CurrencyCode, string> = { CLP: "18.000", USD: "25.50" };

function ServiceForm({
  service,
  staff,
  currency,
  onDone,
}: {
  service: Service | null;
  staff: Resource[];
  currency: CurrencyCode;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const staffLabel = useStaffLabel();
  const model = useBookingModel();
  const table = model === "table";
  const stay = model === "stay";
  const s = t.cfg.services;
  const ty = t.stay.types;
  // tramos de duración por grupo (solo mesas): se validan al guardar, antes de llamar a la API
  const [rules, setRules] = useState<{ partyMax: string; minutes: string }[]>(
    (service?.durationRules ?? []).map((r) => ({ partyMax: String(r.partyMax), minutes: String(r.minutes) })),
  );
  const [rulesError, setRulesError] = useState<string>();
  const canEdit = useCanEdit();
  const int = (min: number, max: number, msg: string) =>
    z.string().refine((v) => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max, msg);
  const schema = z.object({
    name: z.string().trim().min(1, stay ? ty.nameRequired : s.nameRequired).max(120),
    description: z.string().max(1000),
    nameEn: z.string().max(120),
    descriptionEn: z.string().max(1000),
    // en un tipo de habitación no se piden (el servidor las fija): sus valores guardados no se validan
    durationMin: stay ? z.string() : int(5, 720, s.durationRange),
    bufferAfterMin: stay ? z.string() : int(0, 240, s.bufferRange),
    price: z.string().refine((v) => parseMoney(v, currency) !== undefined, s.priceInvalid(PRICE_EXAMPLE[currency])),
    minNights: z.string().refine((v) => v.trim() === "" || (/^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 60), ty.nightsRange),
    maxNights: z.string().refine((v) => v.trim() === "" || (/^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 60), ty.nightsRange),
    staffIds: z.array(z.string()),
    active: z.boolean(),
  });
  type Values = z.infer<typeof schema>;
  const form = useForm<Values>({
    resolver: zodResolver(
      stay
        ? schema.refine((v) => v.minNights.trim() === "" || v.maxNights.trim() === "" || Number(v.minNights) <= Number(v.maxNights), {
            message: ty.nightsOrder,
            path: ["minNights"],
          })
        : schema,
    ),
    defaultValues: {
      name: service?.name ?? "",
      description: service?.description ?? "",
      nameEn: service?.nameEn ?? "",
      descriptionEn: service?.descriptionEn ?? "",
      durationMin: String(service?.durationMin ?? 60),
      bufferAfterMin: String(service?.bufferAfterMin ?? 0),
      price: formatMoneyInput(service?.price ?? null, currency),
      minNights: service?.minNights == null ? "" : String(service.minNights),
      maxNights: service?.maxNights == null ? "" : String(service.maxNights),
      staffIds: service?.staffIds ?? [],
      active: service?.active ?? true,
    },
  });
  const save = useSave({
    mutation: (v: Values) => {
      const body = {
        name: v.name,
        description: v.description.trim() || null,
        nameEn: v.nameEn.trim() || null,
        descriptionEn: v.descriptionEn.trim() || null,
        // un tipo de habitación no tiene duración ni limpieza propia: el servidor las fija
        ...(stay ? {} : { durationMin: Number(v.durationMin), bufferAfterMin: Number(v.bufferAfterMin) }),
        price: parseMoney(v.price, currency) ?? null,
        staffIds: v.staffIds,
        active: v.active,
        // solo las mesas tienen tramos; en profesionales no se envía (queda como estaba)
        ...(table ? { durationRules: rules.map((r) => ({ partyMax: Number(r.partyMax), minutes: Number(r.minutes) })) } : {}),
        ...(stay ? { minNights: v.minNights.trim() ? Number(v.minNights) : null, maxNights: v.maxNights.trim() ? Number(v.maxNights) : null } : {}),
      };
      return service ? write<Service>("PATCH", `/api/merchant/services/${service.id}`, body) : write<Service>("POST", "/api/merchant/services", body);
    },
    invalidates: [servicesQuery.queryKey, staffQuery.queryKey, tablesQuery.queryKey, roomsQuery.queryKey, ["stays-calendar"]],
    successText: service ? undefined : stay ? ty.created : s.created,
  });
  const err = form.formState.errors;
  const active = form.watch("active");
  const chosen = form.watch("staffIds");
  const noActiveStaff = active && !staff.some((m) => m.active && chosen.includes(m.id));

  return (
    <form
      onSubmit={form.handleSubmit((v) => {
        const problem = table ? rulesProblem(rules, s) : undefined;
        setRulesError(problem);
        if (!problem) save.mutate(v, { onSuccess: onDone });
      })}
      noValidate
    >
      <fieldset disabled={!canEdit} className="flex flex-col gap-5">
        <LangTabs
          id="service-text"
          es={
            <div className="flex flex-col gap-4">
              <Field id="svc-name" label={s.name} error={err.name?.message}>
                <Input id="svc-name" aria-invalid={!!err.name} {...form.register("name")} />
              </Field>
              <Field id="svc-description" label={`${s.description} (${t.cfg.common.optional.toLowerCase()})`} hint={s.descriptionHint}>
                <Textarea id="svc-description" rows={3} {...form.register("description")} />
              </Field>
            </div>
          }
          en={
            <div className="flex flex-col gap-4">
              <Field id="svc-nameEn" label={s.nameEn} hint={s.enHint}>
                <Input id="svc-nameEn" {...form.register("nameEn")} />
              </Field>
              <Field id="svc-descriptionEn" label={s.descriptionEn}>
                <Textarea id="svc-descriptionEn" rows={3} {...form.register("descriptionEn")} />
              </Field>
            </div>
          }
        />
        {stay ? (
          <>
            <Field id="svc-price" label={ty.pricePerNight(currency)} hint={s.priceHint} error={err.price?.message}>
              <Input id="svc-price" inputMode="decimal" className="sm:w-56" aria-invalid={!!err.price} {...form.register("price")} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="svc-min-nights" label={ty.minNights} hint={ty.nightsHint} error={err.minNights?.message}>
                <Input id="svc-min-nights" inputMode="numeric" aria-invalid={!!err.minNights} {...form.register("minNights")} />
              </Field>
              <Field id="svc-max-nights" label={ty.maxNights} hint={ty.nightsHint} error={err.maxNights?.message}>
                <Input id="svc-max-nights" inputMode="numeric" aria-invalid={!!err.maxNights} {...form.register("maxNights")} />
              </Field>
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="svc-duration" label={s.duration} error={err.durationMin?.message}>
                <Input id="svc-duration" inputMode="numeric" aria-invalid={!!err.durationMin} {...form.register("durationMin")} />
              </Field>
              <Field id="svc-price" label={s.price(currency)} hint={s.priceHint} error={err.price?.message}>
                <Input id="svc-price" inputMode="decimal" aria-invalid={!!err.price} {...form.register("price")} />
              </Field>
            </div>
            <Field id="svc-buffer" label={s.buffer} hint={s.bufferHint} error={err.bufferAfterMin?.message}>
              <Input id="svc-buffer" inputMode="numeric" className="sm:w-40" aria-invalid={!!err.bufferAfterMin} {...form.register("bufferAfterMin")} />
            </Field>
          </>
        )}
        {table ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-semibold">{s.rules}</legend>
            <p className="text-sm text-muted">{s.rulesHint}</p>
            {rules.map((r, i) => (
              <div key={i} className="flex flex-wrap items-end gap-3">
                <Field id={`svc-rule-${i}-party`} label={s.ruleUpTo}>
                  <Input
                    id={`svc-rule-${i}-party`}
                    inputMode="numeric"
                    className="w-28"
                    value={r.partyMax}
                    onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, partyMax: e.target.value } : x)))}
                  />
                </Field>
                <Field id={`svc-rule-${i}-min`} label={s.ruleMinutes}>
                  <Input
                    id={`svc-rule-${i}-min`}
                    inputMode="numeric"
                    className="w-32"
                    value={r.minutes}
                    onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, minutes: e.target.value } : x)))}
                  />
                </Field>
                <Button variant="outline" size="sm" onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                  {s.ruleRemove}
                </Button>
              </div>
            ))}
            {rulesError ? <p className="text-sm text-danger">{rulesError}</p> : null}
            {rules.length < 10 ? (
              <div>
                <Button variant="outline" size="sm" onClick={() => setRules([...rules, { partyMax: "", minutes: "" }])}>
                  {s.ruleAdd}
                </Button>
              </div>
            ) : null}
          </fieldset>
        ) : null}
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-semibold">{stay ? ty.rooms : staffLabel.custom ? staffLabel.other : s.staff}</legend>
          <p className="text-sm text-muted">{stay ? ty.roomsHint : table ? s.staffTablesHint : s.staffHint}</p>
          <Controller
            control={form.control}
            name="staffIds"
            render={({ field }) => (
              <div className="flex flex-wrap gap-2">
                {staff.map((m) => (
                  <label key={m.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                    <input
                      type="checkbox"
                      className="accent-[var(--ui-accent)]"
                      checked={field.value.includes(m.id)}
                      onChange={(e) => field.onChange(e.target.checked ? [...field.value, m.id] : field.value.filter((id) => id !== m.id))}
                    />
                    {m.name}
                    {!m.active ? <Badge>{t.cfg.common.inactive}</Badge> : null}
                  </label>
                ))}
              </div>
            )}
          />
        </fieldset>
        <Controller
          control={form.control}
          name="active"
          render={({ field }) => (
            <SwitchField id="svc-active" label={s.active} checked={field.value} onCheckedChange={field.onChange} disabled={!canEdit} />
          )}
        />
        {noActiveStaff ? <p className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">{stay ? ty.noRoomsWarning : table ? s.noTablesWarning : s.noStaffWarning}</p> : null}
        {canEdit ? (
          <div className="flex gap-2">
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {t.cfg.common.save}
            </Button>
            <Button variant="outline" onClick={onDone}>
              {t.common.cancel}
            </Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}

/** Tramos de duración: personas 1–50 y minutos 5–720, con personas en orden estrictamente ascendente. */
function rulesProblem(rules: { partyMax: string; minutes: string }[], s: { ruleInvalid: string; ruleOrder: string }): string | undefined {
  let previous = 0;
  for (const r of rules) {
    const party = Number(r.partyMax);
    const minutes = Number(r.minutes);
    if (!/^\d+$/.test(r.partyMax.trim()) || !/^\d+$/.test(r.minutes.trim()) || party < 1 || party > 50 || minutes < 5 || minutes > 720) return s.ruleInvalid;
    if (party <= previous) return s.ruleOrder;
    previous = party;
  }
  return undefined;
}
