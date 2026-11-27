import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { COUNTRIES, type Business, type Location } from "@hablahora/contracts";
import { Badge, Button, Field, Input, Select, Textarea } from "@hablahora/ui";
import { MapPin, Plus } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { PageHeader, useSite } from "../components/AppShell.js";
import { Card, Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { businessQuery, locationsQuery, write } from "../queries.js";
import { siteColor } from "../site.js";
import { useSave } from "./save.js";

const FICHA = ["phone", "directions", "parking", "publicHours", "website", "social"] as const;

/** http o https, sin usuario ni contraseña (igual que el servidor); vacío = sin dato. */
function isWebUrl(v: string): boolean {
  if (!v) return true;
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

const TIME_ZONES: string[] = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];

export function BusinessPage() {
  const { t } = useI18n();
  const business = useQuery(businessQuery);
  return (
    <>
      <PageHeader title={t.nav.business} subtitle={t.cfg.business.subtitle} perSite />
      <ReadOnlyNote />
      <Loaded query={business}>{(b) => <BusinessForm business={b} />}</Loaded>
      <Sites />
    </>
  );
}

/** Sitios de la empresa: cuál está elegido, su chat y el alta de uno nuevo (con el límite del plan). */
function Sites() {
  const { t } = useI18n();
  const s = t.sites;
  const canEdit = useCanEdit();
  const locations = useQuery(locationsQuery);
  const { current, choose } = useSite();
  const [adding, setAdding] = useState(false);

  return (
    <Card title={s.title} hint={s.subtitle} className="mt-8">
      <Loaded query={locations}>
        {({ items, maxLocations }) => (
          <>
            <ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
              {items.map((l, i) => (
                <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                  <MapPin className="h-4 w-4 flex-none" style={{ color: siteColor(i) }} aria-hidden="true" />
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="flex flex-wrap items-center gap-2 font-semibold">
                      {l.name}
                      {l.id === current?.id && items.length > 1 ? <Badge tone="info">{s.current}</Badge> : null}
                    </p>
                    <p className="text-sm text-muted">
                      {[l.address, l.chatEnabled ? s.chatOn : s.chatOff].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  {l.id !== current?.id ? (
                    <Button variant="outline" size="sm" onClick={() => choose(l.id)}>
                      {s.configure}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="text-sm text-muted">{s.planLimit(maxLocations ?? items.length)}</p>
            {canEdit && !adding && (maxLocations == null || items.length < maxLocations) ? (
              <div>
                <Button variant="outline" onClick={() => setAdding(true)}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  {s.add}
                </Button>
              </div>
            ) : null}
            {adding ? <NewSiteForm onDone={() => setAdding(false)} /> : null}
          </>
        )}
      </Loaded>
    </Card>
  );
}

function NewSiteForm({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const s = t.sites;
  const schema = z.object({
    name: z.string().trim().min(1, t.cfg.common.required).max(120),
    address: z.string().trim().max(300),
  });
  const form = useForm({ resolver: zodResolver(schema), defaultValues: { name: "", address: "" } });
  const save = useSave({
    mutation: (v: z.infer<typeof schema>) => write<Location>("POST", "/api/merchant/locations", { name: v.name, address: v.address || null }),
    invalidates: [locationsQuery.queryKey],
    form: form as never,
    successText: (l) => s.created(l.name),
  });
  const err = form.formState.errors;
  return (
    <form
      className="flex flex-col gap-4 rounded-xl border border-line p-4"
      onSubmit={form.handleSubmit((v) => save.mutate(v, { onSuccess: onDone }))}
      noValidate
    >
      <Field id="site-name" label={s.name} hint={s.nameHint} error={err.name?.message}>
        <Input id="site-name" aria-invalid={!!err.name} {...form.register("name")} />
      </Field>
      <Field id="site-address" label={`${s.address} (${t.cfg.common.optional.toLowerCase()})`}>
        <Input id="site-address" autoComplete="street-address" {...form.register("address")} />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="brand" disabled={save.isPending}>
          {t.cfg.common.add}
        </Button>
        <Button variant="outline" onClick={onDone}>
          {t.common.cancel}
        </Button>
      </div>
    </form>
  );
}

function BusinessForm({ business }: { business: Business }) {
  const { t, locale } = useI18n();
  const c = t.cfg.business;
  const canEdit = useCanEdit();
  const schema = z.object({
    name: z.string().trim().min(1, t.cfg.common.required).max(120),
    locationName: z.string().trim().min(1, t.cfg.common.required).max(120),
    address: z.string().trim().max(300),
    timezone: z.string().refine((tz) => TIME_ZONES.length === 0 || TIME_ZONES.includes(tz) || tz === "UTC", c.timezoneInvalid),
    defaultLocale: z.enum(["es", "en"]),
    phone: z.string().trim().max(40, c.tooLong(40)),
    directions: z.string().trim().max(400, c.tooLong(400)),
    parking: z.string().trim().max(300, c.tooLong(300)),
    publicHours: z.string().trim().max(400, c.tooLong(400)),
    website: z.string().trim().max(300, c.tooLong(300)).refine(isWebUrl, c.websiteInvalid),
    social: z.string().trim().max(300, c.tooLong(300)),
  });
  const form = useForm({
    resolver: zodResolver(schema),
    defaultValues: {
      name: business.name,
      locationName: business.locationName,
      address: business.address ?? "",
      timezone: business.timezone,
      defaultLocale: business.defaultLocale,
      phone: business.phone ?? "",
      directions: business.directions ?? "",
      parking: business.parking ?? "",
      publicHours: business.publicHours ?? "",
      website: business.website ?? "",
      social: business.social ?? "",
    },
  });
  const save = useSave({
    mutation: (v: z.infer<typeof schema>) => {
      const { phone, directions, parking, publicHours, website, social, ...rest } = v;
      // de la ficha solo viajan los campos que cambiaron; vacío = null (sin dato)
      const ficha: Partial<Record<(typeof FICHA)[number], string | null>> = {};
      for (const [k, val] of Object.entries({ phone, directions, parking, publicHours, website, social }) as [(typeof FICHA)[number], string][]) {
        if (val !== (business[k] ?? "")) ficha[k] = val || null;
      }
      return write<Business>("PATCH", "/api/merchant/business", { ...rest, address: rest.address || null, ...ficha });
    },
    updates: businessQuery.queryKey,
    invalidates: [["me"], locationsQuery.queryKey],
    form: form as never,
  });
  const err = form.formState.errors;

  return (
    <form onSubmit={form.handleSubmit((v) => save.mutate(v))} noValidate>
      <fieldset disabled={!canEdit} className="flex flex-col gap-6">
        <Card>
          <Field id="name" label={c.name} error={err.name?.message}>
            <Input id="name" aria-invalid={!!err.name} {...form.register("name")} />
          </Field>
          <Field id="locationName" label={c.locationName} hint={c.locationHint} error={err.locationName?.message}>
            <Input id="locationName" aria-invalid={!!err.locationName} {...form.register("locationName")} />
          </Field>
          <Field id="address" label={`${c.address} (${t.cfg.common.optional.toLowerCase()})`}>
            <Input id="address" autoComplete="street-address" {...form.register("address")} />
          </Field>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-semibold">{c.countryAndCurrency}</p>
            <p>
              {COUNTRIES[business.country][locale]} · {business.currency}
            </p>
            <p className="text-sm text-muted">{c.countryAndCurrencyHint}</p>
          </div>
          <Field id="timezone" label={c.timezone} hint={c.timezoneHint} error={err.timezone?.message}>
            <Input id="timezone" list="timezones" aria-invalid={!!err.timezone} {...form.register("timezone")} />
          </Field>
          <datalist id="timezones">
            {TIME_ZONES.map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>
          <Field id="defaultLocale" label={c.locale} hint={c.localeHint}>
            <Select id="defaultLocale" {...form.register("defaultLocale")}>
              <option value="es">Español</option>
              <option value="en">English</option>
            </Select>
          </Field>
        </Card>
        <Card title={c.ficha} hint={c.fichaHint}>
          <Field id="phone" label={`${c.phone} (${t.cfg.common.optional.toLowerCase()})`} error={err.phone?.message}>
            <Input id="phone" type="tel" autoComplete="tel" maxLength={40} aria-invalid={!!err.phone} {...form.register("phone")} />
          </Field>
          <Field id="directions" label={`${c.directions} (${t.cfg.common.optional.toLowerCase()})`} error={err.directions?.message}>
            <Textarea id="directions" rows={3} maxLength={400} aria-invalid={!!err.directions} {...form.register("directions")} />
          </Field>
          <Field id="parking" label={`${c.parking} (${t.cfg.common.optional.toLowerCase()})`} error={err.parking?.message}>
            <Textarea id="parking" rows={2} maxLength={300} aria-invalid={!!err.parking} {...form.register("parking")} />
          </Field>
          <Field id="publicHours" label={`${c.publicHours} (${t.cfg.common.optional.toLowerCase()})`} hint={c.publicHoursHint} error={err.publicHours?.message}>
            <Textarea id="publicHours" rows={3} maxLength={400} aria-invalid={!!err.publicHours} {...form.register("publicHours")} />
          </Field>
          <Field id="website" label={`${c.website} (${t.cfg.common.optional.toLowerCase()})`} error={err.website?.message}>
            <Input id="website" type="url" inputMode="url" maxLength={300} placeholder="https://" aria-invalid={!!err.website} {...form.register("website")} />
          </Field>
          <Field id="social" label={`${c.social} (${t.cfg.common.optional.toLowerCase()})`} error={err.social?.message}>
            <Textarea id="social" rows={2} maxLength={300} aria-invalid={!!err.social} {...form.register("social")} />
          </Field>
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
