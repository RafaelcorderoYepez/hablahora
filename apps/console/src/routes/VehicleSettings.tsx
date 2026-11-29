import { MAX_PRICE_DISCLAIMER, type VehicleSettingsInfo } from "@hablahora/contracts";
import { Button, Field, SwitchField, Textarea } from "@hablahora/ui";
import { useState } from "react";
import { Card } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { VEHICLES_KEY, vehicleSettingsQuery, write } from "../queries.js";
import { useSave } from "./save.js";

/** Ajustes del inventario: si el agente lo ofrece, si muestra precios y el aviso que acompaña a los precios. */
export function VehicleSettingsCard({ info, canEdit }: { info: VehicleSettingsInfo; canEdit: boolean }) {
  const { t } = useI18n();
  const s = t.vehicles.settings;
  const [enabled, setEnabled] = useState(info.settings.enabled);
  const [showPrices, setShowPrices] = useState(info.settings.showPrices);
  const [es, setEs] = useState(info.settings.priceDisclaimerEs ?? "");
  const [en, setEn] = useState(info.settings.priceDisclaimerEn ?? "");
  const [errors, setErrors] = useState<{ es?: string; en?: string }>({});
  const save = useSave({
    mutation: (body: object) => write<VehicleSettingsInfo>("PATCH", "/api/merchant/vehicle-settings", body),
    updates: vehicleSettingsQuery.queryKey,
    invalidates: [VEHICLES_KEY],
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: { es?: string; en?: string } = {};
    if (es.trim().length > MAX_PRICE_DISCLAIMER) next.es = s.tooLong;
    if (en.trim().length > MAX_PRICE_DISCLAIMER) next.en = s.tooLong;
    setErrors(next);
    if (next.es || next.en) return;
    save.mutate({ enabled, showPrices, priceDisclaimerEs: es.trim() || null, priceDisclaimerEn: en.trim() || null });
  };

  return (
    <Card title={s.title}>
      <form onSubmit={submit} noValidate aria-label={s.title}>
        <fieldset disabled={!canEdit} className="flex flex-col gap-5">
          <SwitchField id="veh-enabled" label={s.enabled} hint={s.enabledHint} checked={enabled} onCheckedChange={setEnabled} disabled={!canEdit || !info.moduleEnabled} />
          <SwitchField id="veh-show-prices" label={s.showPrices} hint={s.showPricesHint} checked={showPrices} onCheckedChange={setShowPrices} disabled={!canEdit} />
          <p className="text-sm text-muted">{s.disclaimerHint}</p>
          <Field id="veh-disclaimer-es" label={s.disclaimerEs} error={errors.es}>
            <Textarea id="veh-disclaimer-es" value={es} aria-invalid={!!errors.es} onChange={(e) => setEs(e.target.value)} />
          </Field>
          <Field id="veh-disclaimer-en" label={s.disclaimerEn} error={errors.en}>
            <Textarea id="veh-disclaimer-en" value={en} aria-invalid={!!errors.en} onChange={(e) => setEn(e.target.value)} />
          </Field>
          {canEdit ? (
            <div>
              <Button type="submit" variant="brand" disabled={save.isPending}>
                {s.save}
              </Button>
            </div>
          ) : null}
        </fieldset>
      </form>
    </Card>
  );
}
