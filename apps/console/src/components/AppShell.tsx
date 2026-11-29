import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import { Button, Drawer, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, BrandWordmark, Select } from "@hablahora/ui";
import {
  BedDouble,
  BookOpen,
  Bot,
  Building2,
  Car,
  CalendarClock,
  CalendarDays,
  ClipboardList,
  ChartColumn,
  Activity,
  Check,
  ChevronDown,
  Coins,
  House,
  Layers,
  Tags,
  LayoutDashboard,
  LifeBuoy,
  ListChecks,
  MapPin,
  Menu as MenuIcon,
  Plug,
  MessageCircle,
  MessagesSquare,
  Scale,
  Scissors,
  Settings,
  ShieldCheck,
  Store,
  UserRound,
  Utensils,
  UtensilsCrossed,
  Users,
} from "lucide-react";
import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import type { BookingModel, HideablePage, ModuleKey } from "@hablahora/contracts";
import { authClient } from "../auth-client.js";
import { useBookingModelState, useHiddenPages, useModules } from "../booking-model.js";
import { useI18n, type Locale, type Messages } from "../i18n.js";
import { businessQuery, googleStatusQuery, handoffCountQuery, instagramStatusQuery, locationsQuery, messengerStatusQuery, meQuery, orderCountQuery, organizationsQuery, whatsappStatusQuery } from "../queries.js";
import { chooseSite, currentSite, loadSite, siteColor, subscribeSite } from "../site.js";

const NAV = [
  { to: "/", key: "home", icon: House },
  { to: "/agenda", key: "agenda", icon: CalendarDays },
  { to: "/reservas", key: "bookings", icon: ListChecks },
  { to: "/pedidos", key: "orders", icon: ClipboardList },
  { to: "/menu", key: "menuItems", icon: UtensilsCrossed },
  { to: "/inventario", key: "inventory", icon: Car },
  { to: "/conversaciones", key: "conversations", icon: MessagesSquare },
  { to: "/metricas", key: "metrics", icon: ChartColumn },
  { to: "/negocio", key: "business", icon: Building2 },
  { to: "/servicios", key: "services", icon: Scissors },
  { to: "/equipo", key: "staff", icon: UserRound },
  { to: "/mesas", key: "tables", icon: Utensils },
  { to: "/habitaciones", key: "rooms", icon: BedDouble },
  { to: "/horario", key: "hours", icon: CalendarClock },
  { to: "/politicas", key: "policies", icon: Scale },
  { to: "/agente", key: "agent", icon: Bot },
  { to: "/conocimiento", key: "knowledge", icon: BookOpen },
  { to: "/chat-web", key: "webChat", icon: MessageCircle },
  { to: "/integraciones", key: "integrations", icon: Plug },
  { to: "/usuarios", key: "users", icon: Users },
] as const satisfies readonly { to: string; key: keyof Messages["nav"]; icon: unknown }[];

/** Las páginas de quien atiende: cada una es de un solo modelo de reserva. */
const RESOURCE_PAGE: Record<string, BookingModel> = { "/equipo": "staff", "/mesas": "table", "/habitaciones": "stay" };

/** Las páginas opcionales que un rubro puede ocultar (la lista cerrada está en contracts). */
const OPTIONAL_PAGE: Record<string, HideablePage> = {
  "/metricas": "metrics",
  "/politicas": "policies",
  "/conocimiento": "knowledge",
};

/** Las páginas de un módulo opcional: solo aparecen si el negocio lo tiene (`business.modules`). */
const MODULE_PAGE: Record<string, ModuleKey> = { "/pedidos": "orders", "/menu": "orders", "/inventario": "vehicles" };

const PLATFORM_NAV = [
  { to: "/plataforma", key: "overview", icon: LayoutDashboard },
  { to: "/plataforma/negocios", key: "businesses", icon: Store },
  { to: "/plataforma/uso", key: "usage", icon: Coins },
  { to: "/plataforma/salud", key: "health", icon: Activity },
  { to: "/plataforma/soporte", key: "support", icon: LifeBuoy },
  { to: "/plataforma/planes", key: "plans", icon: Layers },
  { to: "/plataforma/rubros", key: "types", icon: Tags },
  { to: "/plataforma/configuracion", key: "settings", icon: Settings },
  { to: "/plataforma/usuarios", key: "users", icon: ShieldCheck },
] as const satisfies readonly { to: string; key: keyof Messages["platform"]["nav"]; icon: unknown }[];

export type ShellVariant = "business" | "platform";

function NavLinks({ variant, onNavigate }: { variant: ShellVariant; onNavigate?: () => void }) {
  const { t } = useI18n();
  // conversaciones que esperan al equipo (se actualiza cada 30 s; la plataforma no tiene negocio)
  // sin cargar el negocio todavía se ve el menú de siempre (profesionales)
  const model = useBookingModelState(variant === "business") ?? "staff";
  const hidden = useHiddenPages(variant === "business");
  const waiting = useQuery({ ...handoffCountQuery, enabled: variant === "business" }).data?.count ?? 0;
  const modules = useModules(variant === "business");
  // pedidos nuevos sin atender (cada 15 s; solo si el negocio tiene el módulo)
  const newOrders = useQuery({ ...orderCountQuery, enabled: variant === "business" && modules.includes("orders") }).data?.count ?? 0;
  // Integraciones solo aparece si el servidor tiene la función; mientras se averigua (o si falla) no se muestra
  const googleConfigured = useQuery({ ...googleStatusQuery, enabled: variant === "business" }).data?.configured === true;
  const instagramConfigured = useQuery({ ...instagramStatusQuery, enabled: variant === "business" }).data?.configured === true;
  const messengerConfigured = useQuery({ ...messengerStatusQuery, enabled: variant === "business" }).data?.configured === true;
  const whatsappConfigured = useQuery({ ...whatsappStatusQuery, enabled: variant === "business" }).data?.configured === true;
  const items =
    variant === "platform"
      ? PLATFORM_NAV.map((n) => ({ ...n, label: t.platform.nav[n.key] }))
      : // quien atiende se llama distinto según el modelo: Equipo, Mesas o Habitaciones; en alojamiento, la agenda es el calendario y los servicios son tipos de habitación
        NAV.filter(
          (n) => (RESOURCE_PAGE[n.to] === undefined || RESOURCE_PAGE[n.to] === model) &&
          !hidden.includes(OPTIONAL_PAGE[n.to] as HideablePage) &&
          (MODULE_PAGE[n.to] === undefined || modules.includes(MODULE_PAGE[n.to]!)) &&
          (n.to !== "/integraciones" || googleConfigured || instagramConfigured || messengerConfigured || whatsappConfigured),
        ).map((n) => ({
          ...n,
          label: t.nav[model === "stay" && n.to === "/agenda" ? "calendar" : model === "stay" && n.to === "/servicios" ? "roomTypes" : n.key],
        }));
  return (
    <nav aria-label={t.common.menu} className="flex flex-col gap-0.5 px-3">
      {items.map(({ to, key, label, icon: Icon }) => (
        <Link
          key={to}
          to={to}
          onClick={onNavigate}
          activeOptions={{ exact: to === "/" || to === "/plataforma" }}
          className="flex items-center gap-3 rounded-lg px-3 py-2 text-[0.9375rem] text-muted hover:bg-bg hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
          activeProps={{ className: "bg-bg font-semibold text-ink", "aria-current": "page" }}
        >
          <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
          <span className="flex-1">{label}</span>
          {key === "conversations" && waiting > 0 ? (
            <span className="rounded-full bg-brand px-1.5 text-xs font-semibold text-white tabular-nums" aria-label={`${waiting} ${t.inbox.waiting}`}>
              {waiting}
            </span>
          ) : null}
          {key === "orders" && newOrders > 0 ? (
            <span className="rounded-full bg-brand px-1.5 text-xs font-semibold text-white tabular-nums" aria-label={`${newOrders} ${t.orders.newOrdersLabel}`}>
              {newOrders}
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

/**
 * Consola con sesión: menú lateral (cajón en el teléfono) y menú del usuario.
 * La del negocio y la de la plataforma comparten esta estructura con otras secciones.
 */
export function AppShell({ variant = "business" }: { variant?: ShellVariant }) {
  const { t, locale, setLocale } = useI18n();
  const me = useQuery(meQuery).data!;
  const businessType = useQuery({ ...businessQuery, enabled: variant === "business" && me.business?.status !== "closed" }).data?.businessType;
  const [open, setOpen] = useState(false);
  // el sitio elegido, antes de que las páginas pidan sus datos
  if (variant === "business") loadSite(me.business?.tenantId ?? null);
  // al cambiar de sitio la página se vuelve a montar: los formularios toman los datos del sitio nuevo
  const site = useSyncExternalStore(subscribeSite, currentSite);

  // el idioma guardado en la cuenta manda
  useEffect(() => {
    if (me.user.locale && me.user.locale !== locale) setLocale(me.user.locale);
    // solo al cargar la cuenta
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me.user.locale]);

  return (
    <div className="flex min-h-dvh bg-bg text-ink">
      <aside className="hidden w-60 flex-none flex-col gap-6 border-r border-line bg-surface py-5 md:flex">
        <BrandWordmark className="px-6 text-xl text-ink" />
        <NavLinks variant={variant} />
      </aside>
      <Drawer open={open} onOpenChange={setOpen} title={t.common.menu}>
        <div className="flex flex-col gap-6 py-5">
          <BrandWordmark className="px-6 text-xl text-ink" />
          <NavLinks variant={variant} onNavigate={() => setOpen(false)} />
        </div>
      </Drawer>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 border-b border-line bg-surface px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] md:px-8">
          <Button variant="ghost" size="icon" className="md:hidden" aria-label={t.common.menu} onClick={() => setOpen(true)}>
            <MenuIcon className="h-5 w-5" aria-hidden="true" />
          </Button>
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold">{variant === "platform" ? t.platform.title : me.business?.name}</p>
            {variant === "business" && businessType ? (
              <p className="truncate text-xs text-muted" data-testid="business-type">
                {t.common.businessType}: {locale === "en" ? businessType.nameEn : businessType.name}
              </p>
            ) : null}
          </div>
          {variant === "business" && me.business && me.business.status !== "closed" ? <SiteSwitcher /> : null}
          <UserMenu locale={locale} variant={variant} />
        </header>
        <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 md:px-8">
          {variant === "business" && me.business?.status === "closed" ? (
            <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-6">
              <h1 className="text-2xl font-display font-bold">{t.platform.businessClosedTitle}</h1>
              <p className="text-muted">{t.platform.businessClosedBody}</p>
            </div>
          ) : (
            <>
              {variant === "business" && me.business?.status === "suspended" ? (
                <p role="status" className="mb-6 rounded-lg bg-warning-bg px-4 py-3 text-sm font-semibold text-warning">
                  {t.platform.businessSuspended}
                </p>
              ) : null}
              <Fragment key={site ?? ""}>
                <Outlet />
              </Fragment>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

/** Lo que no depende del sitio elegido: al cambiar de sitio se vuelve a pedir todo lo demás. */
const SITE_INDEPENDENT = new Set([
  "me",
  "locations",
  "organizations",
  "organization",
  "invitation",
  "agenda",
  "stays-calendar",
  "bookings",
  "conversations",
  "conversation",
  "handoff-count",
  "vehicles",
  "knowledge",
  "google",
  "instagram",
  "messenger",
  "whatsapp",
  "customers",
  "platform",
]);

/**
 * El sitio elegido en la consola (id real, aunque sea el principal) y cómo
 * cambiarlo: al cambiar se vuelven a pedir los datos que dependen del sitio.
 */
export function useSite() {
  const me = useQuery(meQuery).data;
  const tenantId = me?.business?.tenantId ?? "";
  const queryClient = useQueryClient();
  const items = useQuery({ ...locationsQuery, enabled: !!tenantId }).data?.items ?? [];
  const chosen = useSyncExternalStore(subscribeSite, currentSite);
  const index = Math.max(0, items.findIndex((l) => l.id === chosen));
  const choose = (id: string | null) => {
    // el principal no se guarda: así un sitio borrado nunca queda elegido
    chooseSite(tenantId, id === items[0]?.id ? null : id);
    void queryClient.resetQueries({ predicate: (q) => !SITE_INDEPENDENT.has(String(q.queryKey[0])) });
  };
  return { items, chosen, current: items[index] ?? null, index, choose };
}

/** Sitio con el que trabaja la configuración. Solo aparece si la empresa tiene más de uno. */
function SiteSwitcher() {
  const { t } = useI18n();
  const { items, chosen, current, index, choose } = useSite();

  // el guardado ya no existe (o es de antes de cambiar de negocio): vuelve al principal
  useEffect(() => {
    if (items.length && chosen && !items.some((l) => l.id === chosen)) choose(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, chosen]);

  if (items.length < 2 || !current) return null;
  const change = choose;
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="outline" className="max-w-[45vw] gap-2 px-2.5" aria-label={`${t.sites.chosen}: ${current.name}`}>
          <MapPin className="h-4 w-4 flex-none" style={{ color: siteColor(index) }} aria-hidden="true" />
          <span className="truncate">{current.name}</span>
          <ChevronDown className="h-4 w-4 flex-none text-muted" aria-hidden="true" />
        </Button>
      </MenuTrigger>
      <MenuContent>
        <MenuLabel>{t.sites.chosen}</MenuLabel>
        {items.map((l, i) => (
          <MenuItem key={l.id} active={l.id === current.id} onSelect={() => change(l.id)}>
            <span className="w-4">{l.id === current.id ? <Check className="h-4 w-4" aria-hidden="true" /> : null}</span>
            <span aria-hidden="true" className="h-2.5 w-2.5 flex-none rounded-full" style={{ background: siteColor(i) }} />
            {l.name}
          </MenuItem>
        ))}
        <MenuSeparator />
        <p className="max-w-64 px-2.5 py-1.5 text-xs text-muted">{t.sites.chosenHint}</p>
      </MenuContent>
    </Menu>
  );
}

function UserMenu({ locale, variant }: { locale: Locale; variant: ShellVariant }) {
  const { t, setLocale } = useI18n();
  const me = useQuery(meQuery).data!;
  const orgs = useQuery(organizationsQuery);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const changeLocale = async (l: Locale) => {
    setLocale(l);
    await authClient.updateUser({ locale: l });
    await queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
  };
  const logout = async () => {
    await authClient.signOut();
    queryClient.clear();
    await navigate({ to: "/ingresar" });
  };

  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" className="gap-2 px-2.5" aria-label={me.user.name}>
          <span aria-hidden="true" className="grid h-8 w-8 place-items-center rounded-full bg-ink text-sm font-semibold text-bg">
            {me.user.name.slice(0, 1).toUpperCase()}
          </span>
          <span className="hidden max-w-40 truncate sm:inline">{me.user.name}</span>
          <ChevronDown className="h-4 w-4 text-muted" aria-hidden="true" />
        </Button>
      </MenuTrigger>
      <MenuContent>
        <div className="px-2.5 py-1.5">
          <p className="truncate text-sm font-semibold">{me.user.name}</p>
          <p className="truncate text-xs text-muted">{me.user.email}</p>
        </div>
        <MenuSeparator />
        <MenuLabel>{t.menu.language}</MenuLabel>
        {(["es", "en"] as const).map((l) => (
          <MenuItem key={l} active={locale === l} onSelect={() => void changeLocale(l)}>
            <span className="w-4">{locale === l ? <Check className="h-4 w-4" aria-hidden="true" /> : null}</span>
            {l === "es" ? "Español" : "English"}
          </MenuItem>
        ))}
        {variant === "business" && (orgs.data?.length ?? 0) > 1 ? (
          <>
            <MenuSeparator />
            <MenuItem onSelect={() => void navigate({ to: "/elegir-negocio" })}>{t.menu.switchBusiness}</MenuItem>
          </>
        ) : null}
        {/* el administrador de plataforma que también es miembro de un negocio pasa de una consola a la otra */}
        {variant === "business" && me.platformAdmin ? (
          <>
            <MenuSeparator />
            <MenuItem onSelect={() => void navigate({ to: "/plataforma" })}>{t.platform.toPlatform}</MenuItem>
          </>
        ) : null}
        {variant === "platform" && (orgs.data?.length ?? 0) > 0 ? (
          <>
            <MenuSeparator />
            <MenuItem onSelect={() => void navigate({ to: "/elegir-negocio" })}>{t.platform.toBusiness}</MenuItem>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem onSelect={() => void logout()}>{t.menu.logout}</MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** Encabezado de cada sección de la consola. */
export function PageHeader({ title, subtitle, perSite }: { title: string; subtitle?: string; perSite?: boolean }) {
  return (
    <div className="mb-8 flex flex-col gap-1.5">
      <h1 className="text-3xl font-display font-bold text-balance">{title}</h1>
      {subtitle ? <p className="text-muted">{subtitle}</p> : null}
      {perSite ? <SiteBar /> : null}
    </div>
  );
}

/** En las páginas que son de un sitio: de cuál, y cambiarlo ahí mismo. Solo con más de un sitio. */
function SiteBar() {
  const { t } = useI18n();
  const { items, current, index, choose } = useSite();
  if (items.length < 2 || !current) return null;
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 self-start rounded-xl border-2 bg-surface px-3 py-2"
      style={{ borderColor: siteColor(index) }}
    >
      <MapPin className="h-4 w-4 flex-none" style={{ color: siteColor(index) }} aria-hidden="true" />
      <label htmlFor="page-site" className="text-sm font-semibold">
        {t.sites.editing}
      </label>
      <Select id="page-site" className="w-auto" value={current.id} onChange={(e) => choose(e.target.value)}>
        {items.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
      </Select>
    </div>
  );
}
