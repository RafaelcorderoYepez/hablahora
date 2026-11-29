import { randomBytes } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BookingService,
  GraphWhatsAppSender,
  WhatsAppConnectionService,
  WhatsAppGraphClient,
  WhatsAppReminderError,
  WhatsAppReminderService,
  buildTemplateParams,
  nextAllowedSend,
  sanitizeParam,
  whatsappRemindersDue,
  type StaffContext,
} from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Recordatorios y avisos por plantilla: el reconciliador sobre reservas reales de la base (Salón Demo, Nueva York), con una
 * Graph API falsa. Las reservas se arman por SQL (con sus eventos) para controlar el momento de cada cosa.
 */

const KEY = randomBytes(32).toString("base64");
const NY = "America/New_York";
const PHONE_ID = "222222222222";
const WABA = "900000000000002";
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();
const hours = (n: number) => n * 3600_000;

let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let svc: WhatsAppReminderService;
let now: Date;
let logs: string[];

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const run = (at: Date = now) => svc.reconcile(IDS.tenantB, IDS.locB, at);
const reminders = (event?: string) => q("SELECT * FROM booking_reminders" + (event ? " WHERE event = $1" : "") + " ORDER BY created_at, id", event ? [event] : []);

async function customer(o: { phone?: string | null; name?: string | null; optin?: Date | null; optout?: Date | null; source?: string } = {}): Promise<string> {
  const phone = o.phone === undefined ? "+13055550002" : o.phone;
  const optin = o.optin === undefined ? new Date(now.getTime() - hours(48)) : o.optin;
  const [{ id }] = await q(
    `INSERT INTO customers (tenant_id, phone_e164, email, name, verified_via, whatsapp_optin_at, whatsapp_optin_source, whatsapp_optout_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [IDS.tenantB, phone, phone ? null : "sin.telefono@test.cl", o.name === undefined ? "Pedro Pérez" : o.name, phone ? "whatsapp" : null, optin, optin ? (o.source ?? "whatsapp_chat") : null, o.optout ?? null],
  );
  return id;
}

async function booking(o: {
  startsAt: Date;
  status?: string;
  customerId?: string;
  createdAt?: Date;
  events?: { event: string; at?: Date }[];
  guestName?: string | null;
}): Promise<string> {
  // el cliente de siempre (+1 305 555 0002) se reutiliza: el teléfono verificado es único por negocio
  const customerId = o.customerId ?? (await q("SELECT id FROM customers WHERE phone_e164 = '+13055550002'"))[0]?.id ?? (await customer());
  const created = o.createdAt ?? new Date(now.getTime() - hours(72));
  const [{ id }] = await q(
    `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source, created_at, guest_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'staff', $8, $9) RETURNING id`,
    [IDS.tenantB, IDS.locB, IDS.corte, customerId, o.startsAt, new Date(o.startsAt.getTime() + 45 * 60_000), o.status ?? "confirmed", created, o.guestName ?? null],
  );
  // por omisión, una reserva firme se confirmó cuando se creó (hace mucho: no dispara avisos de confirmación)
  for (const e of o.events ?? [{ event: "confirmed", at: created }]) {
    await q("INSERT INTO booking_events (tenant_id, booking_id, event, actor, created_at) VALUES ($1, $2, $3, 'staff', $4)", [IDS.tenantB, id, e.event, e.at ?? created]);
  }
  return id;
}

/** Enciende un evento con su plantilla ya aprobada en Meta y comprobada. */
async function enable(event: "booking_reminder" | "booking_confirmed" | "booking_cancelled", o: { name?: string; language?: string; hoursBefore?: number; approved?: boolean } = {}) {
  const name = o.name ?? `${event}_v1`;
  const language = o.language ?? "es";
  await svc.saveSettings(IDS.tenantB, IDS.locB, event, { templateName: name, language, enabled: true, hoursBefore: o.hoursBefore });
  if (o.approved !== false) {
    graph.addTemplate(WABA, name, language, "APPROVED");
    await svc.checkTemplates(IDS.tenantB, IDS.locB);
  }
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin);
});
afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("TRUNCATE whatsapp_template_settings, booking_reminders, channel_connections CASCADE");
  await admin.query("UPDATE locations SET timezone = $2, public_name = NULL WHERE id = $1", [IDS.locB, NY]);
  now = ny("2026-10-12", "12:00"); // lunes, mediodía en Nueva York
  logs = [];
  graph = new FakeWhatsAppGraph();
  const num = graph.add(PHONE_ID, { waba: WABA, name: "Salón Demo" });
  const client = new WhatsAppGraphClient({ fetchImpl: graph.fetch });
  const conn = new WhatsAppConnectionService({ db: app, key: KEY, graph: client, clock: () => now });
  await conn.connect(IDS.tenantB, IDS.locB, { phoneNumberId: PHONE_ID, wabaId: WABA, accessToken: num.token, appSecret: "app-secret-negocio-B-0123456789" });
  const sender = new GraphWhatsAppSender({
    graphVersion: "v23.0",
    fetchImpl: graph.fetch,
    accessToken: async () => {
      throw new Error("sin token");
    },
  });
  const log = { info: (...a: unknown[]) => logs.push(a.join(" ")), warn: (...a: unknown[]) => logs.push(a.join(" ")), error: (...a: unknown[]) => logs.push(a.join(" ")) };
  svc = new WhatsAppReminderService({ db: app, key: KEY, sender, graph: client, clock: () => now, log });
});

describe("ajustes de plantillas", () => {
  it("devuelve los tres eventos sin configurar y guarda con validación", async () => {
    const all = await svc.settings(IDS.tenantB, IDS.locB);
    expect(all.map((s) => [s.event, s.configured, s.enabled])).toEqual([
      ["booking_reminder", false, false],
      ["booking_confirmed", false, false],
      ["booking_cancelled", false, false],
    ]);
    const s = await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "recordatorio_v1", language: "es_CL", hoursBefore: 48, enabled: true });
    expect(s).toMatchObject({ configured: true, templateName: "recordatorio_v1", language: "es_CL", hoursBefore: 48, enabled: true, status: "unchecked" });
    // las horas solo valen en el recordatorio
    const c = await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_confirmed", { templateName: "confirmada_v1", hoursBefore: 99 });
    expect(c.hoursBefore).toBe(24);
  });

  it("rechaza nombres, idiomas y horas inválidos, y activar sin conexión propia", async () => {
    const bad = (input: Parameters<WhatsAppReminderService["saveSettings"]>[3]) => svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", input);
    for (const input of [{ templateName: "Con Mayúsculas" }, { templateName: "" }, { templateName: "x".repeat(256) }, { templateName: "ok", language: "ES" }, { templateName: "ok", language: "es-CL" }, { templateName: "ok", hoursBefore: 0 }, { templateName: "ok", hoursBefore: 169 }, { templateName: "ok", hoursBefore: 1.5 }]) {
      await expect(bad(input)).rejects.toMatchObject({ reason: "invalid_input" });
    }
    await expect(svc.saveSettings(IDS.tenantA, IDS.locA, "booking_reminder", { templateName: "ok", enabled: true })).rejects.toBeInstanceOf(WhatsAppReminderError);
    await expect(svc.saveSettings(IDS.tenantB, IDS.locA, "booking_reminder", { templateName: "ok" })).rejects.toMatchObject({ reason: "location_not_found" });
    await admin.query("DELETE FROM channel_connections");
    await expect(bad({ templateName: "ok", enabled: true })).rejects.toMatchObject({ reason: "no_connection" });
    // sin conexión se puede guardar apagado
    await expect(bad({ templateName: "ok" })).resolves.toMatchObject({ enabled: false });
  });

  it("cambiar el nombre o el idioma devuelve el estado a sin comprobar", async () => {
    await enable("booking_reminder");
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0].status).toBe("approved");
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { hoursBefore: 12 });
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0]).toMatchObject({ status: "approved", hoursBefore: 12 });
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "otra_v2" });
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0]).toMatchObject({ status: "unchecked", statusCheckedAt: null });
  });
});

describe("comprobación de plantillas", () => {
  it("traduce el estado de Meta y distingue idioma y nombre", async () => {
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { templateName: "rec_v1", language: "es" });
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_confirmed", { templateName: "conf_v1", language: "es" });
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_cancelled", { templateName: "canc_v1", language: "es_CL" });
    graph.addTemplate(WABA, "rec_v1", "es", "PENDING");
    graph.addTemplate(WABA, "conf_v1", "en", "APPROVED"); // hay otro idioma, no este
    graph.addTemplate(WABA, "canc_v1", "es_CL", "REJECTED");
    const res = await svc.checkTemplates(IDS.tenantB, IDS.locB);
    expect(res.map((s) => s.status)).toEqual(["pending", "not_found", "rejected"]);
    graph.addTemplate(WABA, "rec_v1", "es", "APPROVED");
    graph.addTemplate(WABA, "conf_v1", "es", "PAUSED");
    expect((await svc.checkTemplates(IDS.tenantB, IDS.locB)).map((s) => s.status).slice(0, 2)).toEqual(["approved", "paused"]);
    // la consulta lleva el token de la conexión y pide los campos necesarios
    const call = graph.stepCalls("templates").at(-1)!;
    expect(call.auth).toBe(graph.numbers.get(PHONE_ID)!.token);
    expect(call.query.fields).toBe("name,status,language,category");
  });

  it("un fallo de Meta deja el evento en error sin guardar su texto", async () => {
    await enable("booking_reminder");
    graph.fail("templates", 500, { error: { code: 2, message: "texto de Meta que no se guarda" } });
    const res = await svc.checkTemplates(IDS.tenantB, IDS.locB);
    expect(res[0].status).toBe("error");
    expect(JSON.stringify(await q("SELECT * FROM whatsapp_template_settings"))).not.toContain("texto de Meta");
    graph.failures.clear();
    graph.fail("templates", 401, { error: { code: 190 } });
    expect((await svc.checkTemplates(IDS.tenantB, IDS.locB))[0].status).toBe("error");
  });
});

describe("recordatorio", () => {
  it("se envía cuando falta menos que las horas de anticipación, con los cinco parámetros en orden", async () => {
    await enable("booking_reminder");
    const id = await booking({ startsAt: ny("2026-10-13", "08:30"), guestName: "María José Soto" }); // en 20,5 h
    const r = await run();
    expect(r).toMatchObject({ created: 1, sent: 1 });
    const [row] = await reminders();
    expect(row).toMatchObject({ booking_id: id, event: "booking_reminder", state: "sent", attempts: 1 });
    expect(row.wamid).toBe("wamid.out.1");
    const [sent] = graph.templateSends;
    expect(sent.phoneNumberId).toBe(PHONE_ID);
    expect(sent.auth).toBe(graph.numbers.get(PHONE_ID)!.token);
    expect(sent.body).toMatchObject({
      messaging_product: "whatsapp",
      to: "13055550002", // E.164 sin "+"
      type: "template",
      template: { name: "booking_reminder_v1", language: { code: "es" }, components: [{ type: "body", parameters: [{ type: "text", text: "María" }, { type: "text", text: "Corte de pelo" }, { type: "text", text: "martes 13 de octubre" }, { type: "text", text: "08:30" }, { type: "text", text: "Brickell" }] }] },
    });
  });

  it("en inglés usa la fecha en inglés y el nombre en inglés del servicio; el sitio usa su nombre público", async () => {
    await admin.query("UPDATE services SET name_en = 'Haircut' WHERE id = $1", [IDS.corte]);
    await admin.query("UPDATE locations SET public_name = 'Salón Brickell' WHERE id = $1", [IDS.locB]);
    await enable("booking_reminder", { language: "en_US" });
    await booking({ startsAt: ny("2026-10-13", "11:05") });
    await run();
    const p = graph.templateSends[0].body.template.components[0].parameters.map((x: any) => x.text);
    expect(p).toEqual(["Pedro", "Haircut", "Tuesday, October 13", "11:05", "Salón Brickell"]);
    expect(graph.templateSends[0].body.template.language.code).toBe("en_US");
  });

  it("no es el momento todavía (más lejos que las horas de anticipación) ni queda muy poco (menos de 30 minutos)", async () => {
    await enable("booking_reminder", { hoursBefore: 24 });
    await booking({ startsAt: new Date(now.getTime() + hours(30)) });
    await booking({ startsAt: new Date(now.getTime() + 20 * 60_000) });
    expect(await run()).toMatchObject({ created: 0, sent: 0 });
    expect(await reminders()).toHaveLength(0);
    // pasadas seis horas, la primera ya entra en la ventana
    const later = new Date(now.getTime() + hours(7));
    expect(await run(later)).toMatchObject({ created: 1, sent: 1 });
  });

  it("solo reservas firmes: ni pendientes, ni canceladas, ni de otro sitio", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)), status: "pending", events: [{ event: "requested" }] });
    await booking({ startsAt: new Date(now.getTime() + hours(6)), status: "cancelled" });
    await booking({ startsAt: new Date(now.getTime() + hours(7)), status: "hold" });
    expect(await run()).toMatchObject({ created: 0, sent: 0 });
  });

  it("no se duplica: dos pasadas seguidas y dos a la vez envían una sola vez", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(10)) });
    await run();
    await run();
    expect(graph.templateSends).toHaveLength(1);
    await booking({ startsAt: new Date(now.getTime() + hours(11)) });
    await Promise.all([run(), run(), run()]);
    expect(graph.templateSends).toHaveLength(2);
    expect(await reminders()).toHaveLength(2);
  });

  it("quien reservó dentro de la ventana ya recibió la confirmación: el recordatorio se omite", async () => {
    await enable("booking_reminder");
    const startsAt = new Date(now.getTime() + hours(10));
    await booking({ startsAt, createdAt: new Date(now.getTime() - hours(1)) });
    const r = await run();
    expect(r).toMatchObject({ created: 1, sent: 0 });
    expect((await reminders())[0]).toMatchObject({ state: "skipped", skip_reason: "booked_inside_window" });
    expect(graph.templateSends).toHaveLength(0);
  });

  it("una reserva movida a una hora más lejana espera su nueva hora; una cancelada o pasada se anula al enviar", async () => {
    await enable("booking_reminder");
    // las 22:00 locales son horas de descanso: la fila queda esperando
    now = ny("2026-10-12", "22:00");
    const moved = await booking({ startsAt: ny("2026-10-13", "15:00") });
    const cancelled = await booking({ startsAt: ny("2026-10-13", "16:00") });
    const past = await booking({ startsAt: ny("2026-10-13", "17:00") });
    await run();
    expect((await reminders()).every((r) => r.state === "pending" && r.skip_reason === "quiet_hours")).toBe(true);
    await admin.query("UPDATE bookings SET starts_at = $2::timestamptz, ends_at = $2::timestamptz + interval '45 minutes' WHERE id = $1", [moved, ny("2026-10-16", "10:00")]);
    await admin.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [cancelled]);
    await admin.query("UPDATE bookings SET starts_at = $2::timestamptz, ends_at = $2::timestamptz + interval '45 minutes' WHERE id = $1", [past, ny("2026-10-13", "08:10")]);
    const r = await run(ny("2026-10-13", "08:00"));
    expect(r).toMatchObject({ sent: 0, cancelled: 2, deferred: 1 });
    const byId = Object.fromEntries((await reminders()).map((x) => [x.booking_id, x]));
    expect(byId[cancelled]).toMatchObject({ state: "cancelled", skip_reason: "booking_not_confirmed" });
    expect(byId[past]).toMatchObject({ state: "cancelled", skip_reason: "too_late" });
    expect(byId[moved].state).toBe("pending");
    expect(byId[moved].next_attempt_at.getTime()).toBe(ny("2026-10-16", "10:00").getTime() - hours(24));
    expect(graph.templateSends).toHaveLength(0);
  });
});

describe("confirmación y cancelación", () => {
  it("la confirmación sale al confirmarse (evento reciente) y no para confirmaciones viejas", async () => {
    await enable("booking_confirmed");
    const fresh = await booking({ startsAt: ny("2026-10-14", "10:00"), events: [{ event: "confirmed", at: new Date(now.getTime() - 10 * 60_000) }] });
    await booking({ startsAt: ny("2026-10-14", "11:00"), events: [{ event: "confirmed", at: new Date(now.getTime() - hours(5)) }] });
    await booking({ startsAt: ny("2026-10-11", "11:00"), events: [{ event: "confirmed", at: new Date(now.getTime() - 60_000) }] }); // ya pasó
    expect(await run()).toMatchObject({ created: 1, sent: 1 });
    expect((await reminders())[0]).toMatchObject({ booking_id: fresh, event: "booking_confirmed", state: "sent" });
    expect(graph.templateSends[0].body.template.name).toBe("booking_confirmed_v1");
  });

  it("una reserva movida (rescheduled_from) también avisa su nueva hora", async () => {
    await enable("booking_confirmed");
    await booking({ startsAt: ny("2026-10-14", "10:00"), events: [{ event: "rescheduled_from", at: new Date(now.getTime() - 60_000) }] });
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("la cancelación solo avisa de lo que el cliente conocía", async () => {
    await enable("booking_cancelled");
    const at = new Date(now.getTime() - 10 * 60_000);
    // firme y cancelada hace poco: avisa
    const firm = await booking({ startsAt: ny("2026-10-14", "10:00"), status: "cancelled", events: [{ event: "confirmed", at: new Date(now.getTime() - hours(30)) }, { event: "cancelled", at }] });
    // nunca fue firme (pendiente que se canceló): no avisa
    await booking({ startsAt: ny("2026-10-14", "11:00"), status: "cancelled", events: [{ event: "requested", at: new Date(now.getTime() - hours(30)) }, { event: "cancelled", at }] });
    // movida (cancelada por un cambio de horario): el aviso es el de la nueva reserva
    await booking({ startsAt: ny("2026-10-14", "12:00"), status: "cancelled", events: [{ event: "confirmed", at: new Date(now.getTime() - hours(30)) }, { event: "rescheduled", at }] });
    // cancelada hace mucho: un aviso viejo ya no sirve
    await booking({ startsAt: ny("2026-10-14", "13:00"), status: "cancelled", events: [{ event: "confirmed", at: new Date(now.getTime() - hours(30)) }, { event: "cancelled", at: new Date(now.getTime() - hours(6)) }] });
    expect(await run()).toMatchObject({ created: 1, sent: 1 });
    expect((await reminders())[0]).toMatchObject({ booking_id: firm, event: "booking_cancelled", state: "sent" });
  });

  it("una confirmación pendiente por horas de descanso se anula si la reserva se cancela antes de enviar", async () => {
    await enable("booking_confirmed");
    now = ny("2026-10-12", "23:00");
    const id = await booking({ startsAt: ny("2026-10-14", "10:00"), events: [{ event: "confirmed", at: new Date(now.getTime() - 60_000) }] });
    expect(await run()).toMatchObject({ created: 1, sent: 0, deferred: 1 });
    await admin.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [id]);
    expect(await run(ny("2026-10-13", "08:00"))).toMatchObject({ sent: 0, cancelled: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "cancelled", skip_reason: "booking_not_confirmed" });
  });

  it("con el motor real: el equipo crea, cancela y la cancelación avisa", async () => {
    await enable("booking_confirmed");
    await enable("booking_cancelled", { approved: true });
    const bookings = new BookingService(app, () => now);
    const staff: StaffContext = { tenantId: IDS.tenantB, locationId: IDS.locB, userId: "u1" };
    const created = await bookings.staffCreateBooking(staff, { serviceId: IDS.corte, date: "2026-10-13", time: "13:00", customer: { name: "Rosa", phone: "+13055550009" } });
    expect(created.ok).toBe(true);
    const bookingId = (created as { booking: { id: string } }).booking.id;
    // el cliente de la consola no escribió por WhatsApp: sin consentimiento no hay aviso
    await run();
    expect((await reminders())[0]).toMatchObject({ state: "skipped", skip_reason: "no_consent" });
    await q("UPDATE customers SET whatsapp_optin_at = now(), whatsapp_optin_source = 'staff' WHERE phone_e164 = '+13055550009'");
    expect((await bookings.staffCancel(staff, bookingId)).ok).toBe(true);
    // la reserva cancelada ya tiene su fila de confirmación omitida; la cancelación es otro evento y sí sale
    await run();
    const rows = await reminders();
    expect(rows.find((r) => r.event === "booking_cancelled")).toMatchObject({ state: "sent" });
  });
});

describe("revalidación al enviar: consentimiento, teléfono, plantilla y ajuste", () => {
  const due = () => booking({ startsAt: new Date(now.getTime() + hours(5)) });

  it("sin consentimiento, con baja o con una baja de otra ficha del mismo número, no se envía", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)), customerId: await customer({ phone: "+13055550010", optin: null }) });
    await booking({ startsAt: new Date(now.getTime() + hours(6)), customerId: await customer({ phone: "+13055550011", optin: new Date(now.getTime() - hours(48)), optout: new Date(now.getTime() - hours(2)) }) });
    // baja registrada en otra ficha con el mismo teléfono (por ejemplo, una ficha del chat web)
    const c3 = await customer({ phone: "+13055550012", optin: new Date(now.getTime() - hours(48)) });
    await q("INSERT INTO customers (tenant_id, phone_e164, name, whatsapp_optout_at) VALUES ($1, '+13055550012', 'otra', $2)", [IDS.tenantB, new Date(now.getTime() - hours(1))]);
    await booking({ startsAt: new Date(now.getTime() + hours(7)), customerId: c3 });
    const r = await run();
    expect(r).toMatchObject({ created: 3, sent: 0, skipped: 3 });
    expect((await reminders()).map((x) => x.skip_reason)).toEqual(["no_consent", "no_consent", "no_consent"]);
    expect(graph.templateSends).toHaveLength(0);
  });

  it("una baja más antigua que el consentimiento (volvió a aceptar) sí permite el envío", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)), customerId: await customer({ optin: new Date(now.getTime() - hours(1)), optout: new Date(now.getTime() - hours(40)), source: "agent_asked" }) });
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("el consentimiento preguntado por el agente vence a los 60 días (reloj inyectado); el de escribir por WhatsApp no", async () => {
    await enable("booking_reminder");
    const days = (n: number) => new Date(now.getTime() - n * 24 * hours(1));
    await booking({ startsAt: new Date(now.getTime() + hours(5)), customerId: await customer({ phone: "+13055550020", optin: days(59), source: "agent_asked" }) });
    await booking({ startsAt: new Date(now.getTime() + hours(6)), customerId: await customer({ phone: "+13055550021", optin: days(61), source: "agent_asked" }) });
    await booking({ startsAt: new Date(now.getTime() + hours(7)), customerId: await customer({ phone: "+13055550022", optin: days(400), source: "whatsapp_chat" }) });
    expect(await run()).toMatchObject({ created: 3, sent: 2, skipped: 1 });
    const byPhone = Object.fromEntries((await q("SELECT c.phone_e164, r.state, r.skip_reason FROM booking_reminders r JOIN bookings b ON b.id = r.booking_id JOIN customers c ON c.id = b.customer_id")).map((r) => [r.phone_e164, r.state + ":" + (r.skip_reason ?? "")]));
    expect(byPhone).toEqual({ "+13055550020": "sent:", "+13055550021": "skipped:no_consent", "+13055550022": "sent:" });
  });

  it("un negocio suspendido o dado de baja no envía (se vuelve a comprobar al enviar)", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)) });
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantB]);
    try {
      expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
    } finally {
      await q("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantB]);
    }
    expect((await reminders())[0]).toMatchObject({ state: "skipped", skip_reason: "tenant_inactive" });
    expect(graph.templateSends).toHaveLength(0);
  });

  it("teléfono ausente o inválido: se omite sin enviar", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)), customerId: await customer({ phone: null }) });
    await booking({ startsAt: new Date(now.getTime() + hours(6)), customerId: await customer({ phone: "12345" }) });
    expect(await run()).toMatchObject({ skipped: 2, sent: 0 });
    expect((await reminders()).map((x) => x.skip_reason).sort()).toEqual(["invalid_phone", "no_phone"]);
  });

  it("plantilla sin aprobar: la fila espera y se envía cuando Meta la aprueba", async () => {
    await enable("booking_reminder", { approved: false });
    graph.addTemplate(WABA, "booking_reminder_v1", "es", "PENDING");
    await due();
    const r = await run();
    expect(r).toMatchObject({ created: 1, sent: 0, deferred: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "pending", skip_reason: "template_not_approved" });
    // aún no toca volver a mirar: 5 minutos después sigue esperando sin consultar a Meta
    const calls = graph.stepCalls("templates").length;
    await run(new Date(now.getTime() + 5 * 60_000));
    expect(graph.stepCalls("templates").length).toBe(calls);
    // Meta la aprueba: la siguiente pasada (después de 15 minutos) la consulta y envía
    graph.addTemplate(WABA, "booking_reminder_v1", "es", "APPROVED");
    expect(await run(new Date(now.getTime() + 16 * 60_000))).toMatchObject({ sent: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "sent", skip_reason: null });
  });

  it("plantilla rechazada o pausada nunca se envía", async () => {
    await enable("booking_reminder", { approved: false });
    graph.addTemplate(WABA, "booking_reminder_v1", "es", "REJECTED");
    await due();
    expect(await run()).toMatchObject({ sent: 0 });
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0].status).toBe("rejected");
    expect(graph.templateSends).toHaveLength(0);
  });

  it("evento apagado: no se crean filas; apagado después de crearse, se omite", async () => {
    await enable("booking_reminder");
    await due();
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { enabled: false });
    expect(await run()).toMatchObject({ created: 0, sent: 0 });
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { enabled: true });
    // queda esperando por horas de descanso, y se apaga antes de enviar
    now = ny("2026-10-12", "22:30");
    await booking({ startsAt: ny("2026-10-13", "20:00") });
    await run();
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { enabled: false });
    await admin.query("UPDATE booking_reminders SET next_attempt_at = $1", [now]);
    // sin ajustes activos la pasada ni mira las filas
    expect(await run()).toMatchObject({ sent: 0 });
    expect(graph.templateSends).toHaveLength(0);
  });

  it("conexión desconectada: no se envía nada", async () => {
    await enable("booking_reminder");
    await due();
    await admin.query("DELETE FROM channel_connections");
    expect(await run()).toMatchObject({ created: 0, sent: 0 });
  });
});

describe("horario de descanso", () => {
  it("entre las 21:00 y las 08:00 locales espera hasta las 08:00", async () => {
    await enable("booking_confirmed");
    now = ny("2026-10-12", "21:00");
    await booking({ startsAt: ny("2026-10-15", "10:00"), events: [{ event: "confirmed", at: new Date(now.getTime() - 60_000) }] });
    expect(await run()).toMatchObject({ created: 1, sent: 0, deferred: 1 });
    const [row] = await reminders();
    expect(row).toMatchObject({ state: "pending", skip_reason: "quiet_hours" });
    expect(row.next_attempt_at.getTime()).toBe(ny("2026-10-13", "08:00").getTime());
    expect(await run(ny("2026-10-13", "07:59"))).toMatchObject({ sent: 0 });
    expect(await run(ny("2026-10-13", "08:00"))).toMatchObject({ sent: 1 });
  });

  it("la hora de descanso es la del sitio, no la del servidor (Santiago de Chile)", async () => {
    await admin.query("UPDATE locations SET timezone = 'America/Santiago' WHERE id = $1", [IDS.locB]);
    await enable("booking_confirmed");
    // 12:00 en Nueva York (16:00Z) es 13:00 en Santiago: se envía. Las 02:00Z son las 23:00 en Santiago: espera.
    await booking({ startsAt: new Date(now.getTime() + hours(60)), events: [{ event: "confirmed", at: new Date(now.getTime() - 60_000) }] });
    expect(await run()).toMatchObject({ sent: 1 });
    await booking({ startsAt: new Date(now.getTime() + hours(60)), events: [{ event: "confirmed", at: new Date(now.getTime() + hours(10) - 60_000) }] });
    expect(await run(new Date(now.getTime() + hours(10)))).toMatchObject({ sent: 0, deferred: 1 });
  });

  it("nextAllowedSend: bordes y cambio de hora (DST) sin desfases", () => {
    expect(nextAllowedSend(ny("2026-10-12", "08:00"), NY)).toBeNull();
    expect(nextAllowedSend(ny("2026-10-12", "20:59"), NY)).toBeNull();
    expect(nextAllowedSend(ny("2026-10-12", "21:00"), NY)).toEqual(ny("2026-10-13", "08:00"));
    expect(nextAllowedSend(ny("2026-10-12", "03:00"), NY)).toEqual(ny("2026-10-12", "08:00"));
    // Santiago pasa a horario de verano el 6 de septiembre de 2026: las 08:00 siguientes ya están en el horario nuevo
    const scl = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: "America/Santiago" }).toJSDate();
    expect(nextAllowedSend(scl("2026-09-05", "23:30"), "America/Santiago")).toEqual(scl("2026-09-06", "08:00"));
    // Nueva York retrocede la hora el 1 de noviembre de 2026
    expect(nextAllowedSend(ny("2026-10-31", "22:00"), NY)).toEqual(ny("2026-11-01", "08:00"));
    // una zona inválida no rompe: cae a UTC
    expect(() => nextAllowedSend(new Date(), "Nada/Existe")).not.toThrow();
  });
});

describe("parámetros de la plantilla", () => {
  it("saneado: sin saltos de línea, tabulaciones ni controles, espacios colapsados, largo acotado, emoji intacto", () => {
    expect(sanitizeParam("Ana\nMaría\t\tLópez\r\n   x      y", "-")).toBe("Ana María López x y");
    expect(sanitizeParam("\u0000\u0007\u200b hola \u2028 mundo \ufeff", "-")).toBe("hola mundo");
    expect(sanitizeParam("   \n\t ", "cliente")).toBe("cliente");
    expect(sanitizeParam(null, "cliente")).toBe("cliente");
    const long = sanitizeParam("a".repeat(500), "-");
    expect(Array.from(long)).toHaveLength(100);
    const emojis = sanitizeParam("😀".repeat(150), "-");
    expect(Array.from(emojis)).toHaveLength(100);
    expect(emojis).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // ningún emoji partido
    expect(sanitizeParam("Ñandú 🙂 Pérez", "-")).toBe("Ñandú 🙂 Pérez");
    expect(sanitizeParam("a       b", "-")).not.toMatch(/ {2,}/);
  });

  it("buildTemplateParams: primer nombre, servicio, fecha y hora locales, sitio", () => {
    const base = { startsAt: ny("2026-01-12", "09:05"), timezone: NY, site: "Salón\nAurora", service: "Corte\tde pelo" };
    expect(buildTemplateParams({ ...base, name: "  Juan   Carlos Pérez ", language: "es" })).toEqual(["Juan", "Corte de pelo", "lunes 12 de enero", "09:05", "Salón Aurora"]);
    expect(buildTemplateParams({ ...base, name: null, language: "en" })).toEqual(["there", "Corte de pelo", "Monday, January 12", "09:05", "Salón Aurora"]);
    expect(buildTemplateParams({ ...base, name: "x".repeat(300), language: "es_CL" })[0]).toHaveLength(100);
  });

  it("lo que llega a Meta no trae saltos de línea aunque el nombre y el servicio los tengan", async () => {
    await admin.query("UPDATE services SET name = $2 WHERE id = $1", [IDS.corte, "Corte\n\tde   pelo\u0007"]);
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)), customerId: await customer({ name: "Zoe\nLópez" }) });
    await run();
    for (const p of graph.templateSends[0].body.template.components[0].parameters) expect(p.text).not.toMatch(/[\n\r\t\u0000]| {2,}/);
  });
});

describe("errores de envío y reintentos", () => {
  const setup = async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)) });
  };

  it("131026 (no usa WhatsApp): falla sin reintentar", async () => {
    await setup();
    graph.failTimes("send", 1, 400, { error: { code: 131026, message: "texto de Meta" } });
    expect(await run()).toMatchObject({ failed: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "failed", last_error: "recipient_unreachable", attempts: 1 });
    expect(await run(new Date(now.getTime() + hours(1)))).toMatchObject({ sent: 0, failed: 0 });
    expect(graph.calls.filter((c) => c.step === "send")).toHaveLength(1);
    expect(JSON.stringify(await reminders())).not.toContain("texto de Meta");
  });

  it("131047 y 131049: fallan con su motivo fijo", async () => {
    await enable("booking_confirmed");
    for (const [code, reason] of [[131047, "reengagement_required"], [131049, "ecosystem_not_delivered"]] as const) {
      await admin.query("TRUNCATE booking_reminders");
      await booking({ startsAt: new Date(now.getTime() + hours(5)), events: [{ event: "confirmed", at: new Date(now.getTime() - 1000) }] });
      graph.failTimes("send", 1, 400, { error: { code } });
      await run();
      expect((await reminders())[0]).toMatchObject({ state: "failed", last_error: reason });
      await admin.query("DELETE FROM bookings");
    }
  });

  it("132000 y 132001 (plantilla o parámetros): falla y marca la plantilla en error", async () => {
    await setup();
    graph.failTimes("send", 1, 400, { error: { code: 132001 } });
    await run();
    expect((await reminders())[0]).toMatchObject({ state: "failed", last_error: "template_not_found" });
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0].status).toBe("error");
    // con la plantilla en error, las demás filas esperan en vez de seguir fallando
    await booking({ startsAt: new Date(now.getTime() + hours(6)) });
    graph.templates.clear();
    expect(await run(new Date(now.getTime() + 20 * 60_000))).toMatchObject({ sent: 0 });
  });

  it("5xx: reintenta con retroceso y falla tras 5 intentos", async () => {
    await setup();
    graph.failTimes("send", 99, 503, { error: { code: 2 } });
    let t = now.getTime();
    const waits: number[] = [];
    for (let i = 1; i <= 5; i++) {
      await run(new Date(t));
      const [row] = await reminders();
      expect(row.attempts).toBe(i);
      if (i < 5) {
        expect(row).toMatchObject({ state: "pending", last_error: "transient" });
        waits.push(row.next_attempt_at.getTime() - t);
        t = row.next_attempt_at.getTime();
      } else {
        expect(row).toMatchObject({ state: "failed", last_error: "unavailable" });
      }
    }
    expect(waits).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(graph.calls.filter((c) => c.step === "send")).toHaveLength(5);
  });

  it("429 y un fallo de red reintentan; el éxito posterior queda como enviado", async () => {
    await setup();
    graph.failTimes("send", 1, 429, { error: { code: 4 } });
    await run();
    expect((await reminders())[0]).toMatchObject({ state: "pending", attempts: 1 });
    expect(await run(new Date(now.getTime() + 10 * 60_000))).toMatchObject({ sent: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "sent", attempts: 2 });
  });

  it("token rechazado (190): la conexión queda vencida, la fila espera y no se pierde", async () => {
    await setup();
    graph.failTimes("send", 1, 401, { error: { code: 190 } });
    const r = await run();
    expect(r).toMatchObject({ sent: 0, deferred: 1 });
    expect((await reminders())[0]).toMatchObject({ state: "pending", skip_reason: "connection_expired", attempts: 0 });
    expect((await q("SELECT status, last_error FROM channel_connections"))[0].status).toBe("expired");
    // con la conexión caída el sitio sale de la lista del trabajo
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([]);
    // reconectar la deja en 'ok' y el aviso sale
    await admin.query("UPDATE channel_connections SET status = 'ok', last_error = NULL");
    expect(await run(new Date(now.getTime() + 20 * 60_000))).toMatchObject({ sent: 1 });
  });

  it("una fila abandonada en 'sending' pasa a 'unconfirmed' pasados 10 minutos y NO se reenvía (como mucho una vez)", async () => {
    await setup();
    await run();
    await admin.query("UPDATE booking_reminders SET state = 'sending', wamid = NULL, updated_at = $1", [now]);
    graph.sends.length = 0;
    expect(await run(new Date(now.getTime() + 5 * 60_000))).toMatchObject({ sent: 0 });
    expect((await reminders())[0].state).toBe("sending");
    expect(await run(new Date(now.getTime() + 11 * 60_000))).toMatchObject({ sent: 0 });
    expect((await reminders())[0]).toMatchObject({ state: "unconfirmed", last_error: "uncertain" });
    expect(await run(new Date(now.getTime() + 3 * hours(1)))).toMatchObject({ sent: 0 });
    expect(graph.sends).toHaveLength(0);
  });

  describe("envío incierto: nunca se reenvía", () => {
    const withFetch = (fetchImpl: typeof fetch, timeoutMs?: number) => {
      const client = new WhatsAppGraphClient({ fetchImpl: graph.fetch });
      const sender = new GraphWhatsAppSender({ graphVersion: "v23.0", fetchImpl, timeoutMs, accessToken: async () => { throw new Error("sin token"); } });
      svc = new WhatsAppReminderService({ db: app, key: KEY, sender, graph: client, clock: () => now, log: { info: (...a: unknown[]) => logs.push(a.join(" ")), warn: (...a: unknown[]) => logs.push(a.join(" ")), error: (...a: unknown[]) => logs.push(a.join(" ")) } });
    };
    const expectOnce = async () => {
      expect((await reminders())[0]).toMatchObject({ state: "unconfirmed", last_error: "uncertain", attempts: 1 });
      expect(await run(new Date(now.getTime() + 3 * hours(1)))).toMatchObject({ sent: 0 });
      expect(graph.calls.filter((c) => c.step === "send")).toHaveLength(1);
    };

    it("tiempo agotado después de enviar la petición", async () => {
      await setup();
      withFetch(async (input, init) => {
        await graph.fetch(input, init); // Meta lo recibió...
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); // ...pero la respuesta no llegó
      });
      expect(await run()).toMatchObject({ sent: 0, failed: 1 });
      await expectOnce();
    });

    it("200 sin el id del mensaje", async () => {
      await setup();
      withFetch(async (input, init) => {
        await graph.fetch(input, init);
        return new Response(JSON.stringify({ messaging_product: "whatsapp" }), { status: 200 });
      });
      await run();
      await expectOnce();
    });

    it("un fallo seguro de antes de enviar (el nombre no resuelve) sí se reintenta", async () => {
      await setup();
      withFetch(async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
      });
      await run();
      expect((await reminders())[0]).toMatchObject({ state: "pending", last_error: "transient", attempts: 1 });
    });

    it("Meta aceptó pero anotar el resultado falla: queda 'unconfirmed' y el log no trae datos de la fila", async () => {
      await setup();
      await admin.query(`CREATE OR REPLACE FUNCTION test_block_sent() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'sent' THEN RAISE EXCEPTION 'no se puede anotar'; END IF; RETURN NEW; END $$`);
      await admin.query("CREATE TRIGGER test_block_sent BEFORE UPDATE ON booking_reminders FOR EACH ROW EXECUTE FUNCTION test_block_sent()");
      try {
        expect(await run()).toMatchObject({ sent: 0, failed: 1 });
      } finally {
        await admin.query("DROP TRIGGER test_block_sent ON booking_reminders");
        await admin.query("DROP FUNCTION test_block_sent()");
      }
      expect((await reminders())[0]).toMatchObject({ state: "unconfirmed", last_error: "uncertain" });
      expect(graph.templateSends).toHaveLength(1);
      expect(await run(new Date(now.getTime() + 3 * hours(1)))).toMatchObject({ sent: 0 });
      expect(graph.templateSends).toHaveLength(1);
      expect(logs.join("\n")).not.toMatch(/3055550002|Pedro|Failing row|no se puede anotar/);
    });
  });

  it("nunca registra teléfonos ni nombres", async () => {
    await setup();
    graph.failTimes("send", 1, 400, { error: { code: 131026 } });
    await run();
    await enable("booking_confirmed");
    graph.failTimes("send", 1, 503, { error: { code: 2 } });
    await run(new Date(now.getTime() + 1000));
    const text = logs.join("\n");
    expect(text).not.toMatch(/3055550002|Pedro|Pérez/);
  });
});

describe("estados de entrega", () => {
  const send = async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)) });
    await run();
    return (await reminders())[0].wamid as string;
  };
  const st = (wamid: string, status: "sent" | "delivered" | "read" | "failed", errorCode?: number) => ({ phoneNumberId: PHONE_ID, wamid, status, ...(errorCode ? { errorCode } : {}) });
  const state = async () => (await reminders())[0].state;

  it("avanza sent -> delivered -> read y nunca retrocede", async () => {
    const w = await send();
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "sent")])).toBe(0);
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "delivered")])).toBe(1);
    expect(await state()).toBe("delivered");
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "sent"), st(w, "delivered")])).toBe(0);
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "read")])).toBe(1);
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "delivered"), st(w, "sent"), st(w, "failed", 131026)])).toBe(0);
    expect(await state()).toBe("read");
  });

  it("puede saltar de sent a read; failed con código deja un motivo fijo", async () => {
    const w = await send();
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "read")])).toBe(1);
    await admin.query("UPDATE booking_reminders SET state = 'sent'");
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "failed", 131026)])).toBe(1);
    expect((await reminders())[0]).toMatchObject({ state: "failed", last_error: "recipient_unreachable" });
  });

  it("un failed asíncrono por plantilla marca la plantilla en error", async () => {
    const w = await send();
    await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st(w, "failed", 132012)]);
    expect((await svc.settings(IDS.tenantB, IDS.locB))[0].status).toBe("error");
  });

  it("wamid desconocido, número de otra conexión u otro sitio: se ignoran", async () => {
    const w = await send();
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [st("wamid.desconocido", "read")])).toBe(0);
    expect(await svc.applyStatuses(IDS.tenantB, IDS.locB, PHONE_ID, [{ ...st(w, "read"), phoneNumberId: "999" }])).toBe(0);
    expect(await svc.applyStatuses(IDS.tenantA, IDS.locA, PHONE_ID, [st(w, "read")])).toBe(0);
    expect((await reminders())[0].state).toBe("sent");
  });

  it("el webhook global no toca sitios con conexión propia", async () => {
    const w = await send();
    await admin.query("UPDATE locations SET wa_phone_number_id = $2 WHERE id = $1", [IDS.locB, PHONE_ID]);
    expect(await svc.applyStatusesForAccount([st(w, "read")])).toBe(0);
    expect((await reminders())[0].state).toBe("sent");
  });
});

describe("aislamiento y trabajo", () => {
  it("las tablas nuevas tienen RLS forzado: otro negocio no ve nada, ni escribe", async () => {
    await enable("booking_reminder");
    await booking({ startsAt: new Date(now.getTime() + hours(5)) });
    await run();
    expect(await reminders()).toHaveLength(1);
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [IDS.tenantA]);
      expect((await c.query("SELECT * FROM booking_reminders")).rows).toHaveLength(0);
      expect((await c.query("SELECT * FROM whatsapp_template_settings")).rows).toHaveLength(0);
      await expect(c.query("INSERT INTO whatsapp_template_settings (tenant_id, location_id, event, template_name, language) VALUES ($1, $2, 'booking_reminder', 'x', 'es')", [IDS.tenantB, IDS.locB])).rejects.toThrow();
      await c.query("ROLLBACK");
      await c.query("BEGIN");
      expect((await c.query("SELECT * FROM booking_reminders")).rows).toHaveLength(0); // sin tenant fijado
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    // el otro negocio tampoco ve ni cambia los ajustes por el servicio
    expect((await svc.settings(IDS.tenantA, IDS.locB)).every((s) => !s.configured)).toBe(true);
    expect(await svc.recent(IDS.tenantA)).toEqual([]);
    expect(await svc.recent(IDS.tenantB)).toHaveLength(1);
  });

  it("whatsapp_reminders_due devuelve solo ids de sitios con plantillas activas y conexión propia en buen estado", async () => {
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([]);
    await enable("booking_reminder");
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([{ tenantId: IDS.tenantB, locationId: IDS.locB }]);
    const raw = (await app.query("SELECT * FROM whatsapp_reminders_due($1, 10)", [now])).rows;
    expect(Object.keys(raw[0]).sort()).toEqual(["location_id", "tenant_id"]);
    // negocio suspendido, conexión caída o ajuste apagado: fuera
    await admin.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantB]);
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([]);
    await admin.query("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantB]);
    await admin.query("UPDATE channel_connections SET status = 'error'");
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([]);
    await admin.query("UPDATE channel_connections SET status = 'ok'");
    await svc.saveSettings(IDS.tenantB, IDS.locB, "booking_reminder", { enabled: false });
    expect(await whatsappRemindersDue(app, now, 10)).toEqual([]);
    expect(await whatsappRemindersDue(app, now, 0)).toEqual([]);
  });

  it("el reparto es justo: el sitio menos atendido va primero", async () => {
    await enable("booking_reminder");
    await admin.query("UPDATE whatsapp_template_settings SET last_reconciled_at = $1", [new Date(now.getTime() - 1000)]);
    await run();
    expect((await q("SELECT last_reconciled_at FROM whatsapp_template_settings"))[0].last_reconciled_at).toEqual(now);
    // un sitio "atendido en el futuro" no vuelve a salir hasta que ese instante llegue
    expect(await whatsappRemindersDue(app, new Date(now.getTime() - 1000), 10)).toEqual([]);
  });

  it("app_user no puede ejecutar la función como PUBLIC pero sí está concedida a app_user", async () => {
    const { rows } = await admin.query("SELECT has_function_privilege('app_user', 'whatsapp_reminders_due(timestamptz, integer)', 'EXECUTE') AS ok, has_function_privilege('public', 'whatsapp_reminders_due(timestamptz, integer)', 'EXECUTE') AS pub");
    expect(rows[0]).toEqual({ ok: true, pub: false });
  });

  it("acota el lote: con más reservas que el límite, las demás esperan a la siguiente pasada", async () => {
    await enable("booking_reminder");
    for (let i = 0; i < 6; i++) await booking({ startsAt: new Date(now.getTime() + hours(4) + i * 60_000), customerId: await customer({ phone: `+1305555${1000 + i}` }) });
    expect(await svc.reconcile(IDS.tenantB, IDS.locB, now, { limit: 4 })).toMatchObject({ created: 4, sent: 4 });
    expect(await svc.reconcile(IDS.tenantB, IDS.locB, now, { limit: 4 })).toMatchObject({ created: 2, sent: 2 });
    expect(graph.templateSends).toHaveLength(6);
  });
});
