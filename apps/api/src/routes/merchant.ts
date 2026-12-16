import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import {
  AgendaQuery,
  BookingsQuery,
  BusinessPatch,
  ClosureCreate,
  ConversationsQuery,
  CustomerSearchQuery,
  Hours,
  LocationCreate,
  ManualBookingCreate,
  MetricsQuery,
  Policies,
  RoomCreate,
  RoomPatch,
  StayAvailabilityQuery,
  StayBookingCreate,
  StayReschedule,
  StaysCalendarQuery,
  ServiceCreate,
  ServicePatch,
  StaffCreate,
  StaffPatch,
  StaffAvailabilityQuery,
  StaffCancel,
  StaffReschedule,
  StaffSchedulePut,
  TableCreate,
  TablePatch,
  StaffReply,
  StaffStatus,
  formatMoney,
  type CurrencyCode,
  type ErrorReason,
  type WebChatInfo,
} from "@hablahora/contracts";
import {
  BookingError,
  BackgroundTasks,
  BookingService,
  EmailReminderService,
  LogEmailSender,
  type ChannelDelivery,
  bookingNoticeEmail,
  getMetrics,
  getReadiness,
  KnowledgeService,
  MerchantError,
  merchantConfig as config,
  merchantRead as read,
  merchantInbox as inbox,
  merchantLogo as logo,
  OrderService,
  VehicleService,
  currentLocation,
  withTenant,
  type BookingNoticeKind,
  type Db,
  type EmailSender,
  type StaffActionFailure,
  type StaffActionResult,
  type StaffContext,
} from "@hablahora/core";
import type pg from "pg";
import { z } from "zod";
import type { Auth } from "../auth.js";
import { resolveIdentity, type Identity } from "../identity.js";
import { googleErrorReply, googleRoutes, type GoogleRoutesDeps } from "./google.js";
import { instagramConnectRoutes, type InstagramConnectDeps } from "./instagram-connect.js";
import { messengerConnectRoutes, type MessengerConnectDeps } from "./messenger-connect.js";
import { emailReminderRoutes } from "./email-reminders.js";
import { whatsappConnectRoutes, type WhatsAppConnectDeps } from "./whatsapp-connect.js";
import { knowledgeErrorReply, knowledgeRoutes } from "./knowledge.js";
import { ordersRoutes } from "./orders.js";
import { vehiclesRoutes } from "./vehicles.js";
import { parse } from "./validate.js";

export interface MerchantRoutesOptions {
  auth: Auth;
  authDb: pg.Pool;
  db: Db;
  /** orígenes de las consolas: las peticiones que escriben deben venir de uno de ellos */
  trustedOrigins: string[];
  /** base del enlace público del chat (en desarrollo, http://localhost:5173) */
  chatPublicURL?: string;
  clock?: () => Date;
  /** reservas desde la consola; si no se indica, se crea uno con `db` y `clock` */
  bookings?: BookingService;
  /** avisos al cliente cuando el negocio confirma, mueve o cancela */
  email?: EmailSender;
  /** base de conocimiento; si no se indica, se crea uno con `db` y `clock` (sin direcciones privadas) */
  knowledge?: KnowledgeService;
  /** menú y pedidos; si no se indica, se crea uno con `db` y `clock` (sin avisos) */
  orders?: OrderService;
  /** inventario de vehículos; si no se indica, se crea uno con `db` y `clock` */
  vehicles?: VehicleService;
  /** trabajo en segundo plano (procesar archivos y enlaces); lo comparte el servidor para el apagado ordenado */
  background?: BackgroundTasks;
  /** Google Calendar; sin él la integración existe solo como "no configurada" */
  google?: GoogleRoutesDeps;
  /** conexión de Instagram por sitio (Unified Login); sin ella solo existe como "no configurada" */
  instagramConnect?: InstagramConnectDeps;
  /** conexión de Messenger por sitio (Facebook Login); sin ella solo existe como "no configurada" */
  messengerConnect?: MessengerConnectDeps;
  /** WhatsApp por sitio con la cuenta propia del negocio; sin él solo existe como "no configurada" */
  whatsappConnect?: WhatsAppConnectDeps;
  /** recordatorios de citas por correo (si no se indica, se crea con db y clock: los ajustes y la lista no envían nada) */
  emailReminders?: EmailReminderService;
  /** consola: a dónde vuelve el callback de Google */
  consoleURL?: string;
  /** entrega de las respuestas del equipo por los canales de mensajería; sin él solo se responde en el chat web */
  channels?: ChannelDelivery;
}

type Business = NonNullable<Identity["business"]>;

declare module "fastify" {
  interface FastifyRequest {
    /** negocio y rol de quien llama (lo fija la guardia de /api/merchant) */
    merchant: Business;
    /** usuario de la consola que hace la petición */
    merchantUserId: string;
  }
  interface FastifyContextConfig {
    /** también el staff (no solo merchant_admin) puede escribir en esta ruta */
    staffCanWrite?: boolean;
    /** la ruta hace su propia autenticación (el callback de Google redirige en vez de responder 401) */
    selfAuth?: boolean;
  }
}

const IdParam = z.object({ id: z.uuid() });
const LocationHeader = z.uuid();

/** Sitio elegido en la consola (encabezado x-location-id); se ignora si no es un uuid. */
function chosenLocation(req: FastifyRequest): string | undefined {
  const parsed = LocationHeader.safeParse(req.headers["x-location-id"]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Consola del merchant: configuración, agenda y lectura de su negocio.
 * Lee cualquier miembro; la configuración la cambia solo merchant_admin y las
 * reservas, también el staff. Todo pasa por withTenant().
 */
export function merchantRoutes(app: FastifyInstance, opts: MerchantRoutesOptions): void {
  const clock = opts.clock ?? (() => new Date());
  const trusted = new Set(opts.trustedOrigins);
  const bookings = opts.bookings ?? new BookingService(opts.db, clock);
  const knowledge = opts.knowledge ?? new KnowledgeService({ db: opts.db, clock });
  const orders = opts.orders ?? new OrderService({ db: opts.db, clock });
  const vehicles = opts.vehicles ?? new VehicleService({ db: opts.db, clock });
  const emailReminders = opts.emailReminders ?? new EmailReminderService({ db: opts.db, email: opts.email ?? new LogEmailSender(), clock });
  const background = opts.background ?? new BackgroundTasks();
  app.decorateRequest("merchant", null as unknown as Business);
  app.decorateRequest("merchantUserId", "");

  // ---------- guardia ----------
  // Origen, sesión, estado del negocio y rol. Corre en preHandler; las rutas que reciben cuerpos grandes
  // (la base de conocimiento) la corren antes, en onRequest, para no leer hasta 10 MB de quien no puede escribir.
  const guard = async (req: FastifyRequest, reply: FastifyReply) => {
    const writes = req.method !== "GET" && req.method !== "HEAD";
    // Better Auth protege sus rutas; las nuestras que escriben, igual: solo desde las consolas
    if (writes && !trusted.has(String(req.headers.origin ?? ""))) {
      return reply.code(403).send({ error: "forbidden_origin", message: "Origen no permitido" });
    }
    const identity = await resolveIdentity(opts, req.headers);
    if (!identity) return reply.code(401).send({ error: "unauthorized", message: "Inicia sesión" });
    // sin membresía no hay acceso (el administrador de plataforma entra a otros negocios en H6)
    if (!identity.business) {
      return reply.code(403).send({ error: "forbidden", message: "No perteneces a ningún negocio" });
    }
    // la plataforma suspendió el negocio (solo lectura) o lo dio de baja (sin acceso)
    if (identity.business.status === "closed") {
      return reply.code(403).send({ error: "forbidden", reason: "business_closed", message: "Este negocio fue dado de baja" });
    }
    if (writes && identity.business.status === "suspended") {
      return reply.code(403).send({ error: "forbidden", reason: "business_suspended", message: "El negocio está suspendido" });
    }
    if (writes && identity.business.role !== "merchant_admin" && !req.routeOptions.config.staffCanWrite) {
      return reply.code(403).send({ error: "forbidden", message: "Solo un administrador del negocio puede cambiar esto" });
    }
    req.merchant = identity.business;
    req.merchantUserId = identity.user.id;
  };
  app.addHook("preHandler", async (req, reply) => {
    if (req.merchant || req.routeOptions.config.selfAuth) return; // ya pasó la guardia en onRequest, o se autentica sola
    return guard(req, reply);
  });

  /**
   * Transacción del negocio de quien llama. La configuración se lee y se cambia
   * en el sitio que eligió en la consola (encabezado x-location-id; sin él, el
   * más antiguo) o en el que se indica.
   */
  const run = <T>(req: FastifyRequest, fn: Parameters<typeof withTenant<T>>[2], locationId?: string) =>
    withTenant(opts.db, req.merchant.tenantId, fn, { locationId: locationId ?? chosenLocation(req) });

  // ---------- qué falta para atender ----------
  app.get("/api/merchant/readiness", (req) => run(req, getReadiness));

  // ---------- negocio ----------
  app.get("/api/merchant/business", (req) => run(req, config.getBusiness));

  app.patch("/api/merchant/business", async (req, reply) => {
    const patch = parse(BusinessPatch, req.body, reply);
    if (!patch) return;
    const business = await run(req, (tx) => config.updateBusiness(tx, patch));
    if (patch.name !== undefined) {
      // el mismo nombre en la organización de Better Auth (lo que ven las invitaciones)
      await opts.auth.api
        .updateOrganization({
          headers: fromNodeHeaders(req.headers),
          body: { organizationId: req.merchant.organizationId, data: { name: patch.name } },
        })
        .catch((err) => req.log.warn({ err }, "no se pudo actualizar el nombre de la organización"));
    }
    return business;
  });

  // ---------- sitios ----------
  app.get("/api/merchant/locations", (req) => run(req, config.listLocations));

  app.post("/api/merchant/locations", async (req, reply) => {
    const input = parse(LocationCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createLocation(tx, input)));
  });

  // ---------- servicios ----------
  app.get("/api/merchant/services", (req) => run(req, config.listServices));

  /**
   * Un tipo de habitación no tiene duración: el servidor la fija (1440) y lo que el cliente mande en
   * `durationMin` se ignora, aunque falte o venga fuera de rango. Los otros modelos no cambian.
   */
  const stayServiceBody = async (req: FastifyRequest, patch: boolean): Promise<unknown> => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) return body;
    if ((await run(req, config.businessResourceKind)) !== "room") return body;
    const { durationMin: _ignored, ...rest } = body as Record<string, unknown>;
    return patch ? rest : { ...rest, durationMin: 60 };
  };

  app.post("/api/merchant/services", async (req, reply) => {
    const input = parse(ServiceCreate, await stayServiceBody(req, false), reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createService(tx, input)));
  });

  app.patch("/api/merchant/services/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Servicio no encontrado");
    const patch = parse(ServicePatch, await stayServiceBody(req, true), reply);
    if (!patch) return;
    return run(req, (tx) => config.updateService(tx, params.data.id, patch));
  });

  // ---------- equipo ----------
  app.get("/api/merchant/staff", (req) => run(req, config.listStaff));

  app.post("/api/merchant/staff", async (req, reply) => {
    const input = parse(StaffCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createStaff(tx, input)));
  });

  app.patch("/api/merchant/staff/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Profesional no encontrado");
    const patch = parse(StaffPatch, req.body, reply);
    if (!patch) return;
    return run(req, (tx) => config.updateStaff(tx, params.data.id, patch, clock()));
  });

  app.put("/api/merchant/staff/:id/schedule", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Profesional no encontrado");
    const input = parse(StaffSchedulePut, req.body, reply);
    if (!input) return;
    return run(req, (tx) => config.setStaffSchedule(tx, params.data.id, input.schedule));
  });

  // ---------- mesas (negocios del modelo de mesas) ----------
  app.get("/api/merchant/tables", (req) => run(req, config.listTables));

  app.post("/api/merchant/tables", async (req, reply) => {
    const input = parse(TableCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createTable(tx, input)));
  });

  app.patch("/api/merchant/tables/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Mesa no encontrada");
    const patch = parse(TablePatch, req.body, reply);
    if (!patch) return;
    return run(req, (tx) => config.updateTable(tx, params.data.id, patch, clock()));
  });

  // ---------- habitaciones (negocios de alojamiento) ----------
  app.get("/api/merchant/rooms", (req) => run(req, config.listRooms));

  app.post("/api/merchant/rooms", async (req, reply) => {
    const input = parse(RoomCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createRoom(tx, input)));
  });

  app.patch("/api/merchant/rooms/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Habitación no encontrada");
    const patch = parse(RoomPatch, req.body, reply);
    if (!patch) return;
    return run(req, (tx) => config.updateRoom(tx, params.data.id, patch, clock()));
  });

  // ---------- horario y cierres ----------
  app.get("/api/merchant/hours", (req) => run(req, config.getHours));

  app.put("/api/merchant/hours", async (req, reply) => {
    const input = parse(Hours, req.body, reply);
    if (!input) return;
    return run(req, (tx) => config.setHours(tx, input));
  });

  app.get("/api/merchant/closures", (req) => run(req, config.listClosures));

  app.get("/api/merchant/closures/:id/bookings", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Cierre no encontrado");
    return run(req, (tx) => read.closureBookings(tx, params.data.id));
  });

  app.post("/api/merchant/closures", async (req, reply) => {
    const input = parse(ClosureCreate, req.body, reply);
    if (!input) return;
    return reply.code(201).send(await run(req, (tx) => config.createClosure(tx, input)));
  });

  app.delete("/api/merchant/closures/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Cierre no encontrado");
    await run(req, (tx) => config.deleteClosure(tx, params.data.id));
    return reply.code(204).send();
  });

  // ---------- políticas y canal web ----------
  app.get("/api/merchant/policies", (req) => run(req, config.getPolicies));

  app.put("/api/merchant/policies", async (req, reply) => {
    const input = parse(Policies, req.body, reply);
    if (!input) return;
    return run(req, (tx) => config.setPolicies(tx, input));
  });

  app.get("/api/merchant/web-chat", async (req): Promise<WebChatInfo> => {
    const { webChatSlug, chatEnabled } = await run(req, config.getBusiness);
    const version = await run(req, async (tx) => logo.logoVersion(tx, (await currentLocation(tx)).id));
    const base = opts.chatPublicURL?.replace(/\/+$/, "");
    return {
      slug: webChatSlug,
      enabled: chatEnabled,
      publicUrl: base && webChatSlug ? `${base}/${webChatSlug}` : null,
      embedScriptUrl: base ? `${base}/embed.js` : null,
      logoUrl: webChatSlug && version ? logo.logoUrl(webChatSlug, version) : null,
    };
  });

  // logo del chat: la imagen tal cual en el cuerpo (PNG, JPEG o WebP, hasta 256 KB)
  app.addContentTypeParser(
    ["image/png", "image/jpeg", "image/webp"],
    { parseAs: "buffer", bodyLimit: logo.MAX_LOGO_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.put("/api/merchant/web-chat/logo", async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) {
      return reply.code(415).send({ error: "unsupported_media_type", reason: "logo_invalid", message: "El logo debe ser PNG, JPEG o WebP" });
    }
    const body = req.body;
    await run(req, (tx) => logo.setLogo(tx, body, clock()));
    return run(req, async (tx) => {
      const business = await config.getBusiness(tx);
      const version = await logo.logoVersion(tx, (await currentLocation(tx)).id);
      return { logoUrl: business.webChatSlug && version ? logo.logoUrl(business.webChatSlug, version) : null };
    });
  });

  app.delete("/api/merchant/web-chat/logo", async (req, reply) => {
    await run(req, logo.deleteLogo);
    return reply.code(204).send();
  });

  // ---------- agenda y reservas (también el staff) ----------
  const staffWrite = { config: { staffCanWrite: true } };

  /** El sitio de una acción del equipo: el indicado o el elegido en la consola (404 si no es del negocio). */
  const staffContext = async (req: FastifyRequest, locationId?: string): Promise<StaffContext> => ({
    tenantId: req.merchant.tenantId,
    locationId: (await run(req, currentLocation, locationId)).id,
    userId: req.merchantUserId,
  });

  /** Respuesta de una acción: la reserva como la ve la consola, y aviso por email al cliente. */
  const answer = async (req: FastifyRequest, reply: FastifyReply, result: StaffActionResult, notice: BookingNoticeKind | null) => {
    if (!result.ok) return failure(reply, result.reason);
    const booking = await run(req, (tx) => read.getBooking(tx, result.booking.id));
    if (notice && opts.email) {
      const currency = result.booking.currency as CurrencyCode;
      const message = bookingNoticeEmail(notice, result.notice, {
        serviceName: booking.service.name,
        date: booking.date,
        time: booking.time,
        staffName: booking.staff?.name,
        partySize: booking.partySize,
        // alojamiento: salida, noches y total, tal como los calculó el servidor al reservar
        ...(booking.endDate
          ? {
              endDate: booking.endDate,
              endTime: booking.endTime,
              nights: booking.nights ?? undefined,
              guests: booking.partySize,
              pricePerNight: result.booking.unitPrice != null ? formatMoney(result.booking.unitPrice, currency) : null,
              total: booking.totalPrice != null ? formatMoney(booking.totalPrice, currency) : null,
            }
          : {}),
      });
      // si el correo falla, la reserva ya quedó hecha: solo se registra
      if (message) await opts.email.send(message).catch((err) => req.log.warn({ err }, "no se pudo avisar al cliente"));
    }
    const created = req.method === "POST" && /\/(bookings|stays)$/.test(req.url.split("?")[0]);
    return reply.code(notice === "confirmed" && created ? 201 : 200).send(booking);
  };

  app.get("/api/merchant/agenda", async (req, reply) => {
    const q = parse(AgendaQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => read.dayAgenda(tx, q.date, clock(), q.locationId ?? null));
  });

  /** Las reservas por hora no existen en alojamiento (ni las estadías fuera de él): 409 claro, no un error del motor. */
  const requireStayModel = async (req: FastifyRequest, reply: FastifyReply, stay: boolean): Promise<boolean> => {
    if (((await run(req, config.businessBookingModel)) === "stay") === stay) return true;
    reply.code(409).send({
      error: "conflict",
      reason: "wrong_booking_model",
      message: stay ? "Este negocio no reserva por noches" : "Este negocio reserva por noches: usa las estadías",
    });
    return false;
  };

  app.get("/api/merchant/availability", async (req, reply) => {
    const q = parse(StaffAvailabilityQuery, req.query, reply);
    if (!q) return;
    if (!(await requireStayModel(req, reply, false))) return;
    // al mover una reserva, las horas libres son las de su sitio
    const locationId = q.locationId ?? (q.bookingId ? (await run(req, (tx) => read.getBooking(tx, q.bookingId!))).location.id : undefined);
    return bookings.staffAvailability(await staffContext(req, locationId), {
      serviceId: q.serviceId,
      date: q.date,
      staffId: q.staffId,
      excludeBookingId: q.bookingId,
      partySize: q.partySize,
    });
  });

  app.get("/api/merchant/customers", async (req, reply) => {
    const q = parse(CustomerSearchQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => read.searchCustomers(tx, q.q));
  });

  app.post("/api/merchant/bookings", staffWrite, async (req, reply) => {
    const input = parse(ManualBookingCreate, req.body, reply);
    if (!input) return;
    if (!(await requireStayModel(req, reply, false))) return;
    return answer(req, reply, await bookings.staffCreateBooking(await staffContext(req, input.locationId), input), "confirmed");
  });

  // ---------- alojamiento: disponibilidad, estadías y calendario ----------
  app.get("/api/merchant/stay-availability", async (req, reply) => {
    const q = parse(StayAvailabilityQuery, req.query, reply);
    if (!q) return;
    if (!(await requireStayModel(req, reply, true))) return;
    // al mover una estadía, las noches libres son las de su sitio
    const locationId = q.locationId ?? (q.bookingId ? (await run(req, (tx) => read.getBooking(tx, q.bookingId!))).location.id : undefined);
    const r = await bookings.staffStayAvailability(await staffContext(req, locationId), {
      serviceId: q.serviceId,
      checkIn: q.checkIn,
      checkOut: q.checkOut,
      guests: q.guests,
      roomId: q.roomId,
      excludeBookingId: q.bookingId,
    });
    return {
      rooms: r.rooms.map((x) => ({ id: x.roomId, name: x.name, capacityMax: x.capacity })),
      nights: r.nights,
      unitPrice: r.pricePerNight,
      totalPrice: r.totalPrice,
      currency: r.currency,
      checkInTime: r.checkInTime,
      checkOutTime: r.checkOutTime,
      ...(r.reason ? { reason: r.reason } : {}),
      alternatives: r.alternatives,
    };
  });

  app.get("/api/merchant/stays/calendar", async (req, reply) => {
    const q = parse(StaysCalendarQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => read.staysCalendar(tx, q, clock()));
  });

  app.post("/api/merchant/stays", staffWrite, async (req, reply) => {
    const input = parse(StayBookingCreate, req.body, reply);
    if (!input) return;
    if (!(await requireStayModel(req, reply, true))) return;
    return answer(req, reply, await bookings.staffCreateStay(await staffContext(req, input.locationId), input), "confirmed");
  });

  app.post("/api/merchant/stays/:id/reschedule", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Reserva no encontrada");
    const input = parse(StayReschedule, req.body, reply);
    if (!input) return;
    if (!(await requireStayModel(req, reply, true))) return;
    return answer(req, reply, await bookings.staffRescheduleStay(await staffContext(req), params.data.id, input), "rescheduled");
  });

  app.post("/api/merchant/bookings/:id/confirm", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Reserva no encontrada");
    return answer(req, reply, await bookings.staffConfirm(await staffContext(req), params.data.id), "confirmed");
  });

  app.post("/api/merchant/bookings/:id/reschedule", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Reserva no encontrada");
    const input = parse(StaffReschedule, req.body, reply);
    if (!input) return;
    if (!(await requireStayModel(req, reply, false))) return;
    return answer(req, reply, await bookings.staffReschedule(await staffContext(req), params.data.id, input), "rescheduled");
  });

  app.post("/api/merchant/bookings/:id/cancel", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Reserva no encontrada");
    const input = parse(StaffCancel, req.body, reply);
    if (!input) return;
    return answer(req, reply, await bookings.staffCancel(await staffContext(req), params.data.id, input.reason), "cancelled");
  });

  app.post("/api/merchant/bookings/:id/status", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Reserva no encontrada");
    const input = parse(StaffStatus, req.body, reply);
    if (!input) return;
    return answer(req, reply, await bookings.staffSetStatus(await staffContext(req), params.data.id, input.status), null);
  });

  // ---------- lectura ----------
  app.get("/api/merchant/bookings", async (req, reply) => {
    const q = parse(BookingsQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => read.listBookings(tx, q));
  });

  app.get("/api/merchant/conversations", async (req, reply) => {
    const q = parse(ConversationsQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => read.listConversations(tx, q));
  });

  app.get("/api/merchant/conversations/:id", async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Conversación no encontrada");
    return run(req, (tx) => read.getConversationDetail(tx, params.data.id));
  });

  // ---------- métricas ----------
  app.get("/api/merchant/metrics", async (req, reply) => {
    const q = parse(MetricsQuery, req.query, reply);
    if (!q) return;
    return run(req, (tx) => getMetrics(tx, q));
  });

  // ---------- bandeja de paso a humano (también el staff) ----------
  app.get("/api/merchant/handoff/count", (req) => run(req, inbox.handoffCount));

  app.post("/api/merchant/conversations/:id/reply", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Conversación no encontrada");
    const input = parse(StaffReply, req.body, reply);
    if (!input) return;
    const conversationId = params.data.id;
    await inbox.staffReply(
      opts.db,
      req.merchant.tenantId,
      { conversationId, userId: req.merchantUserId, text: input.text, now: clock() },
      opts.channels,
      { locationId: chosenLocation(req) },
      { log: req.log },
    );
    return run(req, (tx) => read.getConversationDetail(tx, conversationId));
  });

  app.post("/api/merchant/conversations/:id/take", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Conversación no encontrada");
    const conversationId = params.data.id;
    await run(req, (tx) => inbox.takeConversation(tx, { conversationId, userId: req.merchantUserId, now: clock() }));
    return run(req, (tx) => read.getConversationDetail(tx, conversationId));
  });

  app.post("/api/merchant/conversations/:id/release", staffWrite, async (req, reply) => {
    const params = IdParam.safeParse(req.params);
    if (!params.success) return notFound(reply, "Conversación no encontrada");
    const conversationId = params.data.id;
    await run(req, (tx) => inbox.releaseConversation(tx, { conversationId, now: clock() }));
    return run(req, (tx) => read.getConversationDetail(tx, conversationId));
  });

  // ---------- base de conocimiento ----------
  app.register(async (scope) => knowledgeRoutes(scope, { knowledge, background, guard }));

  // ---------- Google Calendar ----------
  app.register(async (scope) =>
    googleRoutes(scope, {
      google: opts.google,
      consoleURL: (opts.consoleURL ?? opts.trustedOrigins[0] ?? "").replace(/\/+$/, ""),
      trustedOrigins: opts.trustedOrigins,
      background,
      guard,
      identify: (req) => resolveIdentity(opts, req.headers),
      clock,
    }),
  );

  // ---------- Instagram (conexión por sitio) ----------
  app.register(async (scope) =>
    instagramConnectRoutes(scope, {
      instagram: opts.instagramConnect,
      consoleURL: (opts.consoleURL ?? opts.trustedOrigins[0] ?? "").replace(/\/+$/, ""),
      trustedOrigins: opts.trustedOrigins,
      guard,
      identify: (req) => resolveIdentity(opts, req.headers),
    }),
  );

  // ---------- Messenger (conexión por sitio) ----------
  app.register(async (scope) =>
    messengerConnectRoutes(scope, {
      messenger: opts.messengerConnect,
      consoleURL: (opts.consoleURL ?? opts.trustedOrigins[0] ?? "").replace(/\/+$/, ""),
      guard,
      identify: (req) => resolveIdentity(opts, req.headers),
    }),
  );

  // ---------- WhatsApp por sitio (cuenta propia) ----------
  app.register(async (scope) =>
    whatsappConnectRoutes(scope, {
      whatsapp: opts.whatsappConnect,
      consoleURL: (opts.consoleURL ?? opts.trustedOrigins[0] ?? "").replace(/\/+$/, ""),
      guard,
      clock,
    }),
  );

  // ---------- recordatorios de citas por correo ----------
  app.register(async (scope) => emailReminderRoutes(scope, { reminders: emailReminders, guard }));

  // ---------- menú y pedidos ----------
  app.register(async (scope) =>
    ordersRoutes(scope, {
      orders,
      scope: (req) => ({ tenantId: req.merchant.tenantId, locationId: chosenLocation(req) }),
      staff: (req) => staffContext(req),
    }),
  );

  // ---------- inventario de vehículos ----------
  app.register(async (scope) => vehiclesRoutes(scope, { vehicles, guard }));

  // ---------- errores ----------
  app.setErrorHandler((err, req, reply) => {
    if (knowledgeErrorReply(err, req, reply)) return;
    if (googleErrorReply(err, reply)) return;
    if (err instanceof MerchantError) {
      const status = { not_found: 404, conflict: 409, unprocessable: 422, bad_gateway: 502 }[err.code];
      return reply
        .code(status)
        .send({ error: err.code, reason: err.reason, message: err.message, ...(err.details ? { details: err.details } : {}) });
    }
    if (err instanceof BookingError) {
      // fecha u hora mal formadas, servicio que no es de este negocio
      const reason: ErrorReason = err.code === "service_not_found" ? "service_not_found" : "not_found";
      if (err.code === "invalid_input") {
        return reply.code(400).send({ error: "invalid_input", message: err.message });
      }
      return reply.code(404).send({ error: "not_found", reason, message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413 && req.url.startsWith("/api/merchant/vehicles/import")) {
      return reply.code(413).send({ error: "too_large", reason: "csv_too_large", message: "El archivo CSV es demasiado grande" });
    }
    if (status === 413) {
      return reply.code(413).send({ error: "too_large", reason: "logo_too_large", message: "El archivo puede pesar hasta 256 KB" });
    }
    if (status === 415) {
      return reply.code(415).send({ error: "unsupported_media_type", reason: "logo_invalid", message: "Formato no admitido" });
    }
    if (status === 400) {
      return reply.code(400).send({ error: "invalid_request", message: (err as Error).message });
    }
    req.log.error({ err }, "error en la consola del merchant");
    return reply.code(500).send({ error: "internal", message: "Algo falló. Intenta de nuevo." });
  });
}

export { parse } from "./validate.js";

/** Motivo de una acción de reserva que no se pudo hacer → código HTTP y motivo para la consola. */
function failure(reply: FastifyReply, reason: StaffActionFailure) {
  const map: Record<StaffActionFailure, [number, ErrorReason, string]> = {
    not_found: [404, "not_found", "Reserva no encontrada"],
    not_allowed: [409, "booking_not_allowed", "La reserva ya no admite ese cambio"],
    slot_unavailable: [409, "slot_unavailable", "Ese horario no está disponible"],
    slot_taken: [409, "slot_taken", "Ese horario se acaba de ocupar"],
    external_busy: [409, "external_busy", "Ese horario está ocupado en el calendario externo"],
    in_past: [422, "in_past", "El horario ya pasó"],
    staff_not_found: [422, "staff_not_found", "Ese profesional no hace este servicio"],
    invalid_customer: [422, "invalid_customer", "Indica el nombre y un teléfono o email válidos"],
    min_nights: [422, "min_nights", "La estadía es más corta que el mínimo de noches de esta habitación"],
    max_nights: [422, "max_nights", "La estadía supera el máximo de noches de esta habitación"],
    invalid_dates: [422, "invalid_dates", "Las fechas de entrada y salida no son válidas"],
    outside_booking_window: [422, "outside_booking_window", "Las fechas están fuera del plazo para reservar"],
    party_too_large: [422, "party_too_large", "Los huéspedes no caben en la habitación"],
    closed: [409, "closed", "El alojamiento está cerrado en esas fechas"],
  };
  const [status, r, message] = map[reason];
  const error = status === 404 ? "not_found" : status === 409 ? "conflict" : "unprocessable";
  return reply.code(status).send({ error, reason: r, message });
}

export function notFound(reply: FastifyReply, message: string) {
  return reply.code(404).send({ error: "not_found", message });
}
