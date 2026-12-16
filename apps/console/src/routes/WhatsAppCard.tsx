import { useMutation, useQuery, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import type { WhatsAppConnectResult, WhatsAppReminderItem, WhatsAppSetupInfo, WhatsAppSiteStatus, WhatsAppTemplateSetting } from "@hablahora/contracts";
import { Badge, Button, ConfirmDialog, Field, Input, Select, SwitchField } from "@hablahora/ui";
import { AlertTriangle, Copy, MessageSquareText } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, errorText } from "../api.js";
import { Disclosure, siteCounts } from "../components/Disclosure.js";
import { Card, useCanEdit } from "../components/common.js";
import { useI18n, type Locale } from "../i18n.js";
import { whatsappRemindersQuery, whatsappStatusQuery, write } from "../queries.js";

const BASE = "/api/merchant/integrations/whatsapp";
// las mismas formas que valida la API (contracts); el servidor vuelve a validar todo
const ID_RE = /^\d{5,30}$/;
const TOKEN_RE = /^[\x21-\x7e]{16,1000}$/;
const SECRET_RE = /^[\x21-\x7e]{16,200}$/;
const NAME_RE = /^[a-z0-9_]{1,255}$/;
const LANGUAGES = ["es", "es_CL", "es_AR", "es_MX", "en", "en_US"];
const EVENTS = ["booking_reminder", "booking_confirmed", "booking_cancelled"] as const;
const STATE_TONE: Record<string, "success" | "warning" | "danger" | "info" | undefined> = {
  sent: "info",
  delivered: "success",
  read: "success",
  failed: "danger",
  pending: "warning",
  sending: "warning",
  unconfirmed: "warning",
};
const TEMPLATE_TONE: Record<string, "success" | "warning" | "danger" | undefined> = { approved: "success", pending: "warning", rejected: "danger", paused: "warning", not_found: "danger", error: "danger" };

/** "2026-10-15T10:30" (hora local del sitio): se formatea como viene, sin pasar por la zona del navegador. */
export const localWhen = (iso: string, locale: Locale) => {
  const [d, hm] = iso.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const date = new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, day)));
  return `${date} ${hm ?? ""}`.trim();
};
export const createdOn = (iso: string, locale: Locale) => new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

export function WhatsAppSection({ sites }: { sites: WhatsAppSiteStatus[] }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const anyOwn = sites.some((s) => s.connection?.mode === "own");
  const c = siteCounts(sites.map((x) => (x.connection ? x.connection.status : "none")));
  return (
    <Disclosure name={w.title} summary={t.integrations.acc.sites(c.ok, c.n, c.attention)} mark={c.attention > 0 ? "attention" : c.ok > 0 ? "ok" : "none"} forceOpen={c.attention > 0}>
    <Card hint={w.hint} className="border-0 bg-transparent p-0 sm:p-0">
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {sites.map((site) => (
          <WhatsAppRow key={site.locationId} site={site} showName={sites.length > 1} />
        ))}
      </ul>
      {anyOwn ? <RecentList sites={sites} /> : null}
    </Card>
    </Disclosure>
  );
}

function WhatsAppRow({ site, showName }: { site: WhatsAppSiteStatus; showName: boolean }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const [showSetup, setShowSetup] = useState(false);
  const [confirm, setConfirm] = useState<"rotate" | "disconnect" | null>(null);
  const conn = site.connection;
  const own = conn?.mode === "own";
  const state = conn ? conn.status : "none";
  const tone = state === "ok" ? "success" : state === "none" || state === "disabled" ? undefined : "danger";
  const needsReconnect = own && state !== "ok";
  const serverError = conn?.lastError ? (Object.hasOwn(w.serverErrors, conn.lastError) ? w.serverErrors[conn.lastError] : w.genericError) : null;
  const refresh = () => queryClient.invalidateQueries({ queryKey: whatsappStatusQuery.queryKey });
  // los datos del webhook son secretos: solo se piden al abrirlos y no se conservan en la caché
  const setup = useQuery({
    queryKey: ["whatsapp", "setup", site.locationId],
    queryFn: () => api<WhatsAppSetupInfo>(`${BASE}/connection/${site.locationId}/setup`),
    enabled: showSetup && canEdit && own,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const rotate = useMutation({
    mutationFn: () => write("POST", `${BASE}/connection/${site.locationId}/rotate-webhook`, {}),
    onSuccess: async () => {
      toast.success(w.rotated);
      setShowSetup(true);
      await queryClient.invalidateQueries({ queryKey: ["whatsapp", "setup", site.locationId] });
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
  });
  const disconnect = useMutation({
    mutationFn: () => write("DELETE", `${BASE}/connection/${site.locationId}`),
    onSuccess: async () => {
      toast.success(w.disconnected);
      setShowSetup(false);
      queryClient.removeQueries({ queryKey: ["whatsapp", "setup", site.locationId] });
      await refresh();
      void queryClient.invalidateQueries({ queryKey: whatsappRemindersQuery.queryKey });
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      void refresh();
    },
  });

  return (
    <li className="flex flex-col gap-4 px-4 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <MessageSquareText className="h-5 w-5 text-muted" aria-hidden="true" />
        {showName ? <span className="font-semibold">{site.locationName}</span> : null}
        <Badge tone={tone}>{w.status[state]}</Badge>
        {conn?.displayNumber ? <span className="text-sm font-semibold">{w.number(conn.displayNumber)}</span> : null}
        {conn?.verifiedName ? <span className="min-w-0 truncate text-sm text-muted">{w.verifiedName(conn.verifiedName)}</span> : null}
      </div>
      {conn && !own ? <p className="rounded-lg bg-bg px-3 py-2 text-sm text-muted">{w.platformNumber}</p> : null}
      {needsReconnect ? (
        <p role="alert" className="flex items-start gap-2 rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" />
          {state === "expired" ? w.expiredBody : (serverError ?? w.genericError)}
        </p>
      ) : null}

      {canEdit && (!conn || needsReconnect) ? <ConnectForm site={site} reconnect={!!conn} onConnected={() => setShowSetup(true)} /> : null}

      {canEdit && own ? (
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" onClick={() => setShowSetup((v) => !v)} aria-expanded={showSetup}>
            {showSetup ? w.hideSetup : w.viewSetup}
          </Button>
          <Button variant="outline" onClick={() => setConfirm("rotate")} disabled={rotate.isPending}>
            {w.rotate}
          </Button>
          <Button variant="outline" onClick={() => setConfirm("disconnect")} disabled={disconnect.isPending}>
            {w.disconnect}
          </Button>
        </div>
      ) : null}

      {canEdit && own && showSetup ? <SetupPanel query={setup} /> : null}
      {own && state === "ok" ? <Templates site={site} /> : null}

      <ConfirmDialog
        open={confirm === "rotate"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={w.rotateTitle}
        description={w.rotateBody}
        confirmLabel={w.rotate}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          rotate.mutate();
          setConfirm(null);
        }}
      />
      <ConfirmDialog
        open={confirm === "disconnect"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={w.disconnectTitle(conn?.displayNumber ?? site.locationName)}
        description={w.disconnectBody}
        confirmLabel={w.disconnect}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          disconnect.mutate();
          setConfirm(null);
        }}
      />
    </li>
  );
}

// ---------- formulario de conexión ----------

function ConnectForm({ site, reconnect, onConnected }: { site: WhatsAppSiteStatus; reconnect: boolean; onConnected: () => void }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const queryClient = useQueryClient();
  const [v, setV] = useState({ phoneNumberId: "", wabaId: "", accessToken: "", appSecret: "" });
  const [tried, setTried] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const id = (k: string) => `wa-${site.locationId}-${k}`;
  const problems = {
    phoneNumberId: !ID_RE.test(v.phoneNumberId.trim()) ? w.idInvalid : undefined,
    wabaId: !ID_RE.test(v.wabaId.trim()) ? w.idInvalid : undefined,
    accessToken: !TOKEN_RE.test(v.accessToken.trim()) ? w.tokenInvalid : undefined,
    appSecret: !SECRET_RE.test(v.appSecret.trim()) ? w.secretInvalid : undefined,
  };
  const valid = !Object.values(problems).some(Boolean);
  const connect: UseMutationResult<WhatsAppConnectResult, unknown, void> = useMutation({
    // el token y el App Secret no deben quedarse en la caché de mutaciones (su opción gcTime los retiene unos 5 minutos):
    // se descarta apenas termina y, además, se reinicia en onSettled
    gcTime: 0,
    mutationFn: () => write<WhatsAppConnectResult>("PUT", `${BASE}/connection/${site.locationId}`, { phoneNumberId: v.phoneNumberId.trim(), wabaId: v.wabaId.trim(), accessToken: v.accessToken.trim(), appSecret: v.appSecret.trim() }),
    onSuccess: async () => {
      setV({ phoneNumberId: "", wabaId: "", accessToken: "", appSecret: "" }); // los secretos no se quedan en la pantalla
      setTried(false);
      setServerError(null);
      toast.success(w.connectedToast);
      await queryClient.invalidateQueries({ queryKey: whatsappStatusQuery.queryKey });
      onConnected();
    },
    onError: (err) => setServerError(errorText(err, t.cfg.errors, t.common.genericError)),
    onSettled: () => connect.reset(),
  });
  const field = (k: keyof typeof v, label: string, hint: string, secret = false) => (
    <Field id={id(k)} label={label} hint={hint} error={tried ? problems[k] : undefined}>
      <Input
        id={id(k)}
        value={v[k]}
        type={secret ? "password" : "text"}
        inputMode={secret ? undefined : "numeric"}
        // Chrome ignora "off" en una contraseña y rellena el correo y la clave guardados en estos campos
        autoComplete={secret ? "new-password" : "off"}
        spellCheck={false}
        aria-invalid={tried && !!problems[k]}
        aria-describedby={tried && problems[k] ? `${id(k)}-error` : `${id(k)}-hint`}
        onChange={(e) => setV({ ...v, [k]: e.target.value })}
      />
    </Field>
  );
  return (
    <form
      className="flex flex-col gap-4 rounded-lg bg-bg px-4 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        setServerError(null);
        if (valid) connect.mutate();
      }}
      noValidate
    >
      <p className="font-semibold">{w.formTitle}</p>
      {!reconnect ? (
        <div className="flex flex-col gap-1 text-sm">
          <p className="font-semibold">{w.stepsTitle}</p>
          <ol className="list-decimal pl-5 text-muted">
            {w.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      ) : null}
      {field("phoneNumberId", w.phoneNumberId, w.phoneNumberIdHint)}
      {field("wabaId", w.wabaId, w.wabaIdHint)}
      {field("accessToken", w.accessToken, w.accessTokenHint, true)}
      {field("appSecret", w.appSecret, w.appSecretHint, true)}
      {serverError ? (
        <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
          {serverError}
        </p>
      ) : null}
      <div>
        <Button type="submit" disabled={connect.isPending}>
          {connect.isPending ? w.connecting : reconnect ? w.reconnect : w.connect}
        </Button>
      </div>
    </form>
  );
}

// ---------- datos del webhook ----------

function CopyRow({ label, value }: { label: string; value: string }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(w.copied);
    } catch {
      toast.error(w.copyFailed);
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <span className="text-sm font-semibold">{label}</span>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-line bg-raised px-3 py-2 text-sm whitespace-nowrap" aria-label={label}>
          {value}
        </code>
        <Button variant="outline" onClick={copy} aria-label={`${w.copy}: ${label}`}>
          <Copy className="h-4 w-4" aria-hidden="true" />
          {w.copy}
        </Button>
      </div>
    </div>
  );
}

function SetupPanel({ query }: { query: ReturnType<typeof useQuery<WhatsAppSetupInfo>> }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  return (
    <section className="flex flex-col gap-3 rounded-lg bg-bg px-4 py-4" aria-label={w.setupTitle}>
      <p className="font-semibold">{w.setupTitle}</p>
      {query.isPending ? <p className="text-sm text-muted">{w.setupLoading}</p> : null}
      {query.isError ? (
        <p role="alert" className="text-sm text-danger">
          {errorText(query.error, t.cfg.errors, t.common.genericError)}
        </p>
      ) : null}
      {query.data ? (
        <>
          <CopyRow label={w.callbackUrl} value={query.data.webhookUrl} />
          <CopyRow label={w.verifyToken} value={query.data.verifyToken} />
          <ol className="list-decimal pl-5 text-sm text-muted">
            {w.setupSteps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="text-sm text-muted">{w.setupTunnel}</p>
        </>
      ) : null}
    </section>
  );
}

// ---------- plantillas y recordatorios ----------

function Templates({ site }: { site: WhatsAppSiteStatus }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const check = useMutation({
    mutationFn: () => write<WhatsAppTemplateSetting[]>("POST", `${BASE}/templates/${site.locationId}/check`, {}),
    onSuccess: async () => {
      toast.success(w.checked);
      await queryClient.invalidateQueries({ queryKey: whatsappStatusQuery.queryKey });
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
  });
  return (
    <section className="flex flex-col gap-4 border-t border-line pt-4" aria-label={`${w.templatesTitle}${site.locationName ? ` · ${site.locationName}` : ""}`}>
      <div className="flex flex-col gap-1">
        <h3 className="font-semibold">{w.templatesTitle}</h3>
        <p className="text-sm text-muted">{w.templatesHint}</p>
      </div>
      <ul className="flex flex-col gap-4">
        {EVENTS.map((event) => {
          const setting = site.templates.find((x) => x.event === event);
          return setting ? <TemplateRow key={`${event}|${setting.templateName}|${setting.language}|${setting.enabled}|${setting.hoursBefore}`} site={site} setting={setting} /> : null;
        })}
      </ul>
      {canEdit ? (
        <div>
          <Button variant="outline" onClick={() => check.mutate()} disabled={check.isPending}>
            {check.isPending ? w.checking : w.check}
          </Button>
        </div>
      ) : null}
      <div className="flex flex-col gap-1 rounded-lg bg-bg px-4 py-3 text-sm">
        <p className="font-semibold">{w.notesTitle}</p>
        <ul className="list-disc pl-5 text-muted">
          {w.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function TemplateRow({ site, setting }: { site: WhatsAppSiteStatus; setting: WhatsAppTemplateSetting }) {
  const { t } = useI18n();
  const w = t.integrations.wa;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const event = setting.event;
  const [enabled, setEnabled] = useState(setting.enabled);
  const [name, setName] = useState(setting.templateName);
  const [language, setLanguage] = useState(setting.language || "es");
  const [hours, setHours] = useState(String(setting.hoursBefore));
  const [tried, setTried] = useState(false);
  const id = (k: string) => `wa-${site.locationId}-${event}-${k}`;
  const hoursNum = Number(hours);
  const nameProblem = !NAME_RE.test(name.trim()) && (enabled || name.trim() !== "") ? w.templateNameInvalid : undefined;
  const enabledNeedsName = enabled && name.trim() === "";
  const hoursProblem = event === "booking_reminder" && !(Number.isInteger(hoursNum) && hoursNum >= 1 && hoursNum <= 168) ? w.hoursInvalid : undefined;
  const save = useMutation({
    mutationFn: () =>
      write<WhatsAppTemplateSetting[]>("PUT", `${BASE}/templates/${site.locationId}`, {
        event,
        templateName: name.trim() || undefined,
        language,
        enabled,
        ...(event === "booking_reminder" ? { hoursBefore: hoursNum } : {}),
      }),
    onSuccess: async () => {
      toast.success(w.saved);
      await queryClient.invalidateQueries({ queryKey: whatsappStatusQuery.queryKey });
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
  });
  const languages = LANGUAGES.includes(language) ? LANGUAGES : [...LANGUAGES, language];
  const suggested = w.suggested[event];
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(suggested);
      toast.success(w.copied);
    } catch {
      toast.error(w.copyFailed);
    }
  };
  return (
    <li className="flex flex-col gap-3 rounded-lg border border-line px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-semibold">{w.events[event]}</span>
        <Badge tone={TEMPLATE_TONE[setting.status]}>{w.templateStatus[setting.status] ?? w.templateStatus.error}</Badge>
      </div>
      <form
        className="grid gap-3 sm:grid-cols-2"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (!nameProblem && !hoursProblem && !enabledNeedsName) save.mutate();
        }}
      >
        <SwitchField id={id("enabled")} label={w.enabled} checked={enabled} onCheckedChange={setEnabled} disabled={!canEdit} />
        <Field id={id("name")} label={w.templateName} hint={w.templateNameHint} error={tried ? (nameProblem ?? (enabledNeedsName ? w.templateNameInvalid : undefined)) : undefined}>
          <Input id={id("name")} value={name} disabled={!canEdit} autoComplete="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field id={id("lang")} label={w.language}>
          <Select id={id("lang")} value={language} disabled={!canEdit} onChange={(e) => setLanguage(e.target.value)}>
            {languages.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        {event === "booking_reminder" ? (
          <Field id={id("hours")} label={w.hoursBefore} error={tried ? hoursProblem : undefined}>
            <Input id={id("hours")} value={hours} inputMode="numeric" disabled={!canEdit} onChange={(e) => setHours(e.target.value)} />
          </Field>
        ) : null}
        {canEdit ? (
          <div className="sm:col-span-2">
            <Button type="submit" disabled={save.isPending}>
              {w.save}
            </Button>
          </div>
        ) : null}
      </form>
      <div className="flex flex-col gap-1 text-sm">
        <p className="font-semibold">{w.suggestedTitle}</p>
        <p className="rounded-lg bg-bg px-3 py-2 text-muted">{suggested}</p>
        <p className="text-muted">{w.suggestedParams}</p>
        <div>
          <Button variant="outline" onClick={copy} aria-label={`${w.copy}: ${w.events[event]}`}>
            <Copy className="h-4 w-4" aria-hidden="true" />
            {w.copy}
          </Button>
        </div>
      </div>
    </li>
  );
}

// ---------- avisos recientes ----------

function RecentList({ sites }: { sites: WhatsAppSiteStatus[] }) {
  const { t, locale } = useI18n();
  const w = t.integrations.wa;
  const recent = useQuery(whatsappRemindersQuery);
  const names = new Map(sites.map((s) => [s.locationId, s.locationName]));
  const items: WhatsAppReminderItem[] = recent.data ?? [];
  return (
    <section className="flex flex-col gap-2" aria-label={w.recentTitle}>
      <h3 className="font-semibold">{w.recentTitle}</h3>
      {recent.isPending ? <p className="text-sm text-muted">{t.common.loading}</p> : null}
      {recent.data && items.length === 0 ? <p className="text-sm text-muted">{w.recentEmpty}</p> : null}
      {items.length ? (
        <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
          {items.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
              <span className="font-semibold">{w.events_short[r.event]}</span>
              {sites.length > 1 ? <span className="text-muted">{names.get(r.locationId)}</span> : null}
              <Badge tone={STATE_TONE[r.state]}>{w.states[r.state]}</Badge>
              {r.bookingStart ? <span className="text-muted">{w.recentFor(localWhen(r.bookingStart, locale))}</span> : null}
              <span className="text-muted">{createdOn(r.createdAt, locale)}</span>
              {r.reason && (r.state === "failed" || r.state === "skipped" || r.state === "pending" || r.state === "unconfirmed") ? (
                <span className="text-muted">{Object.hasOwn(w.reasons, r.reason) ? w.reasons[r.reason] : w.genericReason}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
