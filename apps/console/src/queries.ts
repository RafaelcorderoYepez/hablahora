import type {
  VehicleList,
  VehicleSettingsInfo,
  BookingList,
  Business,
  ConversationDetail,
  ConversationPage,
  CustomerSearchResult,
  DayAgenda,
  HandoffCount,
  Metrics,
  BusinessType,
  Plan,
  PlatformBusiness,
  PlatformHealth,
  PlatformOverview,
  PlatformSettings,
  PlatformUsage,
  PlatformUser,
  SupportLogPage,
  StaffAvailability,
  Closure,
  GoogleCalendars,
  GoogleStatus,
  InstagramStatus,
  MessengerStatus,
  EmailReminderItem,
  EmailReminderSetting,
  WhatsAppReminderItem,
  WhatsAppStatus,
  Hours,
  InvitationInfo,
  KnowledgeDetail,
  KnowledgeList,
  LocationList,
  MenuTree,
  Order,
  OrderCount,
  OrderDetail,
  OrderSettingsInfo,
  Policies,
  Readiness,
  Room,
  Service,
  StayAvailability,
  StaysCalendar,
  Staff,
  Table,
  WebChatInfo,
} from "@hablahora/contracts";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "./api.js";
import { authClient } from "./auth-client.js";
import { siteHeader } from "./site.js";

export interface Me {
  user: { id: string; name: string; email: string; locale: "es" | "en" | null };
  platformAdmin: boolean;
  business: {
    tenantId: string;
    organizationId: string;
    name: string;
    role: "merchant_admin" | "merchant_staff";
    status: "active" | "suspended" | "closed";
  } | null;
}

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: () => api<Me>("/api/me"),
  staleTime: 30_000,
  retry: false,
});

export const readinessQuery = queryOptions({
  queryKey: ["readiness"],
  queryFn: () => api<Readiness>("/api/merchant/readiness"),
});

export const invitationQuery = (id: string) =>
  queryOptions({
    queryKey: ["invitation", id],
    queryFn: () => api<InvitationInfo>(`/api/invitations/${encodeURIComponent(id)}`),
    retry: false,
  });

/** Miembros e invitaciones del negocio (Better Auth). */
export const organizationQuery = (organizationId: string) =>
  queryOptions({
    queryKey: ["organization", organizationId],
    queryFn: async () => {
      const { data, error } = await authClient.organization.getFullOrganization({ query: { organizationId } });
      if (error || !data) throw new Error(error?.message ?? "organización");
      return data;
    },
  });

export const organizationsQuery = queryOptions({
  queryKey: ["organizations"],
  queryFn: async () => {
    const { data, error } = await authClient.organization.list();
    if (error) throw new Error(error.message);
    return data ?? [];
  },
});

// ---------- configuración del negocio ----------

/** Sitios de la empresa (no depende del sitio elegido). */
export const locationsQuery = queryOptions({
  queryKey: ["locations"],
  queryFn: () => api<LocationList>("/api/merchant/locations"),
});

export const businessQuery = queryOptions({ queryKey: ["business"], queryFn: () => api<Business>("/api/merchant/business") });
export const servicesQuery = queryOptions({ queryKey: ["services"], queryFn: () => api<Service[]>("/api/merchant/services") });
/** Servicios de un sitio en particular (p. ej. al reservar o mover en otro sitio que el elegido). */
export const servicesAtQuery = (locationId: string | null) =>
  queryOptions({
    queryKey: ["services", { locationId }],
    queryFn: () => api<Service[]>("/api/merchant/services", { headers: siteHeader(locationId) }),
  });
export const staffQuery = queryOptions({ queryKey: ["staff"], queryFn: () => api<Staff[]>("/api/merchant/staff") });
/** Mesas (solo negocios del modelo de mesas: en los demás la API responde 409). */
export const tablesQuery = queryOptions({ queryKey: ["tables"], queryFn: () => api<Table[]>("/api/merchant/tables") });
/** Habitaciones (solo negocios de alojamiento: en los demás la API responde 409). */
export const roomsQuery = queryOptions({ queryKey: ["rooms"], queryFn: () => api<Room[]>("/api/merchant/rooms") });
export const hoursQuery = queryOptions({ queryKey: ["hours"], queryFn: () => api<Hours>("/api/merchant/hours") });
export const closuresQuery = queryOptions({ queryKey: ["closures"], queryFn: () => api<Closure[]>("/api/merchant/closures") });
export const policiesQuery = queryOptions({ queryKey: ["policies"], queryFn: () => api<Policies>("/api/merchant/policies") });
export const webChatQuery = queryOptions({ queryKey: ["web-chat"], queryFn: () => api<WebChatInfo>("/api/merchant/web-chat") });

// ---------- integraciones: Google Calendar ----------

/** Estado de la conexión (lo lee todo el equipo; sin la función en el servidor, `configured: false`). El menú usa esta misma consulta. */
export const googleStatusQuery = queryOptions({
  queryKey: ["google", "status"],
  queryFn: () => api<GoogleStatus>("/api/merchant/integrations/google/status"),
  staleTime: 30_000,
  retry: false,
});
// ---------- integraciones: Instagram (por sitio) ----------

/** Conexión de cada sitio (lo lee todo el equipo; sin la función en el servidor, `configured: false`). El menú usa esta misma consulta. */
export const instagramStatusQuery = queryOptions({
  queryKey: ["instagram", "status"],
  queryFn: () => api<InstagramStatus>("/api/merchant/integrations/instagram/status"),
  staleTime: 30_000,
  retry: false,
});
// ---------- integraciones: Messenger (por sitio) ----------

/** Conexión de cada sitio (lo lee todo el equipo; sin la función en el servidor, `configured: false`). El menú usa esta misma consulta. */
export const messengerStatusQuery = queryOptions({
  queryKey: ["messenger", "status"],
  queryFn: () => api<MessengerStatus>("/api/merchant/integrations/messenger/status"),
  staleTime: 30_000,
  retry: false,
});
// ---------- integraciones: WhatsApp por sitio (cuenta propia) ----------

/** Conexión y plantillas de cada sitio (lo lee todo el equipo; sin la función en el servidor, `configured: false`). El menú usa esta misma consulta. */
export const whatsappStatusQuery = queryOptions({
  queryKey: ["whatsapp", "status"],
  queryFn: () => api<WhatsAppStatus>("/api/merchant/integrations/whatsapp/status"),
  staleTime: 30_000,
  retry: false,
});
/** Últimos avisos por plantilla (sin datos del cliente). */
export const whatsappRemindersQuery = queryOptions({
  queryKey: ["whatsapp", "reminders"],
  queryFn: () => api<WhatsAppReminderItem[]>("/api/merchant/integrations/whatsapp/reminders?limit=20"),
  retry: false,
});
/** Recordatorio por correo de un sitio (ajuste) y sus últimos avisos (sin correos ni nombres). */
export const emailReminderQuery = (locationId: string) =>
  queryOptions({
    queryKey: ["email-reminders", "setting", locationId],
    queryFn: () => api<EmailReminderSetting>(`/api/merchant/email-reminders/${locationId}`),
    retry: false,
  });
export const emailRemindersRecentQuery = (locationId: string) =>
  queryOptions({
    queryKey: ["email-reminders", "recent", locationId],
    queryFn: () => api<EmailReminderItem[]>(`/api/merchant/email-reminders?locationId=${locationId}&limit=20`),
    retry: false,
  });
/** Calendarios de la cuenta conectada: solo se piden cuando el administrador los pide. */
export const googleCalendarsQuery = queryOptions({
  queryKey: ["google", "calendars"],
  queryFn: () => api<GoogleCalendars>("/api/merchant/integrations/google/calendars"),
  retry: false,
});

// ---------- base de conocimiento ----------

/** Todas las fuentes de la empresa. Se vuelve a pedir cada 2 s solo mientras alguna se está leyendo. */
export const knowledgeQuery = queryOptions({
  queryKey: ["knowledge", "list"],
  queryFn: () => api<KnowledgeList>("/api/merchant/knowledge"),
  refetchInterval: (query) => (query.state.data?.items.some((s) => s.status === "processing") ? 2000 : false),
});

/** Páginas del texto extraído de una fuente (en caracteres). */
export const KNOWLEDGE_TEXT_PAGE = 20_000;
export const knowledgeTextQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: ["knowledge", "text", id],
    queryFn: ({ pageParam }) => api<KnowledgeDetail>(`/api/merchant/knowledge/${encodeURIComponent(id)}?offset=${pageParam}&limit=${KNOWLEDGE_TEXT_PAGE}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.text.offset + last.text.text.length < last.text.total && last.text.text.length > 0 ? last.text.offset + last.text.text.length : undefined),
  });

/** El texto completo de una nota, para editarla (nunca se guarda en caché: es el texto vigente). */
export const knowledgeNoteTextQuery = (id: string) =>
  queryOptions({
    queryKey: ["knowledge", "note-text", id],
    queryFn: () => api<{ text: string }>(`/api/merchant/knowledge/${encodeURIComponent(id)}/text`),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

// ---------- carta y pedidos (por sitio: se vuelven a pedir al cambiar de sitio) ----------

/** La carta completa del sitio, también lo inactivo. */
export const menuQuery = queryOptions({ queryKey: ["menu"], queryFn: () => api<MenuTree>("/api/merchant/menu") });

/** Ajustes de pedidos del sitio, el interruptor "Recibiendo pedidos" y si el negocio tiene el módulo. */
/** Todo lo del inventario (lista y ajustes) cuelga de esta clave. */
export const VEHICLES_KEY = ["vehicles"] as const;

/** Filtros del inventario (la API pagina; el inventario es de todo el negocio, no de un sitio). */
export interface VehicleFilters {
  query?: string;
  status?: string;
  locationId?: string;
  limit: number;
  offset: number;
}
export const vehiclesQuery = (f: VehicleFilters) =>
  queryOptions({
    queryKey: ["vehicles", "list", f],
    queryFn: () =>
      api<VehicleList>(
        `/api/merchant/vehicles?${params({ query: f.query?.trim() || undefined, status: f.status || undefined, locationId: f.locationId || undefined, limit: String(f.limit), offset: String(f.offset) })}`,
      ),
    placeholderData: (previous) => previous,
  });

/** Ajustes del inventario y si el negocio tiene el módulo. */
export const vehicleSettingsQuery = queryOptions({
  queryKey: ["vehicles", "settings"],
  queryFn: () => api<VehicleSettingsInfo>("/api/merchant/vehicle-settings"),
});

export const orderSettingsQuery = queryOptions({
  queryKey: ["orders", "settings"],
  queryFn: () => api<OrderSettingsInfo>("/api/merchant/orders/settings"),
});

/** El tablero: lo que está en curso. Se actualiza cada 10 s (la pausa en segundo plano es la de TanStack Query). */
export const ORDERS_POLL_MS = 10_000;
export const boardQuery = queryOptions({
  queryKey: ["orders", "list", "board"],
  queryFn: () => api<{ items: Order[] }>(`/api/merchant/orders?${params({ status: "new,preparing,ready", limit: "200" })}`),
  refetchInterval: ORDERS_POLL_MS,
});

/** Historial: pedidos terminados en un rango (instantes ISO). */
export const orderHistoryQuery = (from: string, to: string) =>
  queryOptions({
    queryKey: ["orders", "list", "history", from, to],
    queryFn: () => api<{ items: Order[] }>(`/api/merchant/orders?${params({ status: "completed,cancelled", from, to, limit: "200" })}`),
  });

export const orderQuery = (id: string) =>
  queryOptions({ queryKey: ["orders", "detail", id], queryFn: () => api<OrderDetail>(`/api/merchant/orders/${encodeURIComponent(id)}`) });

/** Contador del menú: pedidos nuevos sin atender. */
export const ORDER_COUNT_POLL_MS = 15_000;
export const orderCountQuery = queryOptions({
  queryKey: ["orders", "count"],
  queryFn: () => api<OrderCount>("/api/merchant/orders/count"),
  refetchInterval: ORDER_COUNT_POLL_MS,
});

// ---------- agenda y reservas ----------

/** La agenda del día de toda la empresa, o de un sitio. */
export const agendaQuery = (date: string, locationId?: string) =>
  queryOptions({
    queryKey: ["agenda", date, locationId ?? null],
    queryFn: () => api<DayAgenda>(`/api/merchant/agenda?${params({ date, locationId })}`),
  });

export interface BookingFilters {
  from: string;
  to: string;
  status?: string;
  staffId?: string;
  locationId?: string;
  q?: string;
}

export const bookingsQuery = (f: BookingFilters) =>
  queryOptions({
    queryKey: ["bookings", f],
    queryFn: () => api<BookingList>(`/api/merchant/bookings?${params({ ...f })}`),
  });

/** Horas libres para el equipo (al mover, `bookingId` cuenta su propio horario como libre). */
export const availabilityQuery = (q: { serviceId: string; date: string; staffId?: string; bookingId?: string; locationId?: string; partySize?: number }) =>
  queryOptions({
    queryKey: ["availability", q],
    queryFn: () => api<StaffAvailability>(`/api/merchant/availability?${params({ ...q, partySize: q.partySize ? String(q.partySize) : undefined })}`),
    staleTime: 0,
  });

/** El calendario de habitaciones (alojamiento): ventana de fechas, de un sitio o de toda la empresa. */
export const staysCalendarQuery = (from: string, to: string, locationId?: string) =>
  queryOptions({
    queryKey: ["stays-calendar", from, to, locationId ?? null],
    queryFn: () => api<StaysCalendar>(`/api/merchant/stays/calendar?${params({ from, to, locationId })}`),
  });

/** Habitaciones libres entre dos fechas (al mover, `bookingId` cuenta sus noches actuales como libres). */
export const stayAvailabilityQuery = (q: {
  serviceId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  bookingId?: string;
  locationId?: string;
}) =>
  queryOptions({
    queryKey: ["availability", "stay", q],
    queryFn: () => api<StayAvailability>(`/api/merchant/stay-availability?${params({ ...q, guests: String(q.guests) })}`),
    staleTime: 0,
  });

export const customersQuery = (q: string) =>
  queryOptions({
    queryKey: ["customers", q],
    queryFn: () => api<CustomerSearchResult>(`/api/merchant/customers?${params({ q })}`),
    enabled: q.trim().length >= 2,
  });

// ---------- conversaciones y paso a humano ----------

export const conversationsQuery = (handoff: boolean, channel?: string) =>
  infiniteQueryOptions({
    queryKey: ["conversations", { handoff, channel: channel ?? null }],
    queryFn: ({ pageParam }) =>
      api<ConversationPage>(`/api/merchant/conversations?${params({ handoff: handoff ? "true" : undefined, channel, cursor: pageParam })}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

/** Con la conversación abierta se actualiza cada 5 s (mensajes nuevos del cliente). */
export const conversationQuery = (id: string) =>
  queryOptions({
    queryKey: ["conversation", id],
    queryFn: () => api<ConversationDetail>(`/api/merchant/conversations/${id}`),
    refetchInterval: 5000,
  });

/** Contador del menú: conversaciones que esperan al equipo. */
export const handoffCountQuery = queryOptions({
  queryKey: ["handoff-count"],
  queryFn: () => api<HandoffCount>("/api/merchant/handoff/count"),
  refetchInterval: 30_000,
});

export const metricsQuery = (from: string, to: string) =>
  queryOptions({ queryKey: ["metrics", from, to], queryFn: () => api<Metrics>(`/api/merchant/metrics?${params({ from, to })}`) });

// ---------- plataforma (consola del owner) ----------

export const platformBusinessesQuery = queryOptions({
  queryKey: ["platform", "businesses"],
  queryFn: () => api<PlatformBusiness[]>("/api/platform/businesses"),
});
export const platformBusinessTypesQuery = queryOptions({
  queryKey: ["platform", "business-types"],
  queryFn: () => api<BusinessType[]>("/api/platform/business-types"),
});
export const platformPlansQuery = queryOptions({ queryKey: ["platform", "plans"], queryFn: () => api<Plan[]>("/api/platform/plans") });
export const platformSettingsQuery = queryOptions({
  queryKey: ["platform", "settings"],
  queryFn: () => api<PlatformSettings>("/api/platform/settings"),
});
export const platformOverviewQuery = (days: number) =>
  queryOptions({ queryKey: ["platform", "overview", days], queryFn: () => api<PlatformOverview>(`/api/platform/overview?days=${days}`) });
export const platformUsageQuery = (month: string) =>
  queryOptions({ queryKey: ["platform", "usage", month], queryFn: () => api<PlatformUsage>(`/api/platform/usage?month=${month}`) });
export const platformHealthQuery = queryOptions({
  queryKey: ["platform", "health"],
  queryFn: () => api<PlatformHealth>("/api/platform/health"),
  refetchInterval: 60_000,
});
export const supportLogQuery = (businessId?: string) =>
  queryOptions({
    queryKey: ["platform", "support-log", businessId ?? null],
    queryFn: () => api<SupportLogPage>(`/api/platform/support/log?${params({ limit: "100", businessId })}`),
  });
export const platformUsersQuery = queryOptions({ queryKey: ["platform", "users"], queryFn: () => api<PlatformUser[]>("/api/platform/users") });

/** Querystring sin los valores vacíos. */
function params(values: Record<string, string | undefined>): string {
  return new URLSearchParams(Object.entries(values).filter((e): e is [string, string] => !!e[1])).toString();
}

/** Escritura a la API desde la consola (PATCH/PUT/POST/DELETE con JSON). */
export const write = <T>(method: "PATCH" | "PUT" | "POST" | "DELETE", path: string, json?: unknown) =>
  api<T>(path, { method, ...(json !== undefined ? { json } : {}) });
