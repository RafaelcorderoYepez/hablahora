import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type {
  GoogleCalendarItem,
  GoogleCalendars,
  GoogleConnectResult,
  GoogleLinkInfo,
  GoogleStatus,
  GoogleSyncResult,
  BookingModel,
  InstagramConnectResult,
  InstagramSelection,
  InstagramSiteStatus,
  MessengerConnectResult,
  MessengerSelection,
  MessengerSiteStatus,
} from "@hablahora/contracts";
import { Badge, Button, ConfirmDialog } from "@hablahora/ui";
import { AlertTriangle, CalendarSync, MessageCircle, MessagesSquare, X } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { api, ApiError, errorText } from "../api.js";
import { PageHeader } from "../components/AppShell.js";
import { Disclosure, siteCounts } from "../components/Disclosure.js";
import { Card, Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useBookingModel, useResources, type Resource } from "../booking-model.js";
import { useI18n, type Locale } from "../i18n.js";
import { googleCalendarsQuery, googleStatusQuery, instagramStatusQuery, messengerStatusQuery, whatsappStatusQuery, write } from "../queries.js";
import { WhatsAppSection } from "./WhatsAppCard.js";

const BASE = "/api/merchant/integrations/google";
const IG_BASE = "/api/merchant/integrations/instagram";
const MSGR_BASE = "/api/merchant/integrations/messenger";
/** La forma del id de una selección (la misma que valida la API). El router deja pasar los parámetros que no valida: se comprueba aquí. */
const SELECTION_ID = /^[A-Za-z0-9_-]{16,64}$/;

const dateTime = (iso: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/** Google no deja crear eventos en estos calendarios (solo leer la ocupación). */
const isReadOnly = (c: GoogleCalendarItem | undefined) => c !== undefined && c.accessRole !== "owner" && c.accessRole !== "writer";

type Status = Extract<GoogleStatus, { configured: true }>;

export function IntegrationsPage({
  returned,
  instagramReturned,
  messengerReturned,
  selection,
  reason,
}: {
  returned?: "ok" | "error";
  instagramReturned?: "ok" | "error" | "select";
  messengerReturned?: "ok" | "error" | "select";
  selection?: string;
  reason?: string;
}) {
  const { t } = useI18n();
  const canEdit = useCanEdit();
  const status = useQuery(googleStatusQuery);
  // Instagram y Messenger son opcionales: sin la función en el servidor (o si la consulta falla) simplemente no hay tarjeta
  const instagram = useQuery(instagramStatusQuery);
  const igStatus = instagram.data?.configured ? instagram.data : null;
  const messenger = useQuery(messengerStatusQuery);
  const msgrStatus = messenger.data?.configured ? messenger.data : null;
  const whatsapp = useQuery(whatsappStatusQuery);
  const waStatus = whatsapp.data?.configured ? whatsapp.data : null;
  // el regreso de un proveedor limpia la dirección apenas llega, antes de que carguen las secciones: se recuerda aquí
  const googleBack = useLatch(!!returned);
  const igBack = useLatch(!!instagramReturned);
  const msgrBack = useLatch(!!messengerReturned);
  return (
    <>
      <PageHeader title={t.integrations.title} subtitle={t.integrations.subtitle} />
      <ReturnBanner provider="google" returned={returned} reason={reason} />
      <ReturnBanner provider="instagram" returned={instagramReturned === "select" ? undefined : instagramReturned} reason={reason} />
      <ReturnBanner provider="messenger" returned={messengerReturned === "select" ? undefined : messengerReturned} reason={reason} />
      {instagramReturned === "select" && selection && SELECTION_ID.test(selection) && canEdit ? <InstagramSelectionPanel id={selection} /> : null}
      {messengerReturned === "select" && selection && SELECTION_ID.test(selection) && canEdit ? <MessengerSelectionPanel id={selection} /> : null}
      <ReadOnlyNote />
      <Loaded query={status}>
        {(s) => (
          <div className="flex flex-col gap-6">
            {s.configured ? <GoogleSection status={s} forceOpen={googleBack} /> : null}
            {igStatus ? <InstagramSection sites={igStatus.sites} forceOpen={igBack} /> : null}
            {msgrStatus ? <MessengerSection sites={msgrStatus.sites} forceOpen={msgrBack} /> : null}
            {waStatus ? <WhatsAppSection sites={waStatus.sites} /> : null}
            {!s.configured && !igStatus && !msgrStatus && !waStatus && !instagram.isPending && !messenger.isPending && !whatsapp.isPending ? (
              <p role="status" className="rounded-lg bg-info-bg px-4 py-3 text-sm text-info">
                {t.integrations.notConfigured}
              </p>
            ) : null}
          </div>
        )}
      </Loaded>
    </>
  );
}

/** Se vuelve verdadero cuando `value` lo es alguna vez y ahí se queda (el parámetro de regreso desaparece de la dirección). */
function useLatch(value: boolean) {
  const [latched, setLatched] = useState(value);
  useEffect(() => {
    if (value) setLatched(true);
  }, [value]);
  return latched;
}

// ---------- el regreso desde la pantalla de Google ----------

/** Muestra el resultado de `?google=ok|error&reason=` (o `?instagram=...`, `?messenger=...`), limpia la dirección y vuelve a pedir el estado. */
function ReturnBanner({ provider, returned, reason }: { provider: "google" | "instagram" | "messenger"; returned?: "ok" | "error"; reason?: string }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [banner, setBanner] = useState<{ ok: boolean; reason: string } | null>(null);
  const texts = provider === "google" ? t.integrations.returned : provider === "instagram" ? t.integrations.ig.returned : t.integrations.msgr.returned;

  useEffect(() => {
    if (!returned) return;
    setBanner(returned === "ok" ? { ok: true, reason: "ok" } : { ok: false, reason: reason ?? "generic" });
    void queryClient.invalidateQueries({ queryKey: [provider] });
    void navigate({ to: "/integraciones", search: {}, replace: true });
    // solo cuando llega el parámetro; el texto se fija en ese momento
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned, reason]);

  if (!banner) return null;
  return (
    <div
      role={banner.ok ? "status" : "alert"}
      className={`mb-6 flex items-start gap-3 rounded-lg px-4 py-3 text-sm ${banner.ok ? "bg-success-bg text-success" : "bg-danger-bg text-danger"}`}
    >
      <p className="flex-1 font-semibold">{Object.hasOwn(texts, banner.reason) ? texts[banner.reason] : texts.generic}</p>
      <button type="button" aria-label={t.integrations.dismiss} onClick={() => setBanner(null)} className="rounded p-0.5 focus-visible:outline-2 focus-visible:outline-accent">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

// ---------- tarjeta de Google Calendar ----------

function GoogleSection({ status, forceOpen }: { status: Status; forceOpen: boolean }) {
  const { t } = useI18n();
  const a = t.integrations.acc;
  const [wantCalendars, setWantCalendars] = useState(false);
  const usable = status.connected && status.status === "ok";
  const canEdit = useCanEdit();
  const calendars = useQuery({ ...googleCalendarsQuery, enabled: wantCalendars && usable && canEdit });
  const state = status.connected ? (status.status ?? "ok") : null;
  const linkErrors = status.links.filter((l) => l.status !== "ok").length;
  const attention = state !== null && (state !== "ok" || linkErrors > 0);
  const summary =
    state === null
      ? a.notConnected
      : state === "ok"
        ? a.googleConnected(status.accountEmail) + (linkErrors > 0 ? ` · ${linkErrors} ${a.googleLinkErrors}` : "")
        : `${t.integrations.status[state]} · ${a.needsReconnect.toLowerCase()}`;
  return (
    <Disclosure name={t.integrations.google} summary={summary} mark={attention ? "attention" : state ? "ok" : "none"} forceOpen={forceOpen || attention}>
      <GoogleCard status={status} onDisconnected={() => setWantCalendars(false)} />
      {status.connected ? <Links status={status} usable={usable} calendars={calendars} onLoadCalendars={() => setWantCalendars(true)} /> : null}
      <HowItWorks />
    </Disclosure>
  );
}

/**
 * La dirección a la que se navega viene de la API: solo se acepta http(s) (nunca `javascript:` ni `data:`). No se
 * exige el host de Google porque, fuera de un entorno desplegado, la API puede apuntar a un Google falso.
 */
export function isSafeAuthUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Messenger: la dirección debe ser el diálogo de Facebook (https y facebook.com o www.facebook.com). Solo para desarrollo y
 * pruebas se acepta además un servidor local (http://localhost, 127.0.0.1 o *.localhost: el Facebook falso del e2e).
 */
export function isFacebookAuthUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return u.hostname === "www.facebook.com" || u.hostname === "facebook.com";
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname.endsWith(".localhost"));
  } catch {
    return false;
  }
}

/** Pide a la API la dirección de Google y va hacia allá. */
function useConnect() {
  const { t } = useI18n();
  return useMutation({
    mutationFn: () => write<GoogleConnectResult>("POST", `${BASE}/connect`),
    onSuccess: ({ url }) => {
      if (!isSafeAuthUrl(url)) return void toast.error(t.common.genericError);
      window.location.assign(url);
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
  });
}

function GoogleCard({ status, onDisconnected }: { status: Status; onDisconnected: () => void }) {
  const { t, locale } = useI18n();
  const i = t.integrations;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const connect = useConnect();
  const [confirming, setConfirming] = useState(false);

  const sync = useMutation({
    mutationFn: () => write<GoogleSyncResult>("POST", `${BASE}/sync`),
    onSuccess: async (r) => {
      toast.success(i.synced(r.synced, r.links, r.failed));
      await queryClient.invalidateQueries({ queryKey: googleStatusQuery.queryKey });
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      void queryClient.invalidateQueries({ queryKey: googleStatusQuery.queryKey });
    },
  });
  const disconnect = useMutation({
    mutationFn: () => write("POST", `${BASE}/disconnect`),
    onSuccess: async () => {
      onDisconnected();
      queryClient.removeQueries({ queryKey: googleCalendarsQuery.queryKey });
      await queryClient.invalidateQueries({ queryKey: ["google"] });
      toast.success(i.disconnected);
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      void queryClient.invalidateQueries({ queryKey: ["google"] });
    },
  });

  const state = status.connected ? (status.status ?? "ok") : null;
  const tone = state === "ok" ? "success" : state === "revoked" ? "warning" : "danger";
  // el servidor guarda el texto en español: se traduce el que conocemos
  const serverError = status.lastError ? (locale === "en" ? (Object.hasOwn(i.serverErrors, status.lastError) ? i.serverErrors[status.lastError] : status.lastError) : status.lastError) : null;

  return (
    <Card hint={i.googleHint} className="border-0 bg-transparent p-0 sm:p-0">
      <div className="flex flex-wrap items-center gap-3">
        <CalendarSync className="h-5 w-5 text-muted" aria-hidden="true" />
        <span className="text-sm font-semibold">{i.statusLabel}:</span>
        {state ? <Badge tone={tone}>{i.status[state]}</Badge> : <Badge>{i.notConnected}</Badge>}
        {status.connected && status.accountEmail ? (
          <span className="min-w-0 truncate text-sm text-muted">
            {i.account}: <span className="font-semibold text-ink">{status.accountEmail}</span>
          </span>
        ) : null}
      </div>

      {state === "revoked" ? (
        <p role="alert" className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">
          {i.revokedBody}
        </p>
      ) : state === "error" && serverError ? (
        <p role="alert" className="rounded-lg bg-danger-bg px-4 py-3 text-sm text-danger">
          {serverError}
        </p>
      ) : null}

      {!status.connected ? (
        <div className="flex flex-col gap-1 rounded-lg bg-bg px-4 py-3 text-sm">
          <p className="font-semibold">{i.permissionsTitle}</p>
          <p className="text-muted">{i.permissionsBody}</p>
        </div>
      ) : null}

      {canEdit ? (
        <div className="flex flex-wrap gap-3">
          {!status.connected || state === "revoked" ? (
            <Button onClick={() => connect.mutate()} disabled={connect.isPending}>
              {connect.isPending ? i.connecting : state === "revoked" ? i.reconnect : i.connect}
            </Button>
          ) : null}
          {status.connected && state !== "revoked" ? (
            <Button variant="outline" onClick={() => sync.mutate()} disabled={sync.isPending || state !== "ok"}>
              {sync.isPending ? i.syncing : i.syncNow}
            </Button>
          ) : null}
          {status.connected && state !== "ok" && state !== "revoked" ? (
            <Button variant="outline" onClick={() => connect.mutate()} disabled={connect.isPending}>
              {i.reconnect}
            </Button>
          ) : null}
          {status.connected ? (
            <Button variant="outline" onClick={() => setConfirming(true)} disabled={disconnect.isPending}>
              {i.disconnect}
            </Button>
          ) : null}
        </div>
      ) : null}

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={i.disconnectTitle}
        description={i.disconnectBody}
        confirmLabel={i.disconnect}
        cancelLabel={t.common.cancel}
        onConfirm={() => disconnect.mutate()}
      />
    </Card>
  );
}

function HowItWorks() {
  const { t } = useI18n();
  const i = t.integrations;
  return (
    <Card title={i.howTitle}>
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-muted">
        <li>{i.howOneWay}</li>
        <li>{i.howPrivacy}</li>
        <li>{i.howBusy}</li>
      </ul>
    </Card>
  );
}

// ---------- vínculos por recurso ----------

function Links({
  status,
  usable,
  calendars,
  onLoadCalendars,
}: {
  status: Status;
  usable: boolean;
  calendars: ReturnType<typeof useQuery<GoogleCalendars>>;
  onLoadCalendars: () => void;
}) {
  const { t } = useI18n();
  const i = t.integrations;
  const canEdit = useCanEdit();
  const model: BookingModel = useBookingModel();
  const resources = useResources();
  const byResource = new Map(status.links.map((l) => [l.resourceId, l]));
  // vínculos de recursos que la lista no trae (otro sitio, por ejemplo): se muestran igual
  const known = new Set(resources.map((r) => r.id));
  const rows: Resource[] = [
    ...resources,
    ...status.links.filter((l) => !known.has(l.resourceId)).map((l) => ({ id: l.resourceId, name: l.resourceName, active: true, locationIds: [] })),
  ];
  const perCalendar = new Map<string, number>();
  for (const l of status.links) perCalendar.set(l.calendarId, (perCalendar.get(l.calendarId) ?? 0) + 1);
  const list = calendars.data?.calendars;

  return (
    <Card title={i.resourcesTitle[model]} hint={i.resourcesHint}>
      {canEdit && usable ? (
        list ? null : calendars.isFetching ? (
          <p className="text-sm text-muted">{i.loadingCalendars}</p>
        ) : (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-muted">{i.calendarsHint}</p>
            {calendars.isError ? (
              <p role="alert" className="text-sm text-danger">
                {errorText(calendars.error, t.cfg.errors, i.calendarsError)}
              </p>
            ) : null}
            <Button variant="outline" onClick={() => (calendars.isError ? void calendars.refetch() : onLoadCalendars())}>
              {i.loadCalendars}
            </Button>
          </div>
        )
      ) : null}
      {rows.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-center text-muted">{i.noResources}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line">
          {rows.map((r) => {
            const link = byResource.get(r.id);
            return (
              <ResourceRow
                key={r.id}
                resource={r}
                link={link}
                calendars={list}
                shared={link ? (perCalendar.get(link.calendarId) ?? 1) : 1}
                canEdit={canEdit && usable}
              />
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function ResourceRow({
  resource,
  link,
  calendars,
  shared,
  canEdit,
}: {
  resource: Resource;
  link: GoogleLinkInfo | undefined;
  calendars: GoogleCalendarItem[] | undefined;
  shared: number;
  canEdit: boolean;
}) {
  const { t, locale } = useI18n();
  const i = t.integrations;
  const uid = useId();
  const queryClient = useQueryClient();
  const [unlinking, setUnlinking] = useState(false);

  const done = (text: string) => async () => {
    await queryClient.invalidateQueries({ queryKey: googleStatusQuery.queryKey });
    toast.success(text);
  };
  const failed = (err: unknown) => {
    toast.error(errorText(err, t.cfg.errors, t.common.genericError));
    void queryClient.invalidateQueries({ queryKey: googleStatusQuery.queryKey });
  };
  const url = `${BASE}/links/${encodeURIComponent(resource.id)}`;
  const put = useMutation({ mutationFn: (b: { calendarId: string; mirror: boolean; import: boolean }) => write("PUT", url, b), onSuccess: done(i.linked), onError: failed });
  const patch = useMutation({ mutationFn: (b: { mirror?: boolean; import?: boolean }) => write("PATCH", url, b), onSuccess: done(i.updated), onError: failed });
  const unlink = useMutation({ mutationFn: () => write("DELETE", url), onSuccess: done(i.unlinked), onError: failed });
  const busy = put.isPending || patch.isPending || unlink.isPending;

  const current = calendars?.find((c) => c.id === link?.calendarId);
  const readOnly = isReadOnly(current);
  const choose = (calendarId: string) => {
    if (!calendarId || calendarId === link?.calendarId) return;
    const target = calendars?.find((c) => c.id === calendarId);
    put.mutate({ calendarId, mirror: isReadOnly(target) ? false : (link?.mirror ?? true), import: link?.import ?? true });
  };
  const calendarLabel = (c: GoogleCalendarItem) =>
    `${c.name}${c.primary ? ` (${i.calendarPrimary})` : ""}${isReadOnly(c) ? ` (${i.calendarReadOnly})` : ""}`;
  const serverError = link?.lastError ? (locale === "en" ? (Object.hasOwn(i.serverErrors, link.lastError) ? i.serverErrors[link.lastError] : link.lastError) : link.lastError) : null;
  const selectId = `${uid}-cal`;

  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="min-w-0 flex-1 truncate font-semibold">{resource.name}</p>
        {link ? <Badge tone={link.status === "ok" ? "success" : "danger"}>{i.linkStatus[link.status]}</Badge> : null}
      </div>

      {canEdit && calendars ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={selectId} className="sr-only">
            {i.calendarLabel(resource.name)}
          </label>
          <select
            id={selectId}
            className="h-10 w-full max-w-md rounded-lg border border-line bg-surface px-3 text-sm focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
            value={link?.calendarId ?? ""}
            disabled={busy}
            onChange={(e) => choose(e.target.value)}
          >
            {link ? null : <option value="">{i.calendarPick}</option>}
            {link && !current ? <option value={link.calendarId}>{link.calendarName ?? i.calendarMissing}</option> : null}
            {calendars.map((c) => (
              <option key={c.id} value={c.id}>
                {calendarLabel(c)}
              </option>
            ))}
          </select>
        </div>
      ) : link ? (
        <p className="text-sm">{link.calendarName ?? i.calendarMissing}</p>
      ) : (
        <p className="text-sm text-muted">{i.calendarNone}</p>
      )}

      {link ? (
        <>
          <div className="flex flex-col gap-2">
            <CheckField
              id={`${uid}-mirror`}
              label={i.mirror}
              checked={link.mirror && !readOnly}
              disabled={!canEdit || busy || readOnly}
              onChange={(v) => patch.mutate({ mirror: v })}
            />
            {readOnly ? <p className="pl-7 text-xs text-muted">{i.readOnlyCalendar}</p> : null}
            <CheckField id={`${uid}-import`} label={i.import} checked={link.import} disabled={!canEdit || busy} onChange={(v) => patch.mutate({ import: v })} />
          </div>
          {shared > 1 && link.import ? (
            <p role="note" className="flex items-start gap-2 rounded-lg bg-warning-bg px-3 py-2 text-sm text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" />
              {i.sharedWarning(shared)}
            </p>
          ) : null}
          <p className="text-xs text-muted">{link.lastSyncedAt ? i.lastSync(dateTime(link.lastSyncedAt, locale)) : i.neverSynced}</p>
          {link.status === "error" && serverError ? <p className="text-sm text-danger">{serverError}</p> : null}
          {canEdit ? (
            <div>
              <Button variant="outline" size="sm" onClick={() => setUnlinking(true)} disabled={busy}>
                {i.unlink}
              </Button>
            </div>
          ) : null}
          <ConfirmDialog
            open={unlinking}
            onOpenChange={setUnlinking}
            title={i.unlinkTitle(resource.name)}
            description={i.unlinkBody}
            confirmLabel={i.unlink}
            cancelLabel={t.common.cancel}
            onConfirm={() => unlink.mutate()}
          />
        </>
      ) : null}
    </li>
  );
}

// ---------- tarjeta de Instagram (una conexión por sitio) ----------

function InstagramSection({ sites, forceOpen }: { sites: InstagramSiteStatus[]; forceOpen: boolean }) {
  const { t } = useI18n();
  const i = t.integrations.ig;
  const queryClient = useQueryClient();
  const canEdit = useCanEdit();
  const c = siteCounts(sites.map((x) => (!x.connected ? "none" : (x.status ?? "error"))));
  const summary = t.integrations.acc.sites(c.ok, c.n, c.attention);
  const [confirming, setConfirming] = useState<InstagramSiteStatus | null>(null);
  // el sitio con una acción en curso (para deshabilitar solo sus botones)
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: instagramStatusQuery.queryKey });
  const connect = useMutation({
    mutationFn: (locationId: string) => write<InstagramConnectResult>("POST", `${IG_BASE}/connect`, { locationId }),
    onMutate: (locationId) => setBusy(locationId),
    onSuccess: ({ url }) => {
      if (!isSafeAuthUrl(url)) return void toast.error(t.common.genericError);
      window.location.assign(url);
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
    onSettled: () => setBusy(null),
  });
  const disconnect = useMutation({
    mutationFn: (locationId: string) => write("POST", `${IG_BASE}/disconnect`, { locationId }),
    onMutate: (locationId) => setBusy(locationId),
    onSuccess: async () => {
      toast.success(i.disconnected);
      await refresh();
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      void refresh();
    },
    onSettled: () => setBusy(null),
  });

  return (
    <Disclosure name={i.title} summary={summary} mark={c.attention > 0 ? "attention" : c.ok > 0 ? "ok" : "none"} forceOpen={forceOpen || c.attention > 0}>
    <Card hint={i.hint} className="border-0 bg-transparent p-0 sm:p-0">
      {canEdit ? <p className="text-sm text-muted">{i.requirements}</p> : null}
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {sites.map((site) => (
          <InstagramRow
            key={site.locationId}
            site={site}
            showName={sites.length > 1}
            canEdit={canEdit}
            busy={busy === site.locationId}
            onConnect={() => connect.mutate(site.locationId)}
            onDisconnect={() => setConfirming(site)}
          />
        ))}
      </ul>
      <div className="flex flex-col gap-1 rounded-lg bg-bg px-4 py-3 text-sm">
        <p className="font-semibold">{i.notesTitle}</p>
        <ul className="list-disc pl-5 text-muted">
          {i.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(o) => !o && setConfirming(null)}
        title={i.disconnectTitle(confirming?.username ?? confirming?.locationName ?? "")}
        description={i.disconnectBody}
        confirmLabel={i.disconnect}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          if (confirming) disconnect.mutate(confirming.locationId);
          setConfirming(null);
        }}
      />
    </Card>
    </Disclosure>
  );
}

function InstagramRow(props: {
  site: InstagramSiteStatus;
  showName: boolean;
  canEdit: boolean;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const { t } = useI18n();
  const i = t.integrations.ig;
  const { site, canEdit, busy } = props;
  const state: "none" | "ok" | "expired" | "error" | "disabled" = !site.connected ? "none" : (site.status ?? "error");
  const tone = state === "ok" ? "success" : state === "none" || state === "disabled" ? undefined : "danger";
  // el servidor guarda el texto en español: se traduce el que conocemos y, si no, uno genérico (nunca texto crudo de Meta)
  const serverError = site.lastError ? (Object.hasOwn(i.serverErrors, site.lastError) ? i.serverErrors[site.lastError] : i.genericError) : null;
  const needsReconnect = state === "expired" || state === "error" || state === "disabled";

  return (
    <li className="flex flex-col gap-3 px-4 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <MessageCircle className="h-5 w-5 text-muted" aria-hidden="true" />
        {props.showName ? <span className="font-semibold">{site.locationName}</span> : null}
        <Badge tone={tone}>{i.status[state]}</Badge>
        {site.connected && site.username ? <span className="min-w-0 truncate text-sm font-semibold">@{site.username}</span> : null}
      </div>
      {needsReconnect ? (
        <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
          {state === "expired" ? i.expiredBody : (serverError ?? i.genericError)}
        </p>
      ) : null}
      {site.connected && (state === "ok" || state === "error") ? (
        <p role="note" className="rounded-lg bg-info-bg px-3 py-2 text-sm text-info">
          {i.permissionHint}
        </p>
      ) : null}
      {canEdit ? (
        <div className="flex flex-wrap gap-3">
          {state === "none" || needsReconnect ? (
            <Button onClick={props.onConnect} disabled={busy}>
              {busy ? i.connecting : state === "none" ? i.connect : i.reconnect}
            </Button>
          ) : null}
          {site.connected ? (
            <Button variant="outline" onClick={props.onDisconnect} disabled={busy}>
              {i.disconnect}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

// ---------- tarjeta de Messenger (una página de Facebook por sitio) ----------

function MessengerSection({ sites, forceOpen }: { sites: MessengerSiteStatus[]; forceOpen: boolean }) {
  const { t } = useI18n();
  const i = t.integrations.msgr;
  const queryClient = useQueryClient();
  const canEdit = useCanEdit();
  const c = siteCounts(sites.map((x) => (!x.connected ? "none" : (x.status ?? "error"))));
  const summary = t.integrations.acc.sites(c.ok, c.n, c.attention);
  const [confirming, setConfirming] = useState<MessengerSiteStatus | null>(null);
  // el sitio con una acción en curso (para deshabilitar solo sus botones)
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: messengerStatusQuery.queryKey });
  const connect = useMutation({
    mutationFn: (locationId: string) => write<MessengerConnectResult>("POST", `${MSGR_BASE}/connect`, { locationId }),
    onMutate: (locationId) => setBusy(locationId),
    onSuccess: ({ url }) => {
      if (!isFacebookAuthUrl(url)) return void toast.error(t.common.genericError);
      window.location.assign(url);
    },
    onError: (err) => toast.error(errorText(err, t.cfg.errors, t.common.genericError)),
    onSettled: () => setBusy(null),
  });
  const disconnect = useMutation({
    mutationFn: (locationId: string) => write("POST", `${MSGR_BASE}/disconnect`, { locationId }),
    onMutate: (locationId) => setBusy(locationId),
    onSuccess: async () => {
      toast.success(i.disconnected);
      await refresh();
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      void refresh();
    },
    onSettled: () => setBusy(null),
  });

  return (
    <Disclosure name={i.title} summary={summary} mark={c.attention > 0 ? "attention" : c.ok > 0 ? "ok" : "none"} forceOpen={forceOpen || c.attention > 0}>
    <Card hint={i.hint} className="border-0 bg-transparent p-0 sm:p-0">
      <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {sites.map((site) => (
          <MessengerRow
            key={site.locationId}
            site={site}
            showName={sites.length > 1}
            canEdit={canEdit}
            busy={busy === site.locationId}
            onConnect={() => connect.mutate(site.locationId)}
            onDisconnect={() => setConfirming(site)}
          />
        ))}
      </ul>
      <div className="flex flex-col gap-1 rounded-lg bg-bg px-4 py-3 text-sm">
        <p className="font-semibold">{i.notesTitle}</p>
        <ul className="list-disc pl-5 text-muted">
          {i.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(o) => !o && setConfirming(null)}
        title={i.disconnectTitle(confirming?.pageName ?? confirming?.locationName ?? "")}
        description={i.disconnectBody}
        confirmLabel={i.disconnect}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          if (confirming) disconnect.mutate(confirming.locationId);
          setConfirming(null);
        }}
      />
    </Card>
    </Disclosure>
  );
}

function MessengerRow(props: { site: MessengerSiteStatus; showName: boolean; canEdit: boolean; busy: boolean; onConnect: () => void; onDisconnect: () => void }) {
  const { t } = useI18n();
  const i = t.integrations.msgr;
  const { site, canEdit, busy } = props;
  const state: "none" | "ok" | "expired" | "error" | "disabled" = !site.connected ? "none" : (site.status ?? "error");
  const tone = state === "ok" ? "success" : state === "none" || state === "disabled" ? undefined : "danger";
  // el servidor guarda el texto en español: se traduce el que conocemos y, si no, uno genérico (nunca texto crudo de Meta)
  const serverError = site.lastError ? (Object.hasOwn(i.serverErrors, site.lastError) ? i.serverErrors[site.lastError] : i.genericError) : null;
  const needsReconnect = state === "expired" || state === "error" || state === "disabled";

  return (
    <li className="flex flex-col gap-3 px-4 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <MessagesSquare className="h-5 w-5 text-muted" aria-hidden="true" />
        {props.showName ? <span className="font-semibold">{site.locationName}</span> : null}
        <Badge tone={tone}>{i.status[state]}</Badge>
        {site.connected && site.pageName ? <span className="min-w-0 truncate text-sm font-semibold">{i.page(site.pageName)}</span> : null}
      </div>
      {needsReconnect ? (
        <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger">
          {state === "expired" ? i.expiredBody : (serverError ?? i.genericError)}
        </p>
      ) : null}
      {canEdit ? (
        <div className="flex flex-wrap gap-3">
          <Button variant={state === "none" || needsReconnect ? undefined : "outline"} onClick={props.onConnect} disabled={busy}>
            {busy ? i.connecting : state === "none" ? i.connect : i.reconnect}
          </Button>
          {site.connected ? (
            <Button variant="outline" onClick={props.onDisconnect} disabled={busy}>
              {i.disconnect}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Lo que cambia entre la selección de Messenger (páginas) y la de Instagram (cuentas). */
interface SelectionKit {
  base: string;
  root: "messenger" | "instagram";
  expiredReasons: string[];
  texts: {
    selectTitle: (site: string) => string;
    selectBody: string;
    selectLabel: string;
    selectConfirm: string;
    selecting: string;
    selectCancel: string;
    selectLoading: string;
    connected: (name: string) => string;
  };
}

/**
 * Elegir la página de Facebook o la cuenta de Instagram cuando la persona autorizó varias (`?messenger=select&selection=<id>`
 * o `?instagram=select&selection=<id>`). La lista viene de la API solo con ids y nombres (los tokens nunca salen del
 * servidor); elegir conecta al sitio y cancelar descarta la selección. Una selección vencida o ajena vuelve a la página con
 * el aviso correspondiente.
 */
function SelectionPanel({ id, kit }: { id: string; kit: SelectionKit }) {
  const { t } = useI18n();
  const i = kit.texts;
  const uid = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [itemId, setItemId] = useState("");
  const selection = useQuery({
    queryKey: [kit.root, "selection", id],
    queryFn: async (): Promise<{ locationName: string; items: { id: string; name: string }[] }> => {
      if (kit.root === "messenger") {
        const r = await api<MessengerSelection>(`${kit.base}/selection/${id}`);
        return { locationName: r.locationName, items: r.pages };
      }
      const r = await api<InstagramSelection>(`${kit.base}/selection/${id}`);
      return { locationName: r.locationName, items: r.accounts };
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const leave = (reason?: string) => navigate({ to: "/integraciones", search: reason ? { [kit.root]: "error", reason } : {}, replace: true });

  // la selección ya no existe (venció, la tomó otro o es de otro usuario)
  useEffect(() => {
    if (selection.error instanceof ApiError && selection.error.status === 404) void leave("selection_expired");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection.error]);

  const choose = useMutation({
    mutationFn: async (): Promise<string> =>
      kit.root === "messenger"
        ? (await write<{ pageName: string }>("POST", `${kit.base}/select`, { selectionId: id, pageId: itemId })).pageName
        : (await write<{ username: string }>("POST", `${kit.base}/select`, { selectionId: id, accountId: itemId })).username,
    onSuccess: async (name) => {
      toast.success(i.connected(name));
      await queryClient.invalidateQueries({ queryKey: [kit.root] });
      void leave();
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      // sin selección o ya tomada: no hay nada que reintentar; en otro caso se puede volver a elegir
      if (err instanceof ApiError && err.reason && kit.expiredReasons.includes(err.reason)) {
        void queryClient.invalidateQueries({ queryKey: [kit.root] });
        void leave();
      }
    },
  });
  const cancel = () => {
    // best-effort: si falla, la selección vence sola a los 10 minutos
    void write("DELETE", `${kit.base}/selection/${id}`).catch(() => undefined);
    void leave();
  };

  const data = selection.data;
  return (
    <section aria-labelledby={`${uid}-title`} className="mb-6 flex flex-col gap-4 rounded-2xl border border-line bg-surface p-5">
      <div className="flex flex-col gap-1">
        <h2 id={`${uid}-title`} className="text-base font-semibold">
          {i.selectTitle(data?.locationName ?? "")}
        </h2>
        <p className="text-sm text-muted">{i.selectBody}</p>
      </div>
      {!data ? (
        <p className="text-sm text-muted" role="status">
          {i.selectLoading}
        </p>
      ) : (
        <fieldset className="flex flex-col gap-2">
          <legend className="sr-only">{i.selectLabel}</legend>
          {data.items.map((p) => (
            <label key={p.id} className="flex cursor-pointer items-center gap-3 rounded-lg border border-line px-4 py-3 text-sm has-[:checked]:border-accent">
              <input
                type="radio"
                name={`${uid}-item`}
                value={p.id}
                checked={itemId === p.id}
                onChange={() => setItemId(p.id)}
                className="h-4 w-4 flex-none accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              />
              <span className="min-w-0 truncate font-semibold">{kit.root === "instagram" ? `@${p.name}` : p.name}</span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="flex flex-wrap gap-3">
        <Button onClick={() => choose.mutate()} disabled={!data || !itemId || choose.isPending}>
          {choose.isPending ? i.selecting : i.selectConfirm}
        </Button>
        <Button variant="outline" onClick={cancel} disabled={choose.isPending}>
          {i.selectCancel}
        </Button>
      </div>
    </section>
  );
}

function MessengerSelectionPanel({ id }: { id: string }) {
  const { t } = useI18n();
  const kit: SelectionKit = {
    base: MSGR_BASE,
    root: "messenger",
    expiredReasons: ["messenger_selection_expired", "messenger_account_in_use", "messenger_subscribe_failed"],
    texts: t.integrations.msgr,
  };
  return <SelectionPanel id={id} kit={kit} />;
}

function InstagramSelectionPanel({ id }: { id: string }) {
  const { t } = useI18n();
  const kit: SelectionKit = {
    base: IG_BASE,
    root: "instagram",
    expiredReasons: ["instagram_selection_expired", "instagram_account_in_use", "instagram_subscribe_failed"],
    texts: t.integrations.ig,
  };
  return <SelectionPanel id={id} kit={kit} />;
}

function CheckField(props: { id: string; label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div className="flex items-start gap-3">
      <input
        id={props.id}
        type="checkbox"
        className="mt-0.5 h-4 w-4 flex-none accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <label htmlFor={props.id} className="text-sm">
        {props.label}
      </label>
    </div>
  );
}
