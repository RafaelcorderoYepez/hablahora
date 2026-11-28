import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Badge, Button, cn } from "@hablahora/ui";
import { PageHeader } from "../components/AppShell.js";
import { Loaded } from "../components/common.js";
import { useI18n, type Locale } from "../i18n.js";
import { businessQuery, conversationsQuery, handoffCountQuery, locationsQuery } from "../queries.js";

/** "12 oct, 10:32" en la zona del negocio. */
export function formatMoment(iso: string, locale: Locale, timezone?: string) {
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: timezone,
  }).format(new Date(iso));
}

/** Canales que el filtro ofrece (los mismos que acepta la API). */
export const CONVERSATION_CHANNELS = ["web", "whatsapp", "instagram", "messenger"] as const;
export type ConversationChannel = (typeof CONVERSATION_CHANNELS)[number];

/** Conversaciones, la más reciente primero; filtros: las que esperan al equipo y el canal. */
export function ConversationsPage({ waiting, channel }: { waiting: boolean; channel?: ConversationChannel }) {
  const { t, locale } = useI18n();
  const c = t.inbox;
  const navigate = useNavigate();
  const timezone = useQuery(businessQuery).data?.timezone;
  const count = useQuery(handoffCountQuery).data?.count ?? 0;
  const multiSite = (useQuery(locationsQuery).data?.items.length ?? 0) > 1;
  const list = useInfiniteQuery(conversationsQuery(waiting, channel));

  const tabs = [
    { key: false, label: c.all },
    { key: true, label: c.waiting, badge: count },
  ];

  return (
    <>
      <PageHeader title={c.title} subtitle={c.subtitle} />
      <div role="tablist" aria-label={c.title} className="mb-6 flex gap-1 border-b border-line">
        {tabs.map((tab) => (
          <button
            key={String(tab.key)}
            type="button"
            role="tab"
            aria-selected={waiting === tab.key}
            onClick={() => void navigate({ to: "/conversaciones", search: { ...(tab.key ? { espera: true as const } : {}), ...(channel ? { canal: channel } : {}) } })}
            className={cn(
              "-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-semibold",
              waiting === tab.key ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {tab.label}
            {tab.badge ? <span className="rounded-full bg-brand px-1.5 text-xs text-white tabular-nums">{tab.badge}</span> : null}
          </button>
        ))}
      </div>

      <div className="mb-4 flex items-center gap-2 text-sm">
        <label htmlFor="conv-channel" className="font-semibold">
          {c.channelFilter}
        </label>
        <select
          id="conv-channel"
          value={channel ?? ""}
          onChange={(e) =>
            void navigate({
              to: "/conversaciones",
              search: { ...(waiting ? { espera: true as const } : {}), ...(e.target.value ? { canal: e.target.value as ConversationChannel } : {}) },
            })
          }
          className="rounded-lg border border-line bg-surface px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-accent"
        >
          <option value="">{c.allChannels}</option>
          {CONVERSATION_CHANNELS.map((ch) => (
            <option key={ch} value={ch}>
              {c.channel[ch]}
            </option>
          ))}
        </select>
      </div>

      <Loaded query={list}>
        {(data) => {
          const items = data.pages.flatMap((p) => p.items);
          if (items.length === 0) {
            return <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{waiting ? c.emptyWaiting : channel ? c.emptyChannel : c.empty}</p>;
          }
          return (
            <div className="flex flex-col gap-4">
              <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
                {items.map((conv) => (
                  <li key={conv.id}>
                    <Link
                      to="/conversaciones/$id"
                      params={{ id: conv.id }}
                      className="flex flex-col gap-1 px-4 py-3 hover:bg-bg focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="min-w-0 flex-1 truncate font-semibold">{conv.customer?.name ?? c.anonymous}</span>
                        {conv.channel !== "web" ? <Badge>{c.channel[conv.channel] ?? conv.channel}</Badge> : null}
                        {conv.handoff ? <Badge tone="warning">{c.needsTeam}</Badge> : null}
                        {conv.bookingsCount > 0 ? <Badge tone="success">{c.bookings(conv.bookingsCount)}</Badge> : null}
                        <span className="text-sm text-muted tabular-nums">{formatMoment(conv.updatedAt, locale, timezone)}</span>
                      </span>
                      <span className="line-clamp-2 text-sm text-muted">{conv.lastMessage ?? "—"}</span>
                      {multiSite ? <span className="text-xs text-muted">{conv.location.name}</span> : null}
                    </Link>
                  </li>
                ))}
              </ul>
              {list.hasNextPage ? (
                <Button variant="outline" className="self-center" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                  {c.loadMore}
                </Button>
              ) : null}
            </div>
          );
        }}
      </Loaded>
    </>
  );
}
