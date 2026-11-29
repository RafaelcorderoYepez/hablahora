import { useQuery } from "@tanstack/react-query";
import { VEHICLE_LABELS, VEHICLE_STATUSES, VEHICLE_STAFF_TRANSITIONS, VEHICLE_TRANSITIONS, type Vehicle, type VehicleStatus } from "@hablahora/contracts";
import { formatMoney } from "@hablahora/contracts/browser";
import { Badge, Button, ConfirmDialog, Input, Select, Sheet } from "@hablahora/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../components/AppShell.js";
import { Loaded, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { useCurrency } from "../currency.js";
import { locationsQuery, meQuery, VEHICLES_KEY, vehiclesQuery, vehicleSettingsQuery, write } from "../queries.js";
import { VehicleImport } from "./VehicleImport.js";
import { VehicleForm } from "./VehicleForm.js";
import { VehicleSettingsCard } from "./VehicleSettings.js";
import { useSave } from "./save.js";

type Tab = "units" | "import" | "settings";
const PAGE = 50;
const STATUS_TONE: Record<VehicleStatus, "success" | "warning" | "neutral" | "info"> = {
  available: "success",
  reserved: "warning",
  sold: "neutral",
  hidden: "info",
};

type Panel = { kind: "new" } | { kind: "edit"; vehicle: Vehicle } | null;

/**
 * Inventario de vehículos de todo el negocio. El administrador edita, importa y exporta; el equipo ve todo
 * y cambia el estado de las unidades (apartada, vendida, oculta).
 */
export function InventoryPage() {
  const { t } = useI18n();
  const v = t.vehicles;
  const canEdit = useCanEdit();
  const me = useQuery(meQuery).data;
  const settings = useQuery(vehicleSettingsQuery);
  const [tab, setTab] = useState<Tab>("units");
  const isAdmin = me?.business?.role === "merchant_admin";
  const tabs: Tab[] = isAdmin ? ["units", "import", "settings"] : ["units", "settings"];

  const onKey = (e: React.KeyboardEvent, i: number) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = tabs[(i + step + tabs.length) % tabs.length]!;
    setTab(next);
    document.getElementById(`inventory-tab-${next}`)?.focus();
  };

  return (
    <>
      <PageHeader title={v.title} subtitle={v.subtitle} />
      <Loaded query={settings}>
        {(info) => (
          <div className="flex flex-col gap-6">
            {!info.moduleEnabled ? (
              <p role="status" className="rounded-lg bg-warning-bg px-4 py-3 text-sm font-semibold text-warning">
                {v.moduleOff}
              </p>
            ) : !info.settings.enabled ? (
              <p role="status" className="rounded-lg bg-info-bg px-4 py-3 text-sm text-info">
                {v.chatOff}{" "}
                <button type="button" className="font-semibold underline" onClick={() => setTab("settings")}>
                  {v.chatOffAction}
                </button>
              </p>
            ) : null}
            {!isAdmin ? <p className="rounded-lg bg-info-bg px-4 py-3 text-sm text-info">{v.readOnly}</p> : null}

            <div role="tablist" aria-label={v.tabsLabel} className="flex gap-1 border-b border-line">
              {tabs.map((id, i) => (
                <button
                  key={id}
                  id={`inventory-tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  aria-controls={`inventory-panel-${id}`}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => setTab(id)}
                  onKeyDown={(e) => onKey(e, i)}
                  className={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${tab === id ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink"}`}
                >
                  {v.tabs[id]}
                </button>
              ))}
            </div>

            <div id={`inventory-panel-${tab}`} role="tabpanel" aria-labelledby={`inventory-tab-${tab}`}>
              {tab === "units" ? <Units canEdit={canEdit} /> : tab === "import" && isAdmin ? <VehicleImport canEdit={canEdit} /> : <VehicleSettingsCard info={info} canEdit={canEdit} />}
            </div>
          </div>
        )}
      </Loaded>
    </>
  );
}

function Units({ canEdit }: { canEdit: boolean }) {
  const { t, locale } = useI18n();
  const l = t.vehicles.list;
  const currency = useCurrency();
  const sites = useQuery(locationsQuery).data?.items ?? [];
  const me = useQuery(meQuery).data;
  // el equipo cambia estados mientras el negocio esté activo (suspendido = solo lectura)
  const canAct = me?.business?.status === "active";
  const [draft, setDraft] = useState("");
  const isAdmin = me?.business?.role === "merchant_admin";
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [locationId, setLocationId] = useState("");
  const [offset, setOffset] = useState(0);
  const [panel, setPanel] = useState<Panel>(null);
  const [asking, setAsking] = useState<Vehicle | null>(null);
  const list = useQuery(vehiclesQuery({ query, status, locationId, limit: PAGE, offset }));

  const change = useSave({
    mutation: (x: { id: string; status: VehicleStatus }) => write<Vehicle>("POST", `/api/merchant/vehicles/${x.id}/status`, { status: x.status }),
    invalidates: [VEHICLES_KEY],
    successText: l.statusChanged,
  });
  const remove = useSave({
    mutation: (id: string) => write("DELETE", `/api/merchant/vehicles/${id}`),
    invalidates: [VEHICLES_KEY],
    successText: t.vehicles.form.deleted,
  });

  const filtered = !!(query || status || locationId);
  const setFilter = (apply: () => void) => {
    apply();
    setOffset(0);
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end gap-3">
        <form
          role="search"
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter(() => setQuery(draft));
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="veh-search" className="text-sm font-semibold">
              {l.search}
            </label>
            <Input id="veh-search" className="w-64" value={draft} placeholder={l.searchPlaceholder} onChange={(e) => setDraft(e.target.value)} />
          </div>
          <Button type="submit" variant="outline">
            {l.search}
          </Button>
        </form>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="veh-status" className="text-sm font-semibold">
            {l.status}
          </label>
          <Select id="veh-status" className="w-auto" value={status} onChange={(e) => setFilter(() => setStatus(e.target.value))}>
            <option value="">{l.allStatuses}</option>
            {VEHICLE_STATUSES.map((s) => (
              <option key={s} value={s}>
                {VEHICLE_LABELS.status[s][locale]}
              </option>
            ))}
          </Select>
        </div>
        {sites.length > 1 ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="veh-site" className="text-sm font-semibold">
              {l.site}
            </label>
            <Select id="veh-site" className="w-auto" value={locationId} onChange={(e) => setFilter(() => setLocationId(e.target.value))}>
              <option value="">{l.allSites}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        {canEdit ? (
          <Button variant="brand" className="ml-auto" onClick={() => setPanel({ kind: "new" })}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {l.newUnit}
          </Button>
        ) : null}
      </div>

      <Loaded query={list}>
        {(data) =>
          data.vehicles.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{filtered ? l.emptyFiltered : l.empty}</p>
          ) : (
            <>
              <div className="overflow-x-auto rounded-2xl border border-line bg-surface">
                <table className="w-full min-w-[44rem] text-left text-sm">
                  <caption className="sr-only">{l.tableLabel}</caption>
                  <thead className="border-b border-line text-muted">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-semibold">{l.reference}</th>
                      <th scope="col" className="px-3 py-2 font-semibold">{l.vehicle}</th>
                      <th scope="col" className="px-3 py-2 font-semibold">{l.year}</th>
                      <th scope="col" className="px-3 py-2 text-right font-semibold">{l.km}</th>
                      <th scope="col" className="px-3 py-2 text-right font-semibold">{l.price}</th>
                      <th scope="col" className="px-3 py-2 font-semibold">{l.statusCol}</th>
                      {sites.length > 1 ? <th scope="col" className="px-3 py-2 font-semibold">{l.siteCol}</th> : null}
                      <th scope="col" className="px-3 py-2 font-semibold">
                        <span className="sr-only">{l.actions}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.vehicles.map((x) => (
                      <tr key={x.id}>
                        <th scope="row" className="px-3 py-2 font-semibold tabular-nums">{x.stockCode}</th>
                        <td className="px-3 py-2">
                          <span className="font-semibold">{x.brand} {x.model}</span>
                          {x.version ? <span className="text-muted"> {x.version}</span> : null}
                        </td>
                        <td className="px-3 py-2 tabular-nums">{x.year}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{x.mileageKm == null ? "—" : new Intl.NumberFormat(locale === "en" ? "en-US" : "es-CL").format(x.mileageKm)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{x.price == null ? l.consult : formatMoney(x.price, currency)}</td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={STATUS_TONE[x.status]}>{VEHICLE_LABELS.status[x.status][locale]}</Badge>
                            <Select
                              aria-label={l.statusOf(x.stockCode)}
                              className="w-auto py-1 text-sm"
                              value={x.status}
                              disabled={!canAct || change.isPending}
                              onChange={(e) => change.mutate({ id: x.id, status: e.target.value as VehicleStatus })}
                            >
                              {[x.status, ...(isAdmin ? VEHICLE_TRANSITIONS : VEHICLE_STAFF_TRANSITIONS)[x.status]].map((s) => (
                                <option key={s} value={s}>
                                  {VEHICLE_LABELS.status[s][locale]}
                                </option>
                              ))}
                            </Select>
                          </div>
                        </td>
                        {sites.length > 1 ? <td className="px-3 py-2">{x.site.name}</td> : null}
                        <td className="px-3 py-2 text-right">
                          <Button variant="outline" size="sm" onClick={() => setPanel({ kind: "edit", vehicle: x })} aria-label={`${canEdit ? l.edit : l.open}: ${x.stockCode}`}>
                            {canEdit ? l.edit : l.open}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
                <p role="status">{l.count(data.vehicles.length, data.total)}</p>
                <div className="ml-auto flex gap-2">
                  <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                    {l.prev}
                  </Button>
                  <Button variant="outline" size="sm" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>
                    {l.next}
                  </Button>
                </div>
              </div>
            </>
          )
        }
      </Loaded>

      <Sheet
        open={panel !== null}
        onOpenChange={(open) => !open && setPanel(null)}
        title={panel?.kind === "new" ? t.vehicles.form.newTitle : canEdit ? t.vehicles.form.editTitle : t.vehicles.form.viewTitle}
      >
        {panel ? (
          <VehicleForm
            key={panel.kind === "edit" ? panel.vehicle.id : "new"}
            vehicle={panel.kind === "edit" ? panel.vehicle : null}
            currency={currency}
            sites={sites}
            onDone={() => setPanel(null)}
            onDelete={panel.kind === "edit" ? () => setAsking(panel.vehicle) : undefined}
          />
        ) : null}
      </Sheet>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={asking ? t.vehicles.form.deleteTitle(asking.stockCode) : ""}
        description={t.vehicles.form.deleteBody}
        confirmLabel={t.vehicles.form.delete}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          if (asking) remove.mutate(asking.id, { onSuccess: () => setPanel(null) });
          setAsking(null);
        }}
      />
    </div>
  );
}
