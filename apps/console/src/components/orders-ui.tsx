import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MAX_CANCEL_REASON, ORDER_TRANSITIONS, type Order, type OrderDetail, type OrderTargetStatus, type OrderType } from "@hablahora/contracts";
import { CURRENCIES, formatMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import { Badge, Button, cn, Field, Sheet, Textarea } from "@hablahora/ui";
import { Bike, ShoppingBag, Utensils } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { errorText } from "../api.js";
import { useI18n, type Locale } from "../i18n.js";
import { formatClock, formatStamp, minutesSince } from "../order-time.js";
import { businessQuery, orderQuery, write } from "../queries.js";
import { Loaded } from "./common.js";

const TYPE_ICON = { pickup: ShoppingBag, dine_in: Utensils, delivery: Bike } as const satisfies Record<OrderType, unknown>;

/** Monto en la moneda del pedido (una moneda desconocida se muestra como número, sin romper la pantalla). */
export function money(amount: number, currency: string): string {
  return currency in CURRENCIES ? formatMoney(amount, currency as CurrencyCode) : String(amount);
}

/** La zona horaria del negocio (la del navegador mientras carga). */
export function useBusinessZone(): string {
  const tz = useQuery(businessQuery).data?.timezone;
  return tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Reloj que se actualiza cada 30 s, para el "hace 5 min" de las tarjetas. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

const pick = (locale: Locale, es: string, en: string | null) => (locale === "en" && en ? en : es);

/** Cambia el estado de un pedido (el equipo puede) y deja al día el tablero, el contador y el detalle. */
export function useOrderStatus(onDone?: () => void) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; status: OrderTargetStatus; reason?: string }) =>
      write<OrderDetail>("POST", `/api/merchant/orders/${v.id}/status`, { status: v.status, ...(v.reason ? { reason: v.reason } : {}) }),
    onSuccess: () => {
      toast.success(t.orders.statusChanged);
      onDone?.();
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
    // también al fallar (p. ej. otro del equipo ya lo movió): se ve el estado real
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["orders"] }),
  });
}

export function TypeBadge({ type }: { type: OrderType }) {
  const { t } = useI18n();
  const Icon = TYPE_ICON[type];
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-2.5 py-0.5 text-xs font-semibold ring-1 ring-line">
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {t.orders.type[type]}
    </span>
  );
}

const STATUS_TONE = { new: "info", preparing: "warning", ready: "success", completed: "neutral", cancelled: "danger", draft: "neutral" } as const;

export function OrderStatusBadge({ status }: { status: Order["status"] }) {
  const { t } = useI18n();
  return <Badge tone={STATUS_TONE[status]}>{t.orders.status[status]}</Badge>;
}

/** Dónde va el pedido: la mesa o la dirección de entrega (con sus indicaciones). */
function Where({ order }: { order: Order }) {
  const { t } = useI18n();
  if (order.type === "dine_in") return <p className="font-semibold">{order.tableName ? t.orders.tableName(order.tableName) : t.orders.tableMissing}</p>;
  if (order.type === "delivery") {
    return (
      <div>
        <p className="font-semibold">{order.deliveryAddress ?? t.orders.addressMissing}</p>
        {order.deliveryNotes ? <p className="text-sm text-muted">{order.deliveryNotes}</p> : null}
      </div>
    );
  }
  return null;
}

/** Los productos con sus opciones y cantidades. */
export function OrderLines({ order }: { order: Order }) {
  const { locale, t } = useI18n();
  return (
    <ul aria-label={t.orders.items} className="flex flex-col gap-1.5 text-sm">
      {order.items.map((it) => (
        <li key={it.id}>
          <p>
            <span className="font-semibold tabular-nums">{it.quantity}×</span> {pick(locale, it.name, it.nameEn)}
          </p>
          {it.options.length ? (
            <ul className="pl-5 text-muted">
              {it.options.map((o, i) => (
                <li key={i}>
                  {pick(locale, o.group, o.groupEn)}: {pick(locale, o.name, o.nameEn)}
                  {o.priceDelta > 0 ? ` (+${money(o.priceDelta, order.currency)})` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {it.notes ? <p className="pl-5 text-muted italic">{it.notes}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/** Botones del siguiente estado (según la máquina de estados) y cancelar. */
export function OrderActions({
  order,
  canAct,
  busy,
  onChange,
  onCancel,
}: {
  order: Order;
  canAct: boolean;
  busy: boolean;
  onChange: (status: OrderTargetStatus) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  if (!canAct) return null;
  const next = ORDER_TRANSITIONS[order.status];
  if (!next.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {next
        .filter((s) => s !== "cancelled")
        .map((s) => (
          <Button key={s} variant="brand" size="sm" disabled={busy} onClick={() => onChange(s)}>
            {t.orders.action[s]}
          </Button>
        ))}
      {next.includes("cancelled") ? (
        <Button variant="outline" size="sm" className="text-danger" disabled={busy} onClick={onCancel}>
          {t.orders.cancelOrder}
        </Button>
      ) : null}
    </div>
  );
}

/** Una tarjeta del tablero. */
export function OrderCard({
  order,
  now,
  canAct,
  busy,
  onChange,
  onCancel,
  onOpen,
}: {
  order: Order;
  now: number;
  canAct: boolean;
  busy: boolean;
  onChange: (status: OrderTargetStatus) => void;
  onCancel: () => void;
  onOpen: () => void;
}) {
  const { t, locale } = useI18n();
  const zone = useBusinessZone();
  const title = t.orders.number(order.number);
  return (
    <article aria-label={title} className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-lg font-semibold tabular-nums">{title}</h3>
        <TypeBadge type={order.type} />
        {order.placedAt ? (
          <span className="ml-auto text-sm text-muted tabular-nums" title={formatStamp(order.placedAt, locale, zone)}>
            {t.orders.ago(minutesSince(order.placedAt, now))}
          </span>
        ) : null}
      </div>
      <Where order={order} />
      <p className="text-sm">
        {order.contactName ?? t.orders.noContact}
        {order.contactPhone ? <span className="text-muted"> · {order.contactPhone}</span> : null}
      </p>
      {order.requestedFor ? (
        <p className="text-sm font-semibold">{t.orders.requestedFor(formatStamp(order.requestedFor, locale, zone))}</p>
      ) : null}
      <OrderLines order={order} />
      {order.notes ? (
        <p className="rounded-lg bg-warning-bg px-3 py-2 text-sm text-warning">
          <span className="font-semibold">{t.orders.notes}:</span> {order.notes}
        </p>
      ) : null}
      <p className="flex items-baseline justify-between border-t border-line pt-2 font-semibold">
        <span>{t.orders.total}</span>
        <span className="tabular-nums">{money(order.total, order.currency)}</span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <OrderActions order={order} canAct={canAct} busy={busy} onChange={onChange} onCancel={onCancel} />
        <Button variant="ghost" size="sm" className="ml-auto" onClick={onOpen} aria-label={`${t.orders.detail}: ${title}`}>
          {t.orders.detail}
        </Button>
      </div>
    </article>
  );
}

/** Quién hizo el cambio: 'customer', 'agent' o 'staff:<id>'. */
function actorLabel(actor: string, labels: Record<string, string>): string {
  return labels[actor.split(":")[0]!] ?? actor;
}

/** El detalle de un pedido con su historial de eventos. */
export function OrderDetailSheet({
  id,
  canAct,
  busy,
  onChange,
  onCancel,
  onClose,
}: {
  id: string | null;
  canAct: boolean;
  busy: boolean;
  onChange: (id: string, status: OrderTargetStatus) => void;
  onCancel: (order: Order) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const zone = useBusinessZone();
  const detail = useQuery({ ...orderQuery(id ?? ""), enabled: id !== null });
  return (
    <Sheet open={id !== null} onOpenChange={(open) => !open && onClose()} title={detail.data ? t.orders.detailTitle(detail.data.number) : t.orders.title}>
      {id ? (
        <Loaded query={detail}>
          {(o) => (
            <div className="flex flex-col gap-5">
              <div className="flex flex-wrap items-center gap-2">
                <OrderStatusBadge status={o.status} />
                <TypeBadge type={o.type} />
              </div>
              <Where order={o} />
              <div>
                <p className="text-sm font-semibold">{t.orders.contact}</p>
                <p className="text-sm">
                  {o.contactName ?? t.orders.noContact}
                  {o.contactPhone ? ` · ${o.contactPhone}` : ""}
                  {o.contactEmail ? ` · ${o.contactEmail}` : ""}
                </p>
              </div>
              {o.requestedFor ? <p className="text-sm font-semibold">{t.orders.requestedFor(formatStamp(o.requestedFor, locale, zone))}</p> : null}
              <OrderLines order={o} />
              {o.notes ? (
                <p className="text-sm">
                  <span className="font-semibold">{t.orders.notes}:</span> {o.notes}
                </p>
              ) : null}
              {o.cancelReason ? (
                <p className="text-sm text-danger">
                  <span className="font-semibold">{t.orders.cancelReason}:</span> {o.cancelReason}
                </p>
              ) : null}
              <dl className="flex flex-col gap-1 border-t border-line pt-3 text-sm">
                <Line label={t.orders.subtotal} value={money(o.subtotal, o.currency)} />
                {o.deliveryFee > 0 ? <Line label={t.orders.deliveryFee} value={money(o.deliveryFee, o.currency)} /> : null}
                <Line label={t.orders.total} value={money(o.total, o.currency)} strong />
              </dl>
              <OrderActions order={o} canAct={canAct} busy={busy} onChange={(s) => onChange(o.id, s)} onCancel={() => onCancel(o)} />
              <section aria-labelledby="order-history-title" className="flex flex-col gap-2 border-t border-line pt-3">
                <h3 id="order-history-title" className="text-sm font-semibold">
                  {t.orders.history}
                </h3>
                <ol className="flex flex-col gap-1.5 text-sm">
                  {o.events.map((e) => (
                    <li key={e.id} className="flex flex-wrap gap-x-2">
                      <span className="font-semibold">{t.orders.eventNames[e.event] ?? e.event}</span>
                      <span className="text-muted">
                        {formatStamp(e.createdAt, locale, zone)} · {actorLabel(e.actor, t.orders.actors)}
                      </span>
                      {typeof e.payload.reason === "string" && e.payload.reason ? <span className="w-full text-muted italic">{e.payload.reason}</span> : null}
                    </li>
                  ))}
                </ol>
              </section>
            </div>
          )}
        </Loaded>
      ) : null}
    </Sheet>
  );
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={cn("flex justify-between", strong && "font-semibold")}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

/** Pide el motivo antes de cancelar (obligatorio: queda en el historial). */
export function CancelSheet({ order, onClose }: { order: Pick<Order, "id" | "number"> | null; onClose: () => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | undefined>();
  const status = useOrderStatus(() => {
    setReason("");
    onClose();
  });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = reason.trim();
    if (!text) return setError(t.orders.cancelReasonRequired);
    if (text.length > MAX_CANCEL_REASON) return setError(t.orders.cancelReasonTooLong(MAX_CANCEL_REASON));
    setError(undefined);
    if (order) status.mutate({ id: order.id, status: "cancelled", reason: text });
  };
  return (
    <Sheet
      open={order !== null}
      onOpenChange={(open) => {
        if (!open) {
          setReason("");
          setError(undefined);
          onClose();
        }
      }}
      title={t.orders.cancelTitle(order?.number ?? null)}
    >
      <form className="flex flex-col gap-5" onSubmit={submit} noValidate>
        <Field id="cancel-reason" label={t.orders.cancelReason} hint={t.orders.cancelReasonHint} error={error}>
          <Textarea
            id="cancel-reason"
            value={reason}
            maxLength={MAX_CANCEL_REASON + 50}
            aria-invalid={!!error}
            aria-describedby={error ? "cancel-reason-error" : "cancel-reason-hint"}
            aria-required="true"
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" variant="brand" disabled={status.isPending}>
            {t.orders.cancelConfirm}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            {t.orders.keepOrder}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}

