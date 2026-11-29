import { useQuery } from "@tanstack/react-query";
import {
  BusinessTypeInput,
  CHAT_PALETTES,
  HIDEABLE_PAGES,
  formatMoneyInput,
  parseMoney,
  type BookingModel,
  type BusinessType,
  type HideablePage,
  type ModuleKey,
} from "@hablahora/contracts";
import { Badge, Button, ConfirmDialog, Field, Input, Select, Sheet, SwitchField, Textarea } from "@hablahora/ui";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../../components/AppShell.js";
import { Loaded } from "../../components/common.js";
import { useI18n } from "../../i18n.js";
import { platformBusinessTypesQuery, write } from "../../queries.js";
import { usePlatformSave } from "./common.js";
import { OPTIONAL_MODULES, toggleModule } from "./modules.js";

/** Rubros: lo que recibe un negocio nuevo según su tipo. */
export function PlatformBusinessTypesPage() {
  const { t, locale } = useI18n();
  const p = t.platform;
  const types = useQuery(platformBusinessTypesQuery);
  const [editing, setEditing] = useState<BusinessType | "new" | null>(null);

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={p.nav.types} subtitle={p.typesSubtitle} />
        <Button variant="brand" onClick={() => setEditing("new")}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {p.newType}
        </Button>
      </div>
      <Loaded query={types}>
        {(list) => (
          <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
            {list.map((bt) => (
              <li key={bt.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                <div className="min-w-0 flex-1 basis-60">
                  <p className="flex flex-wrap items-center gap-2 font-semibold">
                    {locale === "en" ? bt.nameEn : bt.nameEs}
                    {!bt.isActive ? <Badge tone="warning">{p.inactiveBadge}</Badge> : null}
                  </p>
                  <p className="text-sm text-muted">
                    <code>{bt.key}</code> · {p.bookingModels[bt.bookingModel]}
                    {bt.hiddenPages.length ? <> · {p.hiddenPagesCount(bt.hiddenPages.length)}</> : null}
                  </p>
                </div>
                <span className="text-sm text-muted">{p.inUse(bt.businesses)}</span>
                <Button variant="outline" size="sm" onClick={() => setEditing(bt)}>
                  {t.cfg.common.edit}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Loaded>
      <Sheet open={editing !== null} onOpenChange={(o) => !o && setEditing(null)} title={editing === "new" ? p.newType : p.nav.types}>
        {editing ? <TypeForm key={editing === "new" ? "new" : editing.id} type={editing === "new" ? null : editing} onDone={() => setEditing(null)} /> : null}
      </Sheet>
    </>
  );
}

// ---------- formulario ----------

interface ServiceDraft {
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  durationMin: string;
  bufferAfterMin: string;
  noPrice: boolean;
  clp: string;
  usd: string;
  rules: { partyMax: string; minutes: string }[];
}
interface TableDraft {
  name: string;
  capacityMin: string;
  capacityMax: string;
  count: string;
}
interface RoomTypeDraft {
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  capacity: string;
  count: string;
  roomPrefix: string;
  noPrice: boolean;
  clp: string;
  usd: string;
  minNights: string;
  maxNights: string;
}
interface Draft {
  key: string;
  nameEs: string;
  nameEn: string;
  bookingModel: BookingModel;
  labelEsOne: string;
  labelEsOther: string;
  labelEnOne: string;
  labelEnOther: string;
  isActive: boolean;
  sortOrder: string;
  hiddenPages: HideablePage[];
  modules: ModuleKey[];
  weekdays: number[];
  start: string;
  end: string;
  slotIntervalMin: string;
  minLeadTimeMin: string;
  maxAdvanceDays: string;
  cancelCutoffMin: string;
  autoConfirm: boolean;
  maxPartySize: string;
  staffCapacityMax: string;
  pacingMaxCovers: string;
  palette: string;
  agentEs: string;
  agentEn: string;
  services: ServiceDraft[];
  tables: TableDraft[];
  checkInTime: string;
  checkOutTime: string;
  roomTypes: RoomTypeDraft[];
}

const SLOT_INTERVALS = [5, 10, 15, 20, 30, 60];
const EMPTY_SERVICE: ServiceDraft = {
  name: "",
  nameEn: "",
  description: "",
  descriptionEn: "",
  durationMin: "30",
  bufferAfterMin: "",
  noPrice: false,
  clp: "",
  usd: "",
  rules: [],
};

const EMPTY_ROOM_TYPE: RoomTypeDraft = {
  name: "",
  nameEn: "",
  description: "",
  descriptionEn: "",
  capacity: "2",
  count: "1",
  roomPrefix: "",
  noPrice: false,
  clp: "",
  usd: "",
  minNights: "1",
  maxNights: "",
};

function toDraft(bt: BusinessType | null): Draft {
  const d = bt?.defaults;
  return {
    key: bt?.key ?? "",
    nameEs: bt?.nameEs ?? "",
    nameEn: bt?.nameEn ?? "",
    bookingModel: bt?.bookingModel ?? "staff",
    labelEsOne: bt?.staffLabel.es.one ?? "",
    labelEsOther: bt?.staffLabel.es.other ?? "",
    labelEnOne: bt?.staffLabel.en.one ?? "",
    labelEnOther: bt?.staffLabel.en.other ?? "",
    isActive: bt?.isActive ?? true,
    sortOrder: String(bt?.sortOrder ?? 0),
    hiddenPages: bt?.hiddenPages ?? [],
    modules: bt?.modules ?? ["booking"],
    weekdays: d?.hours?.weekdays ?? [1, 2, 3, 4, 5],
    start: d?.hours?.start ?? "09:00",
    end: d?.hours?.end ?? "18:00",
    slotIntervalMin: String(d?.policies.slotIntervalMin ?? 15),
    minLeadTimeMin: String(d?.policies.minLeadTimeMin ?? 60),
    maxAdvanceDays: String(d?.policies.maxAdvanceDays ?? 60),
    cancelCutoffMin: String(d?.policies.cancelCutoffMin ?? 120),
    autoConfirm: d?.policies.autoConfirm ?? true,
    maxPartySize: d?.policies.maxPartySize?.toString() ?? "",
    staffCapacityMax: String(d?.staffCapacityMax ?? 1),
    pacingMaxCovers: d?.policies.pacingMaxCovers?.toString() ?? "",
    palette: d?.chat.palette ?? "pacifico",
    agentEs: bt?.agentInstructionsEs ?? "",
    agentEn: bt?.agentInstructionsEn ?? "",
    services: (d?.services ?? []).map((s) => ({
      name: s.name,
      nameEn: s.nameEn,
      description: s.description,
      descriptionEn: s.descriptionEn,
      durationMin: String(s.durationMin),
      bufferAfterMin: s.bufferAfterMin ? String(s.bufferAfterMin) : "",
      noPrice: s.price === null,
      clp: s.price ? formatMoneyInput(s.price.CLP, "CLP") : "",
      usd: s.price ? formatMoneyInput(s.price.USD, "USD") : "",
      rules: (s.durationRules ?? []).map((r) => ({ partyMax: String(r.partyMax), minutes: String(r.minutes) })),
    })),
    tables: (d?.tables ?? []).map((x) => ({
      name: x.name,
      capacityMin: String(x.capacityMin),
      capacityMax: String(x.capacityMax),
      count: x.count ? String(x.count) : "",
    })),
    checkInTime: d?.stay?.checkInTime ?? "15:00",
    checkOutTime: d?.stay?.checkOutTime ?? "11:00",
    roomTypes: (d?.roomTypes ?? []).map((r) => ({
      name: r.name,
      nameEn: r.nameEn,
      description: r.description ?? "",
      descriptionEn: r.descriptionEn ?? "",
      capacity: String(r.capacity),
      count: String(r.count),
      roomPrefix: r.roomPrefix,
      noPrice: r.pricePerNight === null,
      clp: r.pricePerNight ? formatMoneyInput(r.pricePerNight.CLP, "CLP") : "",
      usd: r.pricePerNight ? formatMoneyInput(r.pricePerNight.USD, "USD") : "",
      minNights: String(r.minNights),
      maxNights: r.maxNights === null ? "" : String(r.maxNights),
    })),
  };
}

/** Texto → entero; vacío → null; inválido → NaN (el esquema lo rechaza con su mensaje). */
const int = (s: string): number | null => (s.trim() === "" ? null : /^\d+$/.test(s.trim()) ? Number(s.trim()) : Number.NaN);

function toInput(f: Draft): unknown {
  const money = (s: string, c: "CLP" | "USD") => parseMoney(s, c) ?? Number.NaN;
  const model = f.bookingModel;
  const table = model === "table";
  const stay = model === "stay";
  const policies = {
    slotIntervalMin: Number(f.slotIntervalMin),
    minLeadTimeMin: int(f.minLeadTimeMin) ?? Number.NaN,
    maxAdvanceDays: int(f.maxAdvanceDays) ?? Number.NaN,
    cancelCutoffMin: int(f.cancelCutoffMin) ?? Number.NaN,
    autoConfirm: f.autoConfirm,
    maxPartySize: int(f.maxPartySize),
    // el ritmo de comensales es de las mesas
    ...(stay ? {} : { pacingMaxCovers: int(f.pacingMaxCovers) }),
  };
  // cada modelo lleva lo suyo: horario y servicios (profesionales y mesas) o entrada, salida y habitaciones
  const defaults = stay
    ? {
        policies,
        chat: { palette: f.palette },
        stay: { checkInTime: f.checkInTime, checkOutTime: f.checkOutTime },
        roomTypes: f.roomTypes.map((r) => ({
          name: r.name,
          nameEn: r.nameEn,
          ...(r.description.trim() ? { description: r.description } : {}),
          ...(r.descriptionEn.trim() ? { descriptionEn: r.descriptionEn } : {}),
          capacity: int(r.capacity) ?? Number.NaN,
          count: int(r.count) ?? Number.NaN,
          roomPrefix: r.roomPrefix,
          pricePerNight: r.noPrice ? null : { CLP: money(r.clp, "CLP"), USD: money(r.usd, "USD") },
          minNights: int(r.minNights) ?? 1,
          maxNights: int(r.maxNights),
        })),
      }
    : {
        hours: { weekdays: f.weekdays, start: f.start, end: f.end },
        policies,
        chat: { palette: f.palette },
        // 1 es el valor por defecto: no se manda (un rubro sin el campo crea profesionales de a uno)
        ...(model === "staff" && f.staffCapacityMax.trim() !== "1" ? { staffCapacityMax: int(f.staffCapacityMax) ?? Number.NaN } : {}),
        services: f.services.map((s) => ({
          name: s.name,
          nameEn: s.nameEn,
          description: s.description,
          descriptionEn: s.descriptionEn,
          durationMin: int(s.durationMin) ?? Number.NaN,
          ...(int(s.bufferAfterMin) ? { bufferAfterMin: int(s.bufferAfterMin) } : {}),
          price: s.noPrice ? null : { CLP: money(s.clp, "CLP"), USD: money(s.usd, "USD") },
          ...(table && s.rules.length
            ? { durationRules: s.rules.map((r) => ({ partyMax: int(r.partyMax) ?? Number.NaN, minutes: int(r.minutes) ?? Number.NaN })) }
            : {}),
        })),
        ...(table
          ? {
              tables: f.tables.map((x) => ({
                name: x.name,
                capacityMin: int(x.capacityMin) ?? Number.NaN,
                capacityMax: int(x.capacityMax) ?? Number.NaN,
                ...(int(x.count) ? { count: int(x.count) } : {}),
              })),
            }
          : {}),
      };
  return {
    key: f.key.trim(),
    nameEs: f.nameEs,
    nameEn: f.nameEn,
    bookingModel: model,
    staffLabel: {
      es: { one: f.labelEsOne, other: f.labelEsOther },
      en: { one: f.labelEnOne, other: f.labelEnOther },
    },
    agentInstructionsEs: f.agentEs.trim() || null,
    agentInstructionsEn: f.agentEn.trim() || null,
    isActive: f.isActive,
    sortOrder: int(f.sortOrder) ?? 0,
    hiddenPages: f.hiddenPages,
    modules: f.modules,
    defaults,
  };
}

function TypeForm({ type, onDone }: { type: BusinessType | null; onDone: () => void }) {
  const { t, locale } = useI18n();
  const p = t.platform;
  const [f, setF] = useState<Draft>(() => toDraft(type));
  const [issues, setIssues] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = (patch: Partial<Draft>) => setF((d) => ({ ...d, ...patch }));
  const setService = (i: number, patch: Partial<ServiceDraft>) =>
    set({ services: f.services.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const setRoomType = (i: number, patch: Partial<RoomTypeDraft>) =>
    set({ roomTypes: f.roomTypes.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const setTable = (i: number, patch: Partial<TableDraft>) => set({ tables: f.tables.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const save = usePlatformSave(
    (body: BusinessTypeInput) =>
      type ? write<BusinessType>("PUT", `/api/platform/business-types/${type.id}`, body) : write<BusinessType>("POST", "/api/platform/business-types", body),
    p.typeSaved,
  );
  const remove = usePlatformSave(() => write<void>("DELETE", `/api/platform/business-types/${type!.id}`), p.typeDeleted);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // el mismo esquema que valida la API
    const parsed = BusinessTypeInput.safeParse(toInput(f));
    if (!parsed.success) {
      setIssues(parsed.error.issues.map((i) => `${i.path.join(".") || "—"}: ${i.message}`).slice(0, 6));
      return;
    }
    setIssues([]);
    save.mutate(parsed.data, { onSuccess: onDone });
  };

  const table = f.bookingModel === "table";
  const stay = f.bookingModel === "stay";
  return (
    <form className="flex flex-col gap-8" onSubmit={submit} noValidate>
      {issues.length ? (
        <div role="alert" className="rounded-lg bg-danger-bg px-4 py-3 text-sm text-danger">
          <p className="font-semibold">{p.formInvalid}</p>
          <ul className="list-disc pl-5">
            {issues.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <Section title={p.typeGeneral}>
        <Field id="bt-key" label={p.typeKey} hint={p.typeKeyHint}>
          <Input id="bt-key" value={f.key} disabled={!!type} onChange={(e) => set({ key: e.target.value })} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="bt-name-es" label={p.typeNameEs}>
            <Input id="bt-name-es" value={f.nameEs} onChange={(e) => set({ nameEs: e.target.value })} />
          </Field>
          <Field id="bt-name-en" label={p.typeNameEn}>
            <Input id="bt-name-en" value={f.nameEn} onChange={(e) => set({ nameEn: e.target.value })} />
          </Field>
        </div>
        <Field id="bt-model" label={p.bookingModel} hint={p.bookingModelHint}>
          <Select id="bt-model" value={f.bookingModel} onChange={(e) => set({ bookingModel: e.target.value as BookingModel })}>
            <option value="staff">{p.bookingModels.staff}</option>
            <option value="table">{p.bookingModels.table}</option>
            <option value="stay">{p.bookingModels.stay}</option>
          </Select>
        </Field>
        <p className="text-sm font-semibold">{p.staffLabelTitle}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="bt-l-es-one" label={p.staffLabelEsOne}>
            <Input id="bt-l-es-one" value={f.labelEsOne} onChange={(e) => set({ labelEsOne: e.target.value })} />
          </Field>
          <Field id="bt-l-es-other" label={p.staffLabelEsOther}>
            <Input id="bt-l-es-other" value={f.labelEsOther} onChange={(e) => set({ labelEsOther: e.target.value })} />
          </Field>
          <Field id="bt-l-en-one" label={p.staffLabelEnOne}>
            <Input id="bt-l-en-one" value={f.labelEnOne} onChange={(e) => set({ labelEnOne: e.target.value })} />
          </Field>
          <Field id="bt-l-en-other" label={p.staffLabelEnOther}>
            <Input id="bt-l-en-other" value={f.labelEnOther} onChange={(e) => set({ labelEnOther: e.target.value })} />
          </Field>
        </div>
        <SwitchField id="bt-active" label={p.typeActive} hint={p.typeActiveHint} checked={f.isActive} onCheckedChange={(v) => set({ isActive: v })} />
        <Field id="bt-order" label={p.sortOrder}>
          <Input id="bt-order" inputMode="numeric" className="sm:w-32" value={f.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} />
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-semibold">{p.hiddenPagesTitle}</legend>
          <p className="text-sm text-muted">{p.hiddenPagesHint}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {HIDEABLE_PAGES.map((page) => (
              <label key={page} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={f.hiddenPages.includes(page)}
                  onChange={(e) => set({ hiddenPages: e.target.checked ? [...f.hiddenPages, page] : f.hiddenPages.filter((x) => x !== page) })}
                />
                {t.nav[page]}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-semibold">{p.modulesTitle}</legend>
          <p className="text-sm text-muted">{p.modulesHint}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked disabled />
              {p.moduleNames.booking}
            </label>
            {OPTIONAL_MODULES.map((m) => (
              <label key={m} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={f.modules.includes(m)} onChange={(e) => set({ modules: toggleModule(f.modules, m, e.target.checked) })} />
                {p.moduleNames[m]}
              </label>
            ))}
          </div>
        </fieldset>
      </Section>

      {stay ? (
        <Section title={p.typeStay}>
          <p className="text-sm text-muted">{p.stayTimesHint}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="bt-check-in" label={p.stayCheckIn}>
              <Input id="bt-check-in" type="time" value={f.checkInTime} onChange={(e) => set({ checkInTime: e.target.value })} />
            </Field>
            <Field id="bt-check-out" label={p.stayCheckOut}>
              <Input id="bt-check-out" type="time" value={f.checkOutTime} onChange={(e) => set({ checkOutTime: e.target.value })} />
            </Field>
          </div>
        </Section>
      ) : (
        <Section title={p.typeHours}>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {p.weekdays.map((name, day) => (
              <label key={day} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={f.weekdays.includes(day)}
                  onChange={(e) => set({ weekdays: e.target.checked ? [...f.weekdays, day].sort() : f.weekdays.filter((d) => d !== day) })}
                />
                {name}
              </label>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="bt-start" label={p.opens}>
              <Input id="bt-start" type="time" value={f.start} onChange={(e) => set({ start: e.target.value })} />
            </Field>
            <Field id="bt-end" label={p.closes}>
              <Input id="bt-end" type="time" value={f.end} onChange={(e) => set({ end: e.target.value })} />
            </Field>
          </div>
        </Section>
      )}

      {stay ? null : (
        <Section title={p.typeServices}>
          {f.services.map((s, i) => (
            <fieldset key={i} className="flex flex-col gap-3 rounded-xl border border-line p-3">
              <legend className="px-1 text-sm font-semibold">{s.name || `${p.typeServices} ${i + 1}`}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id={`bt-s${i}-name`} label={p.svcName}>
                  <Input id={`bt-s${i}-name`} value={s.name} onChange={(e) => setService(i, { name: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-name-en`} label={p.svcNameEn}>
                  <Input id={`bt-s${i}-name-en`} value={s.nameEn} onChange={(e) => setService(i, { nameEn: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-desc`} label={p.svcDescription}>
                  <Input id={`bt-s${i}-desc`} value={s.description} onChange={(e) => setService(i, { description: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-desc-en`} label={p.svcDescriptionEn}>
                  <Input id={`bt-s${i}-desc-en`} value={s.descriptionEn} onChange={(e) => setService(i, { descriptionEn: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-min`} label={p.svcDuration}>
                  <Input id={`bt-s${i}-min`} inputMode="numeric" value={s.durationMin} onChange={(e) => setService(i, { durationMin: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-buffer`} label={p.svcBuffer}>
                  <Input id={`bt-s${i}-buffer`} inputMode="numeric" value={s.bufferAfterMin} onChange={(e) => setService(i, { bufferAfterMin: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-clp`} label={p.svcPriceClp}>
                  <Input id={`bt-s${i}-clp`} inputMode="numeric" value={s.clp} disabled={s.noPrice} onChange={(e) => setService(i, { clp: e.target.value })} />
                </Field>
                <Field id={`bt-s${i}-usd`} label={p.svcPriceUsd}>
                  <Input id={`bt-s${i}-usd`} inputMode="decimal" value={s.usd} disabled={s.noPrice} onChange={(e) => setService(i, { usd: e.target.value })} />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.noPrice} onChange={(e) => setService(i, { noPrice: e.target.checked })} />
                {p.svcNoPrice}
              </label>
              {table ? (
                <div className="flex flex-col gap-2">
                  <p className="text-sm font-semibold">{p.durationRules}</p>
                  <p className="text-sm text-muted">{p.durationRulesHint}</p>
                  {s.rules.map((r, k) => (
                    <div key={k} className="flex flex-wrap items-end gap-3">
                      <Field id={`bt-s${i}-r${k}-party`} label={p.partyMax} className="w-36">
                        <Input
                          id={`bt-s${i}-r${k}-party`}
                          inputMode="numeric"
                          value={r.partyMax}
                          onChange={(e) => setService(i, { rules: s.rules.map((x, j) => (j === k ? { ...x, partyMax: e.target.value } : x)) })}
                        />
                      </Field>
                      <Field id={`bt-s${i}-r${k}-min`} label={p.ruleMinutes} className="w-36">
                        <Input
                          id={`bt-s${i}-r${k}-min`}
                          inputMode="numeric"
                          value={r.minutes}
                          onChange={(e) => setService(i, { rules: s.rules.map((x, j) => (j === k ? { ...x, minutes: e.target.value } : x)) })}
                        />
                      </Field>
                      <Button type="button" variant="ghost" size="sm" aria-label={p.removeRule} onClick={() => setService(i, { rules: s.rules.filter((_, j) => j !== k) })}>
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                  <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setService(i, { rules: [...s.rules, { partyMax: "", minutes: "" }] })}>
                    {p.addRule}
                  </Button>
                </div>
              ) : null}
              <Button type="button" variant="ghost" size="sm" className="self-start text-danger" onClick={() => set({ services: f.services.filter((_, j) => j !== i) })}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {p.removeService}
              </Button>
            </fieldset>
          ))}
          <Button type="button" variant="outline" className="self-start" onClick={() => set({ services: [...f.services, { ...EMPTY_SERVICE, rules: [] }] })}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {p.addService}
          </Button>
        </Section>
      )}

      {stay ? (
        <Section title={p.typeRoomTypes}>
          {f.roomTypes.map((r, i) => (
            <fieldset key={i} className="flex flex-col gap-3 rounded-xl border border-line p-3">
              <legend className="px-1 text-sm font-semibold">{r.name || `${p.typeRoomTypes} ${i + 1}`}</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id={`bt-r${i}-name`} label={p.rtName}>
                  <Input id={`bt-r${i}-name`} value={r.name} onChange={(e) => setRoomType(i, { name: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-name-en`} label={p.rtNameEn}>
                  <Input id={`bt-r${i}-name-en`} value={r.nameEn} onChange={(e) => setRoomType(i, { nameEn: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-desc`} label={p.rtDescription}>
                  <Input id={`bt-r${i}-desc`} value={r.description} onChange={(e) => setRoomType(i, { description: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-desc-en`} label={p.rtDescriptionEn}>
                  <Input id={`bt-r${i}-desc-en`} value={r.descriptionEn} onChange={(e) => setRoomType(i, { descriptionEn: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-capacity`} label={p.rtCapacity}>
                  <Input id={`bt-r${i}-capacity`} inputMode="numeric" value={r.capacity} onChange={(e) => setRoomType(i, { capacity: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-count`} label={p.rtCount}>
                  <Input id={`bt-r${i}-count`} inputMode="numeric" value={r.count} onChange={(e) => setRoomType(i, { count: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-prefix`} label={p.rtPrefix} hint={p.rtPrefixHint} className="sm:col-span-2">
                  <Input id={`bt-r${i}-prefix`} value={r.roomPrefix} onChange={(e) => setRoomType(i, { roomPrefix: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-clp`} label={p.rtPriceClp}>
                  <Input id={`bt-r${i}-clp`} inputMode="numeric" value={r.clp} disabled={r.noPrice} onChange={(e) => setRoomType(i, { clp: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-usd`} label={p.rtPriceUsd}>
                  <Input id={`bt-r${i}-usd`} inputMode="decimal" value={r.usd} disabled={r.noPrice} onChange={(e) => setRoomType(i, { usd: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-min`} label={p.rtMinNights}>
                  <Input id={`bt-r${i}-min`} inputMode="numeric" value={r.minNights} onChange={(e) => setRoomType(i, { minNights: e.target.value })} />
                </Field>
                <Field id={`bt-r${i}-max`} label={p.rtMaxNights} hint={p.rtMaxHint}>
                  <Input id={`bt-r${i}-max`} inputMode="numeric" value={r.maxNights} onChange={(e) => setRoomType(i, { maxNights: e.target.value })} />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={r.noPrice} onChange={(e) => setRoomType(i, { noPrice: e.target.checked })} />
                {p.rtNoPrice}
              </label>
              <Button type="button" variant="ghost" size="sm" className="self-start text-danger" onClick={() => set({ roomTypes: f.roomTypes.filter((_, j) => j !== i) })}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {p.removeRoomType}
              </Button>
            </fieldset>
          ))}
          <Button type="button" variant="outline" className="self-start" onClick={() => set({ roomTypes: [...f.roomTypes, { ...EMPTY_ROOM_TYPE }] })}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {p.addRoomType}
          </Button>
        </Section>
      ) : null}

      {table ? (
        <Section title={p.typeTables}>
          {f.tables.map((x, i) => (
            <div key={i} className="flex flex-wrap items-end gap-3">
              <Field id={`bt-t${i}-name`} label={p.tableName} className="min-w-40 flex-1">
                <Input id={`bt-t${i}-name`} value={x.name} onChange={(e) => setTable(i, { name: e.target.value })} />
              </Field>
              <Field id={`bt-t${i}-min`} label={p.tableCapMin} className="w-28">
                <Input id={`bt-t${i}-min`} inputMode="numeric" value={x.capacityMin} onChange={(e) => setTable(i, { capacityMin: e.target.value })} />
              </Field>
              <Field id={`bt-t${i}-max`} label={p.tableCapMax} className="w-28">
                <Input id={`bt-t${i}-max`} inputMode="numeric" value={x.capacityMax} onChange={(e) => setTable(i, { capacityMax: e.target.value })} />
              </Field>
              <Field id={`bt-t${i}-count`} label={p.tableCount} className="w-24">
                <Input id={`bt-t${i}-count`} inputMode="numeric" value={x.count} onChange={(e) => setTable(i, { count: e.target.value })} />
              </Field>
              <Button type="button" variant="ghost" size="sm" aria-label={p.removeTable} onClick={() => set({ tables: f.tables.filter((_, j) => j !== i) })}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="self-start"
            onClick={() => set({ tables: [...f.tables, { name: `Mesa ${f.tables.length + 1}`, capacityMin: "1", capacityMax: "4", count: "" }] })}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {p.addTable}
          </Button>
        </Section>
      ) : null}

      <Section title={p.typePolicies}>
        <div className="grid gap-4 sm:grid-cols-2">
          {stay ? null : (
            <Field id="bt-slot" label={p.slotInterval}>
              <Select id="bt-slot" value={f.slotIntervalMin} onChange={(e) => set({ slotIntervalMin: e.target.value })}>
                {SLOT_INTERVALS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field id="bt-lead" label={p.minLeadTime}>
            <Input id="bt-lead" inputMode="numeric" value={f.minLeadTimeMin} onChange={(e) => set({ minLeadTimeMin: e.target.value })} />
          </Field>
          <Field id="bt-advance" label={p.maxAdvance}>
            <Input id="bt-advance" inputMode="numeric" value={f.maxAdvanceDays} onChange={(e) => set({ maxAdvanceDays: e.target.value })} />
          </Field>
          <Field id="bt-cutoff" label={p.cancelCutoff}>
            <Input id="bt-cutoff" inputMode="numeric" value={f.cancelCutoffMin} onChange={(e) => set({ cancelCutoffMin: e.target.value })} />
          </Field>
          {f.bookingModel === "staff" ? (
            <Field id="bt-staffcap" label={p.staffCapacity} hint={p.staffCapacityHint}>
              <Input id="bt-staffcap" inputMode="numeric" value={f.staffCapacityMax} onChange={(e) => set({ staffCapacityMax: e.target.value })} />
            </Field>
          ) : null}
          {table || stay ? (
            <>
              <Field id="bt-party" label={p.maxPartySize} hint={p.optionalHint}>
                <Input id="bt-party" inputMode="numeric" value={f.maxPartySize} onChange={(e) => set({ maxPartySize: e.target.value })} />
              </Field>
              {stay ? null : (
                <Field id="bt-pacing" label={p.pacingMaxCovers} hint={p.optionalHint}>
                  <Input id="bt-pacing" inputMode="numeric" value={f.pacingMaxCovers} onChange={(e) => set({ pacingMaxCovers: e.target.value })} />
                </Field>
              )}
            </>
          ) : null}
        </div>
        <SwitchField id="bt-auto" label={p.autoConfirm} checked={f.autoConfirm} onCheckedChange={(v) => set({ autoConfirm: v })} />
      </Section>

      <Section title={p.typeAgent}>
        <Field id="bt-agent-es" label={p.agentEs} hint={p.agentHint}>
          <Textarea id="bt-agent-es" rows={5} value={f.agentEs} onChange={(e) => set({ agentEs: e.target.value })} />
        </Field>
        <Field id="bt-agent-en" label={p.agentEn}>
          <Textarea id="bt-agent-en" rows={5} value={f.agentEn} onChange={(e) => set({ agentEn: e.target.value })} />
        </Field>
      </Section>

      <Section title={p.typeChat}>
        <Field id="bt-palette" label={p.palette}>
          <Select id="bt-palette" value={f.palette} onChange={(e) => set({ palette: e.target.value })}>
            {CHAT_PALETTES.map((c) => (
              <option key={c.id} value={c.id}>
                {c[locale]}
              </option>
            ))}
          </Select>
        </Field>
      </Section>

      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="brand" disabled={save.isPending}>
          {t.cfg.common.save}
        </Button>
        {/* con negocios que lo usan solo se desactiva (el interruptor "Activo") */}
        {type && type.businesses === 0 ? (
          <Button type="button" variant="ghost" className="text-danger" onClick={() => setConfirmDelete(true)}>
            {p.deleteType}
          </Button>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`${p.deleteType}: ${type ? (locale === "en" ? type.nameEn : type.nameEs) : ""}`}
        description={p.deleteTypeBody}
        confirmLabel={p.deleteType}
        cancelLabel={t.common.cancel}
        onConfirm={() => remove.mutate(undefined, { onSuccess: onDone })}
      />
    </form>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h3 className="border-b border-line pb-1 font-display text-lg font-bold">{title}</h3>
      {children}
    </section>
  );
}
