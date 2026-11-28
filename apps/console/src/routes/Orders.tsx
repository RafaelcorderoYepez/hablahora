import { useQuery } from "@tanstack/react-query";
import { MAX_ORDER_LIST_RANGE_DAYS, type Order, type OrderSettingsInfo } from "@hablahora/contracts";
import { Button, Field, Input, SwitchField } from "@hablahora/ui";
import { useEffect, useRef, useState } from "react";
import { addDays, todayIn } from "../agenda.js";
import { PageHeader } from "../components/AppShell.js";
import { Card, Loaded } from "../components/common.js";
import {
  CancelSheet,
  money,
  OrderCard,
  OrderDetailSheet,
  OrderStatusBadge,
  TypeBadge,
  useBusinessZone,
  useNow,
  useOrderStatus,
} from "../components/orders-ui.js";
import { useI18n } from "../i18n.js";
import { beep, useSoundPref } from "../order-sound.js";
import { formatStamp, startOfDayIn } from "../order-time.js";
import { boardQuery, meQuery, orderHistoryQuery, orderSettingsQuery, write } from "../queries.js";
import { OrderSettingsForm } from "./OrderSettings.js";
import { useSave } from "./save.js";

type Tab = "board" | "history" | "settings";
const TABS: Tab[] = ["board", "history", "settings"];
const COLUMNS = ["new", "preparing", "ready"] as const;

type Panel = { kind: "detail"; id: string } | { kind: "cancel"; order: Pick<Order, "id" | "number"> } | null;

/**
 * Pedidos del sitio: tablero en vivo (Nuevos / En preparación / Listos), historial y ajustes. El equipo
 * (staff) cambia estados y el interruptor "Recibiendo pedidos"; los ajustes los edita solo el administrador.
 */
export function OrdersPage() {
  const { t } = useI18n();
  const o = t.orders;
  const me = useQuery(meQuery).data;
  const settings = useQuery(orderSettingsQuery);
  const board = useQuery(boardQuery);
  const [tab, setTab] = useState<Tab>("board");
  const [panel, setPanel] = useState<Panel>(null);
  const [sound, setSound] = useSoundPref(me?.user.id ?? "");
  // el equipo opera mientras el negocio esté activo (suspendido = solo lectura)
  const canAct = me?.business?.status === "active";

  // pitido cuando sube el número de pedidos nuevos entre una lectura y la siguiente. Solo cuentan lecturas
  // hechas con esta página abierta (la caché puede traer el tablero de otro sitio: al cambiar de sitio la
  // página se vuelve a montar y ese conteo ajeno no sirve de referencia).
  const newCount = board.data ? board.data.items.filter((x) => x.status === "new").length : undefined;
  const mountedAt = useRef(Date.now());
  const previous = useRef<number | undefined>(undefined);
  const updatedAt = board.dataUpdatedAt;
  useEffect(() => {
    if (newCount === undefined || updatedAt < mountedAt.current) return;
    if (previous.current !== undefined && newCount > previous.current && sound) beep();
    previous.current = newCount;
  }, [newCount, updatedAt, sound]);

  const accepting = useSave({
    mutation: (value: boolean) => write<OrderSettingsInfo>("POST", "/api/merchant/orders/accepting", { accepting: value }),
    updates: orderSettingsQuery.queryKey,
    successText: (r) => (r.settings.accepting ? o.accepted : o.paused),
  });

  const status = useOrderStatus();
  const change = (id: string, next: Parameters<typeof status.mutate>[0]["status"]) => status.mutate({ id, status: next });

  const onKey = (e: React.KeyboardEvent, i: number) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = TABS[(i + step + TABS.length) % TABS.length]!;
    setTab(next);
    document.getElementById(`orders-tab-${next}`)?.focus();
  };

  return (
    <>
      <PageHeader title={o.title} subtitle={o.subtitle} perSite />
      <Loaded query={settings}>
        {(info) => (
          <div className="flex flex-col gap-6">
            <Card className="gap-4 sm:flex-row sm:flex-wrap sm:justify-between">
              <SwitchField
                id="orders-accepting"
                label={o.accepting}
                hint={info.settings.accepting ? o.acceptingOn : o.acceptingOff}
                checked={info.settings.accepting}
                disabled={!canAct || !info.moduleEnabled || accepting.isPending}
                onCheckedChange={(v) => accepting.mutate(v)}
              />
              <SwitchField id="orders-sound" label={o.sound} hint={o.soundHint} checked={sound} onCheckedChange={setSound} />
            </Card>
            {!info.moduleEnabled ? (
              <p role="status" className="rounded-lg bg-warning-bg px-4 py-3 text-sm font-semibold text-warning">
                {o.moduleOff}
              </p>
            ) : !info.settings.enabled ? (
              <p role="status" className="rounded-lg bg-info-bg px-4 py-3 text-sm text-info">
                {o.ordersOff}{" "}
                <button type="button" className="font-semibold underline" onClick={() => setTab("settings")}>
                  {o.ordersOffAction}
                </button>
              </p>
            ) : null}

            <div role="tablist" aria-label={o.tabsLabel} className="flex gap-1 border-b border-line">
              {TABS.map((id, i) => (
                <button
                  key={id}
                  id={`orders-tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  aria-controls={`orders-panel-${id}`}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => setTab(id)}
                  onKeyDown={(e) => onKey(e, i)}
                  className={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${tab === id ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink"}`}
                >
                  {o.tabs[id]}
                </button>
              ))}
            </div>

            <div id={`orders-panel-${tab}`} role="tabpanel" aria-labelledby={`orders-tab-${tab}`}>
              {tab === "board" ? (
                <Loaded query={board}>
                  {(data) => (
                    <Board
                      orders={data.items}
                      canAct={canAct}
                      busy={status.isPending}
                      onChange={change}
                      onCancel={(order) => setPanel({ kind: "cancel", order })}
                      onOpen={(id) => setPanel({ kind: "detail", id })}
                    />
                  )}
                </Loaded>
              ) : tab === "history" ? (
                <History onOpen={(id) => setPanel({ kind: "detail", id })} />
              ) : (
                <OrderSettingsForm info={info} />
              )}
            </div>
          </div>
        )}
      </Loaded>
      <OrderDetailSheet
        id={panel?.kind === "detail" ? panel.id : null}
        canAct={canAct}
        busy={status.isPending}
        onChange={change}
        onCancel={(order) => setPanel({ kind: "cancel", order })}
        onClose={() => setPanel(null)}
      />
      <CancelSheet order={panel?.kind === "cancel" ? panel.order : null} onClose={() => setPanel(null)} />
    </>
  );
}

function Board({
  orders,
  canAct,
  busy,
  onChange,
  onCancel,
  onOpen,
}: {
  orders: Order[];
  canAct: boolean;
  busy: boolean;
  onChange: (id: string, status: "preparing" | "ready" | "completed" | "cancelled") => void;
  onCancel: (order: Order) => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useI18n();
  const now = useNow();
  return (
    <div role="group" aria-label={t.orders.boardLabel} className="grid gap-6 md:grid-cols-3">
      {COLUMNS.map((col) => {
        // el más antiguo primero: es el que más espera
        const list = orders.filter((x) => x.status === col).sort((a, b) => (a.placedAt ?? "").localeCompare(b.placedAt ?? ""));
        return (
          <section key={col} aria-labelledby={`col-${col}`} className="flex min-w-0 flex-col gap-3">
            <h2 id={`col-${col}`} className="flex items-center gap-2 text-lg font-semibold">
              {t.orders.columns[col]}
              <span className="rounded-full bg-surface px-2 text-sm text-muted ring-1 ring-line tabular-nums" aria-label={t.orders.itemsCount(list.length)}>
                {list.length}
              </span>
            </h2>
            {list.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-line p-4 text-sm text-muted">{t.orders.columnEmpty}</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {list.map((order) => (
                  <li key={order.id}>
                    <OrderCard
                      order={order}
                      now={now}
                      canAct={canAct}
                      busy={busy}
                      onChange={(s) => onChange(order.id, s)}
                      onCancel={() => onCancel(order)}
                      onOpen={() => onOpen(order.id)}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** Pedidos terminados (completados o cancelados) en un rango de fechas, de hasta 93 días como la API. */
function History({ onOpen }: { onOpen: (id: string) => void }) {
  const { t, locale } = useI18n();
  const o = t.orders;
  const zone = useBusinessZone();
  const today = todayIn(zone);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);

  const days = from && to ? (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1 : 0;
  const error = !from || !to ? o.historyDateRequired : days < 1 ? o.historyRangeOrder : days > MAX_ORDER_LIST_RANGE_DAYS ? o.historyRangeLong(MAX_ORDER_LIST_RANGE_DAYS) : undefined;
  const range = error ? null : { from: startOfDayIn(from, zone).toISOString(), to: startOfDayIn(addDays(to, 1), zone).toISOString() };
  const query = useQuery({ ...orderHistoryQuery(range?.from ?? "", range?.to ?? ""), enabled: range !== null });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-end gap-4">
        <Field id="history-from" label={o.historyFrom}>
          <Input id="history-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field id="history-to" label={o.historyTo}>
          <Input id="history-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : (
        <Loaded query={query}>
          {(data) =>
            data.items.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{o.historyEmpty}</p>
            ) : (
              <>
                <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
                  {data.items.map((order) => (
                    <li key={order.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                      <div className="min-w-0 flex-1 basis-56">
                        <p className="flex flex-wrap items-center gap-2 font-semibold">
                          {o.number(order.number)}
                          <OrderStatusBadge status={order.status} />
                          <TypeBadge type={order.type} />
                        </p>
                        <p className="text-sm text-muted">
                          {order.contactName ?? o.noContact}
                          {order.placedAt ? ` · ${formatStamp(order.placedAt, locale, zone)}` : ""}
                        </p>
                      </div>
                      <p className="font-semibold tabular-nums">{money(order.total, order.currency)}</p>
                      <Button variant="outline" size="sm" onClick={() => onOpen(order.id)} aria-label={`${o.detail}: ${o.number(order.number)}`}>
                        {o.detail}
                      </Button>
                    </li>
                  ))}
                </ul>
                {data.items.length >= 200 ? <p className="text-sm text-muted">{o.loadMore}</p> : null}
              </>
            )
          }
        </Loaded>
      )}
    </div>
  );
}
