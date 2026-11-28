import {
  MAX_DELIVERY_AREAS,
  MAX_MENU_PRICE,
  MAX_ORDER_TOTAL_ABSOLUTE,
  ORDER_TYPES,
  type OrderSettingsInfo,
  type OrderType,
} from "@hablahora/contracts";
import { formatMoney, formatMoneyInput, parseMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import { Button, Field, Input, SwitchField, Textarea } from "@hablahora/ui";
import { useState } from "react";
import { ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { orderSettingsQuery, write } from "../queries.js";
import { useSave } from "./save.js";

const PRICE_EXAMPLE: Record<CurrencyCode, string> = { CLP: "2.500", USD: "2.50" };

/** Ajustes de pedidos del sitio (solo el administrador los cambia). "Recibiendo pedidos" vive arriba, en la página. */
export function OrderSettingsForm({ info }: { info: OrderSettingsInfo }) {
  const s = info.settings;
  // el interruptor de arriba cambia `accepting` sin tocar lo que se está escribiendo aquí
  const { accepting: _accepting, ...rest } = s;
  return <SettingsFields key={JSON.stringify(rest)} info={info} />;
}

function SettingsFields({ info }: { info: OrderSettingsInfo }) {
  const { t } = useI18n();
  const c = t.orders.settings;
  const canEdit = useCanEdit();
  const s = info.settings;
  const currency = (info.currency in PRICE_EXAMPLE ? info.currency : "CLP") as CurrencyCode;

  const [enabled, setEnabled] = useState(s.enabled);
  const [types, setTypes] = useState<OrderType[]>(s.allowedTypes);
  const [prep, setPrep] = useState(String(s.prepMinutes));
  const [fee, setFee] = useState(formatMoneyInput(s.deliveryFee, currency));
  const [min, setMin] = useState(formatMoneyInput(s.deliveryMinOrder, currency));
  const [max, setMax] = useState(formatMoneyInput(s.maxOrderTotal, currency));
  const [areas, setAreas] = useState(s.deliveryAreas ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const delivery = types.includes("delivery");

  const save = useSave({
    mutation: (body: object) => write<OrderSettingsInfo>("PUT", "/api/merchant/orders/settings", body),
    updates: orderSettingsQuery.queryKey,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    const prepN = /^\d+$/.test(prep.trim()) ? Number(prep) : NaN;
    if (!(prepN >= 0 && prepN <= 480)) next.prep = c.prepInvalid;
    const money = (text: string, cap: number, key: string, empty: "zero" | "null") => {
      const v = parseMoney(text, currency);
      if (v === undefined) next[key] = c.priceInvalid(PRICE_EXAMPLE[currency]);
      else if (v !== null && v > cap) next[key] = c.priceTooHigh(formatMoney(cap, currency));
      else if (v === 0 && empty === "null") next[key] = c.priceInvalid(PRICE_EXAMPLE[currency]);
      return v ?? (empty === "zero" ? 0 : null);
    };
    // sin delivery esos campos no se ven: se conserva lo guardado
    const feeV = delivery ? money(fee, MAX_MENU_PRICE, "fee", "zero") : s.deliveryFee;
    const minV = delivery ? money(min, MAX_MENU_PRICE, "min", "zero") : s.deliveryMinOrder;
    const maxV = money(max, MAX_ORDER_TOTAL_ABSOLUTE, "max", "null");
    if (delivery && areas.trim().length > MAX_DELIVERY_AREAS) next.areas = c.deliveryAreasTooLong(MAX_DELIVERY_AREAS);
    if (types.length === 0) next.types = c.typesRequired;
    setErrors(next);
    if (Object.keys(next).length) return;
    save.mutate({
      enabled,
      allowedTypes: types,
      prepMinutes: prepN,
      deliveryFee: feeV,
      deliveryMinOrder: minV,
      maxOrderTotal: maxV,
      deliveryAreas: delivery ? areas.trim() || null : s.deliveryAreas,
    });
  };

  const disabled = !canEdit || !info.moduleEnabled;

  return (
    <form onSubmit={submit} noValidate className="flex max-w-2xl flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold">{c.title}</h2>
        <p className="text-sm text-muted">{c.hint}</p>
      </div>
      <ReadOnlyNote />
      {!info.moduleEnabled ? <p className="text-sm text-warning">{t.orders.moduleOff}</p> : null}
      <fieldset disabled={disabled} className="flex flex-col gap-5">
        <SwitchField id="os-enabled" label={c.enabled} hint={c.enabledHint} checked={enabled} onCheckedChange={setEnabled} disabled={disabled} />
        <fieldset className="flex flex-col gap-2" aria-describedby={errors.types ? "os-types-error" : undefined}>
          <legend className="text-sm font-semibold">{c.types}</legend>
          <div className="flex flex-wrap gap-2">
            {ORDER_TYPES.map((type) => (
              <label key={type} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-[var(--ui-accent)]"
                  checked={types.includes(type)}
                  onChange={(e) => setTypes(e.target.checked ? [...types, type] : types.filter((x) => x !== type))}
                />
                {t.orders.type[type]}
              </label>
            ))}
          </div>
          {errors.types ? (
            <p id="os-types-error" role="alert" className="text-sm text-danger">
              {errors.types}
            </p>
          ) : null}
        </fieldset>
        <Field id="os-prep" label={c.prepMinutes} hint={c.prepHint} error={errors.prep}>
          <Input id="os-prep" inputMode="numeric" className="sm:w-40" value={prep} aria-invalid={!!errors.prep} onChange={(e) => setPrep(e.target.value)} />
        </Field>
        {delivery ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="os-fee" label={c.deliveryFee} error={errors.fee}>
                <Input id="os-fee" inputMode="decimal" value={fee} aria-invalid={!!errors.fee} onChange={(e) => setFee(e.target.value)} />
              </Field>
              <Field id="os-min" label={c.deliveryMinOrder} error={errors.min}>
                <Input id="os-min" inputMode="decimal" value={min} aria-invalid={!!errors.min} onChange={(e) => setMin(e.target.value)} />
              </Field>
            </div>
            <Field id="os-areas" label={c.deliveryAreas} hint={c.deliveryAreasHint} error={errors.areas}>
              <Textarea id="os-areas" value={areas} aria-invalid={!!errors.areas} onChange={(e) => setAreas(e.target.value)} />
            </Field>
          </>
        ) : null}
        <Field id="os-max" label={c.maxOrderTotal} hint={c.maxHint} error={errors.max}>
          <Input id="os-max" inputMode="decimal" className="sm:w-60" value={max} aria-invalid={!!errors.max} onChange={(e) => setMax(e.target.value)} />
        </Field>
        {!disabled ? (
          <Button type="submit" variant="brand" className="self-start" disabled={save.isPending}>
            {c.save}
          </Button>
        ) : null}
      </fieldset>
    </form>
  );
}
