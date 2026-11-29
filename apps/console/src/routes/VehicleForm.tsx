import { zodResolver } from "@hookform/resolvers/zod";
import {
  MAX_PHOTO_URL,
  MAX_VEHICLE_KM,
  MAX_VEHICLE_PHOTOS,
  MAX_VEHICLE_PRICE,
  MAX_VEHICLE_DESCRIPTION,
  MAX_STOCK_CODE,
  MAX_VEHICLE_YEAR,
  MIN_VEHICLE_YEAR,
  VEHICLE_BODY_TYPES,
  VEHICLE_CONDITIONS,
  VEHICLE_FUELS,
  VEHICLE_LABELS,
  VEHICLE_TRANSMISSIONS,
  VehicleInput,
  photoUrlProblem,
  type Vehicle,
} from "@hablahora/contracts";
import { formatMoney, formatMoneyInput, parseMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import { Button, Field, Input, Select, Textarea } from "@hablahora/ui";
import { Plus, X } from "lucide-react";
import { useMemo } from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { z } from "zod";
import { useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { VEHICLES_KEY, write } from "../queries.js";
import { useSave } from "./save.js";

export const PRICE_EXAMPLE: Record<CurrencyCode, string> = { CLP: "12.990.000", USD: "18500.00" };

const STOCK_FORMAT = /^[\p{L}\p{N}][\p{L}\p{N} ._\-/#]*$/u;
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;

/**
 * Formulario de una unidad. Los campos son texto (como los escribe la persona); el esquema los valida con los
 * mismos límites que `VehicleInput` de contracts y los convierte (precio con parseMoney, números enteros) antes
 * de enviarlos. Si no se pasa `vehicle`, es un alta.
 */
export function VehicleForm({
  vehicle,
  currency,
  sites,
  onDone,
  onDelete,
}: {
  vehicle: Vehicle | null;
  currency: CurrencyCode;
  sites: { id: string; name: string }[];
  onDone: () => void;
  onDelete?: () => void;
}) {
  const { t, locale } = useI18n();
  const f = t.vehicles.form;
  const e = f.errors;
  const canEdit = useCanEdit();

  const schema = useMemo(() => {
    const text = (max: number, required = false) => {
      const base = z.string().trim().max(max, e.tooLong(max)).regex(NO_CONTROL, e.invalid);
      return required ? base.min(1, e.required) : base;
    };
    const longText = (max: number) =>
      z.string().trim().max(max, e.tooLong(max)).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/, e.invalid);
    return z
      .object({
        stockCode: z.string().trim().min(1, e.required).max(MAX_STOCK_CODE, e.tooLong(MAX_STOCK_CODE)).regex(STOCK_FORMAT, e.stockFormat),
        locationId: z.string(),
        brand: text(60, true),
        model: text(60, true),
        version: text(80),
        year: z.string().trim().refine((v) => /^\d{4}$/.test(v) && Number(v) >= MIN_VEHICLE_YEAR && Number(v) <= MAX_VEHICLE_YEAR, e.year),
        condition: z.enum(VEHICLE_CONDITIONS),
        bodyType: z.enum(VEHICLE_BODY_TYPES),
        fuel: z.enum(VEHICLE_FUELS),
        transmission: z.enum(VEHICLE_TRANSMISSIONS),
        mileageKm: z.string().trim().refine((v) => v === "" || (/^\d{1,7}$/.test(v) && Number(v) <= MAX_VEHICLE_KM), e.km),
        color: text(40),
        price: z.string().superRefine((v, ctx) => {
          const p = parseMoney(v, currency);
          if (p === undefined) ctx.addIssue({ code: "custom", message: e.price(PRICE_EXAMPLE[currency]) });
          else if (p !== null && p > MAX_VEHICLE_PRICE) ctx.addIssue({ code: "custom", message: e.priceHigh(formatMoney(MAX_VEHICLE_PRICE, currency)) });
        }),
        priceNote: text(80),
        description: longText(MAX_VEHICLE_DESCRIPTION),
        descriptionEn: longText(MAX_VEHICLE_DESCRIPTION),
        photos: z
          .array(z.object({ url: z.string().trim().refine((u) => u === "" || (u.length <= MAX_PHOTO_URL && photoUrlProblem(u) === null), e.photo) }))
          .max(MAX_VEHICLE_PHOTOS, e.photoCount),
      })
      .superRefine((v, ctx) => {
        if (v.condition === "used" && v.mileageKm === "") ctx.addIssue({ code: "custom", path: ["mileageKm"], message: e.usedKm });
      });
  }, [e, currency]);
  type Values = z.infer<typeof schema>;

  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      stockCode: vehicle?.stockCode ?? "",
      locationId: vehicle?.site.id ?? sites[0]?.id ?? "",
      brand: vehicle?.brand ?? "",
      model: vehicle?.model ?? "",
      version: vehicle?.version ?? "",
      year: vehicle ? String(vehicle.year) : String(new Date().getFullYear()),
      condition: vehicle?.condition ?? "used",
      bodyType: vehicle?.bodyType ?? "sedan",
      fuel: vehicle?.fuel ?? "gasoline",
      transmission: vehicle?.transmission ?? "automatic",
      mileageKm: vehicle?.mileageKm == null ? "" : String(vehicle.mileageKm),
      color: vehicle?.color ?? "",
      price: formatMoneyInput(vehicle?.price ?? null, currency),
      priceNote: vehicle?.priceNote ?? "",
      description: vehicle?.description ?? "",
      descriptionEn: vehicle?.descriptionEn ?? "",
      photos: (vehicle?.photos ?? []).map((url) => ({ url })),
    },
  });
  const photos = useFieldArray({ control: form.control, name: "photos" });
  const err = form.formState.errors;

  const save = useSave({
    mutation: (v: Values) => {
      const body = {
        stockCode: v.stockCode,
        ...(sites.length > 1 && v.locationId ? { locationId: v.locationId } : {}),
        brand: v.brand,
        model: v.model,
        version: v.version || null,
        year: Number(v.year),
        condition: v.condition,
        bodyType: v.bodyType,
        fuel: v.fuel,
        transmission: v.transmission,
        mileageKm: v.mileageKm === "" ? null : Number(v.mileageKm),
        color: v.color || null,
        price: parseMoney(v.price, currency) ?? null,
        priceNote: v.priceNote || null,
        description: v.description || null,
        descriptionEn: v.descriptionEn || null,
        photos: v.photos.map((p) => p.url.trim()).filter(Boolean),
      };
      // el mismo contrato que usa el servidor: lo que no pase aquí tampoco pasaría allá
      const checked = VehicleInput.safeParse(body);
      if (!checked.success) throw new Error("invalid_input");
      return vehicle ? write<Vehicle>("PATCH", `/api/merchant/vehicles/${vehicle.id}`, body) : write<Vehicle>("POST", "/api/merchant/vehicles", body);
    },
    invalidates: [VEHICLES_KEY],
    successText: vehicle ? undefined : f.created,
    onResult: onDone,
  });

  const label = (group: keyof typeof VEHICLE_LABELS, key: string) => (VEHICLE_LABELS[group] as Record<string, { es: string; en: string }>)[key]![locale];

  const select = (name: "condition" | "bodyType" | "fuel" | "transmission", text: string, options: readonly string[]) => (
    <Field id={`v-${name}`} label={text}>
      <Select id={`v-${name}`} {...form.register(name)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {label(name, o)}
          </option>
        ))}
      </Select>
    </Field>
  );

  return (
    <form onSubmit={form.handleSubmit((v) => save.mutate(v))} noValidate aria-label={vehicle ? `${f.editTitle}: ${vehicle.stockCode}` : f.newTitle}>
      <fieldset disabled={!canEdit} className="flex flex-col gap-5">
        <Field id="v-stock" label={f.stockCode} hint={f.stockCodeHint} error={err.stockCode?.message}>
          <Input id="v-stock" aria-invalid={!!err.stockCode} {...form.register("stockCode")} />
        </Field>
        {sites.length > 1 ? (
          <Field id="v-site" label={f.site}>
            <Select id="v-site" {...form.register("locationId")}>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="v-brand" label={f.brand} error={err.brand?.message}>
            <Input id="v-brand" aria-invalid={!!err.brand} {...form.register("brand")} />
          </Field>
          <Field id="v-model" label={f.model} error={err.model?.message}>
            <Input id="v-model" aria-invalid={!!err.model} {...form.register("model")} />
          </Field>
          <Field id="v-version" label={f.version} error={err.version?.message}>
            <Input id="v-version" aria-invalid={!!err.version} {...form.register("version")} />
          </Field>
          <Field id="v-year" label={f.year} error={err.year?.message}>
            <Input id="v-year" inputMode="numeric" aria-invalid={!!err.year} {...form.register("year")} />
          </Field>
          {select("condition", f.condition, VEHICLE_CONDITIONS)}
          {select("bodyType", f.bodyType, VEHICLE_BODY_TYPES)}
          {select("fuel", f.fuel, VEHICLE_FUELS)}
          {select("transmission", f.transmission, VEHICLE_TRANSMISSIONS)}
          <Field id="v-km" label={f.mileage} error={err.mileageKm?.message}>
            <Input id="v-km" inputMode="numeric" aria-invalid={!!err.mileageKm} {...form.register("mileageKm")} />
          </Field>
          <Field id="v-color" label={f.color} error={err.color?.message}>
            <Input id="v-color" aria-invalid={!!err.color} {...form.register("color")} />
          </Field>
          <Field id="v-price" label={f.price} hint={f.priceHint(PRICE_EXAMPLE[currency])} error={err.price?.message}>
            <Input id="v-price" inputMode="decimal" aria-invalid={!!err.price} {...form.register("price")} />
          </Field>
          <Field id="v-price-note" label={f.priceNote} hint={f.priceNoteHint} error={err.priceNote?.message}>
            <Input id="v-price-note" aria-invalid={!!err.priceNote} {...form.register("priceNote")} />
          </Field>
        </div>
        <Field id="v-description" label={f.description} error={err.description?.message}>
          <Textarea id="v-description" aria-invalid={!!err.description} {...form.register("description")} />
        </Field>
        <Field id="v-description-en" label={f.descriptionEn} error={err.descriptionEn?.message}>
          <Textarea id="v-description-en" aria-invalid={!!err.descriptionEn} {...form.register("descriptionEn")} />
        </Field>

        <fieldset className="flex flex-col gap-3">
          <legend className="text-sm font-semibold">{f.photos}</legend>
          <p className="text-sm text-muted">{f.photosHint}</p>
          {photos.fields.map((field, i) => {
            const message = err.photos?.[i]?.url?.message;
            return (
              <div key={field.id} className="flex items-start gap-2">
                <Field id={`v-photo-${i}`} label={f.photo(i + 1)} error={message} className="flex-1">
                  <Input id={`v-photo-${i}`} inputMode="url" aria-invalid={!!message} {...form.register(`photos.${i}.url` as const)} />
                </Field>
                {canEdit ? (
                  <Button type="button" variant="ghost" size="sm" className="mt-7" aria-label={f.removePhoto(i + 1)} onClick={() => photos.remove(i)}>
                    <X className="h-4 w-4" aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            );
          })}
          {err.photos?.message || err.photos?.root?.message ? (
            <p role="alert" className="text-sm text-danger">
              {err.photos?.message ?? err.photos?.root?.message}
            </p>
          ) : null}
          {canEdit && photos.fields.length < MAX_VEHICLE_PHOTOS ? (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => photos.append({ url: "" })}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              {f.addPhoto}
            </Button>
          ) : null}
        </fieldset>

        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {f.save}
            </Button>
            <Button type="button" variant="outline" onClick={onDone}>
              {t.common.cancel}
            </Button>
            {vehicle && onDelete ? (
              <Button type="button" variant="ghost" className="ml-auto text-danger" onClick={onDelete}>
                {f.delete}
              </Button>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}
