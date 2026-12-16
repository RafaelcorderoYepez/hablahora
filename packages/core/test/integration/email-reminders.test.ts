import { randomBytes } from "node:crypto";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EmailReminderError,
  EmailReminderService,
  MemoryEmailSender,
  WhatsAppConnectionService,
  WhatsAppGraphClient,
  emailRemindersDue,
  reminderEmail,
  type EmailMessage,
  type EmailSender,
} from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { FakeWhatsAppGraph } from "../../../../test/support/fake-whatsapp-graph.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Recordatorios de citas por correo: el reconciliador sobre reservas reales de la base (Salón Demo, Nueva York), con un
 * correo en memoria. Las reservas se arman por SQL (con sus eventos) para controlar el momento de cada cosa.
 */

const KEY = randomBytes(32).toString("base64");
const NY = "America/New_York";
const PHONE_ID = "222222222222";
const WABA = "900000000000002";
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();
const hours = (n: number) => n * 3600_000;

let admin: pg.Pool;
let app: pg.Pool;
let mail: MemoryEmailSender;
let svc: EmailReminderService;
let now: Date;
let logs: string[];

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;
const run = (at: Date = now) => svc.reconcile(IDS.tenantB, IDS.locB, at);
const rows = () => q("SELECT * FROM booking_email_reminders ORDER BY created_at, id");

async function customer(o: { email?: string | null; phone?: string | null; name?: string | null; optin?: boolean } = {}): Promise<string> {
  const email = o.email === undefined ? "pedro@example.com" : o.email;
  const phone = o.phone === undefined ? null : o.phone;
  const optin = o.optin ? new Date(now.getTime() - hours(48)) : null;
  const [{ id }] = await q(
    `INSERT INTO customers (tenant_id, phone_e164, email, name, verified_via, whatsapp_optin_at, whatsapp_optin_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [IDS.tenantB, phone, email, o.name === undefined ? "Pedro Pérez" : o.name, phone ? "whatsapp" : null, optin, optin ? "whatsapp_chat" : null],
  );
  return id;
}

async function booking(o: { startsAt: Date; status?: string; customerId?: string; createdAt?: Date; events?: { event: string; at?: Date }[] }): Promise<string> {
  const customerId = o.customerId ?? (await customer());
  const created = o.createdAt ?? new Date(now.getTime() - hours(72));
  const [{ id }] = await q(
    `INSERT INTO bookings (tenant_id, location_id, service_id, customer_id, starts_at, ends_at, status, source, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'staff', $8) RETURNING id`,
    [IDS.tenantB, IDS.locB, IDS.corte, customerId, o.startsAt, new Date(o.startsAt.getTime() + 45 * 60_000), o.status ?? "confirmed", created],
  );
  for (const e of o.events ?? [{ event: "confirmed", at: created }]) {
    await q("INSERT INTO booking_events (tenant_id, booking_id, event, actor, created_at) VALUES ($1, $2, $3, 'staff', $4)", [IDS.tenantB, id, e.event, e.at ?? created]);
  }
  return id;
}

const enable = (hoursBefore = 24) => svc.saveSettings(IDS.tenantB, IDS.locB, { enabled: true, hoursBefore });

/** Enciende el recordatorio de WhatsApp del sitio (plantilla aprobada, conexión propia `ok`). */
async function whatsappOn() {
  await q(
    `INSERT INTO whatsapp_template_settings (tenant_id, location_id, event, template_name, language, enabled, status)
     VALUES ($1, $2, 'booking_reminder', 'recordatorio_v1', 'es', true, 'approved')`,
    [IDS.tenantB, IDS.locB],
  );
}
const whatsappRow = (bookingId: string, state: string) =>
  q("INSERT INTO booking_reminders (tenant_id, booking_id, location_id, event, state) VALUES ($1, $2, $3, 'booking_reminder', $4)", [IDS.tenantB, bookingId, IDS.locB, state]);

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
  await admin.query("TRUNCATE email_reminder_settings, booking_email_reminders, whatsapp_template_settings, booking_reminders, channel_connections CASCADE");
  await admin.query("UPDATE locations SET timezone = $2, public_name = NULL WHERE id = $1", [IDS.locB, NY]);
  now = ny("2026-10-12", "12:00"); // lunes, mediodía en Nueva York
  logs = [];
  mail = new MemoryEmailSender();
  const log = { info: (...a: unknown[]) => logs.push(a.join(" ")), warn: (...a: unknown[]) => logs.push(a.join(" ")), error: (...a: unknown[]) => logs.push(a.join(" ")) };
  svc = new EmailReminderService({ db: app, email: mail, clock: () => now, log });
});

describe("ajustes", () => {
  it("viene apagado por defecto y guarda con validación", async () => {
    expect(await svc.settings(IDS.tenantB, IDS.locB)).toEqual({ configured: false, enabled: false, hoursBefore: 24 });
    expect(await svc.saveSettings(IDS.tenantB, IDS.locB, { enabled: true, hoursBefore: 48 })).toEqual({ configured: true, enabled: true, hoursBefore: 48 });
    // un cambio parcial conserva el resto
    expect(await svc.saveSettings(IDS.tenantB, IDS.locB, { enabled: false })).toEqual({ configured: true, enabled: false, hoursBefore: 48 });
    for (const hoursBefore of [0, 169, 1.5]) {
      await expect(svc.saveSettings(IDS.tenantB, IDS.locB, { hoursBefore })).rejects.toMatchObject({ reason: "invalid_input" });
    }
  });

  it("un sitio de otro negocio no existe", async () => {
    await expect(svc.settings(IDS.tenantA, IDS.locB)).rejects.toBeInstanceOf(EmailReminderError);
    await expect(svc.saveSettings(IDS.tenantA, IDS.locB, { enabled: true })).rejects.toMatchObject({ reason: "location_not_found" });
    expect(await q("SELECT 1 FROM email_reminder_settings")).toHaveLength(0);
  });
});

describe("recordatorio por correo", () => {
  it("sin el ajuste encendido no hace nada", async () => {
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    expect(await run()).toMatchObject({ created: 0, sent: 0 });
    expect(mail.sent).toHaveLength(0);
  });

  it("envía el recordatorio dentro de la ventana, con los datos de la reserva", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") }); // 22 h después
    const r = await run();
    expect(r).toMatchObject({ created: 1, sent: 1 });
    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0];
    expect(m.to).toBe("pedro@example.com");
    expect(m.subject).toMatch(/^Recordatorio de tu cita — /);
    expect(m.text).toContain("Hola, Pedro:");
    expect(m.text).toContain("10:00");
    expect(m.text).toContain("ignora este correo");
    expect(await rows()).toMatchObject([{ state: "sent", attempts: 1, skip_reason: null, last_error: null }]);
  });

  it("no avisa antes de tiempo: espera a que la cita entre en la ventana", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "18:00") }); // 30 h después
    expect(await run()).toMatchObject({ created: 0 });
    expect(await rows()).toHaveLength(0);
    now = ny("2026-10-12", "19:00"); // faltan 23 h
    expect(await run()).toMatchObject({ created: 1, sent: 1 });
    expect(mail.sent).toHaveLength(1);
  });

  it("quien reservó dentro de la ventana ya se enteró: se omite", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00"), createdAt: new Date(now.getTime() - hours(1)), events: [{ event: "confirmed", at: new Date(now.getTime() - hours(1)) }] });
    expect(await run()).toMatchObject({ created: 1, sent: 0 });
    expect(await rows()).toMatchObject([{ state: "skipped", skip_reason: "booked_inside_window" }]);
    expect(mail.sent).toHaveLength(0);
  });

  it("sin correo del cliente no hay aviso ni fila", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00"), customerId: await customer({ email: null, phone: "+13055550002" }) });
    expect(await run()).toMatchObject({ created: 0 });
    expect(await rows()).toHaveLength(0);
  });

  it("una reserva que no está firme no recibe aviso, y una cancelada antes de enviar se cancela", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "09:00"), status: "pending" });
    await booking({ startsAt: ny("2026-10-13", "10:00"), status: "cancelled" });
    expect(await run()).toMatchObject({ created: 0 });
    // se cancela entre la creación de la fila y el envío (horario de descanso de por medio)
    const id = await booking({ startsAt: ny("2026-10-13", "20:00") });
    now = ny("2026-10-12", "22:00");
    expect(await run()).toMatchObject({ created: 1, deferred: 1 });
    await q("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [id]);
    now = ny("2026-10-13", "08:00");
    expect(await run()).toMatchObject({ cancelled: 1, sent: 0 });
    expect(await rows()).toMatchObject([{ state: "cancelled", skip_reason: "booking_not_confirmed" }]);
    expect(mail.sent).toHaveLength(0);
  });

  it("solo escribe de 08:00 a 21:00 hora local del sitio: de noche espera a la mañana", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "20:00") });
    now = ny("2026-10-12", "22:00");
    expect(await run()).toMatchObject({ created: 1, deferred: 1, sent: 0 });
    expect(await rows()).toMatchObject([{ state: "pending", skip_reason: "quiet_hours" }]);
    expect((await rows())[0].next_attempt_at).toEqual(ny("2026-10-13", "08:00"));
    now = ny("2026-10-12", "23:00");
    expect(await run()).toMatchObject({ sent: 0, deferred: 0 }); // todavía no toca
    now = ny("2026-10-13", "08:00");
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("si la reserva se mueve más lejos, el aviso espera su nueva hora", async () => {
    await enable(24);
    const id = await booking({ startsAt: ny("2026-10-13", "20:00") });
    now = ny("2026-10-12", "22:00");
    await run(); // fila creada, espera la mañana
    await q("UPDATE bookings SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, ny("2026-10-16", "10:00"), ny("2026-10-16", "10:45")]);
    now = ny("2026-10-13", "08:00");
    expect(await run()).toMatchObject({ sent: 0, deferred: 1 });
    expect((await rows())[0].next_attempt_at).toEqual(ny("2026-10-15", "10:00"));
    now = ny("2026-10-15", "10:00");
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("no avisa con menos de 30 minutos de anticipación", async () => {
    await enable(24);
    const id = await booking({ startsAt: ny("2026-10-12", "12:10") });
    expect(await run()).toMatchObject({ created: 0 });
    expect(await rows()).toHaveLength(0);
    await q("UPDATE bookings SET status = 'confirmed' WHERE id = $1", [id]);
  });

  it("dos pasadas a la vez no duplican el correo", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    await Promise.all([run(), run()]);
    await run();
    expect(mail.sent).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("usa el idioma de la conversación", async () => {
    await enable(24);
    const id = await booking({ startsAt: ny("2026-10-13", "10:00") });
    const [{ id: cv }] = await q(
      "INSERT INTO conversations (tenant_id, location_id, channel, external_id, locale, customer_id) VALUES ($1, $2, 'web', 'x1', 'en', (SELECT customer_id FROM bookings WHERE id = $3)) RETURNING id",
      [IDS.tenantB, IDS.locB, id],
    );
    await q("UPDATE bookings SET conversation_id = $2 WHERE id = $1", [id, cv]);
    await run();
    expect(mail.sent[0].subject).toMatch(/^Reminder of your appointment — /);
    expect(mail.sent[0].text).toContain("Hi Pedro,");
  });

  it("un negocio suspendido no envía", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantB]);
    try {
      expect(await run()).toMatchObject({ skipped: 1, sent: 0 });
      expect(await rows()).toMatchObject([{ state: "skipped", skip_reason: "tenant_inactive" }]);
    } finally {
      await q("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantB]);
    }
  });

  it("si se apaga el ajuste antes de enviar, el aviso pendiente se omite", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "20:00") });
    now = ny("2026-10-12", "22:00");
    await run();
    await svc.saveSettings(IDS.tenantB, IDS.locB, { enabled: false });
    now = ny("2026-10-13", "08:00");
    expect(await run()).toMatchObject({ sent: 0 });
    // sin el ajuste encendido ni se mira: la fila queda como estaba y no sale nada
    expect(mail.sent).toHaveLength(0);
  });
});

describe("WhatsApp primero", () => {
  const phone = "+13055550002";

  beforeEach(async () => {
    // conexión propia de WhatsApp del sitio, en estado ok
    const graph = new FakeWhatsAppGraph();
    const num = graph.add(PHONE_ID, { waba: WABA, name: "Salón Demo" });
    const conn = new WhatsAppConnectionService({ db: app, key: KEY, graph: new WhatsAppGraphClient({ fetchImpl: graph.fetch }), clock: () => now });
    await conn.connect(IDS.tenantB, IDS.locB, { phoneNumberId: PHONE_ID, wabaId: WABA, accessToken: num.token, appSecret: "app-secret-negocio-B-0123456789" });
  });

  const reserva = async (c: Parameters<typeof customer>[0] = { phone, optin: true }) => booking({ startsAt: ny("2026-10-13", "10:00"), customerId: await customer(c) });

  it("si WhatsApp ya le avisó, el correo se omite", async () => {
    await enable(24);
    await whatsappOn();
    const id = await reserva();
    await whatsappRow(id, "delivered");
    expect(await run()).toMatchObject({ skipped: 1, sent: 0 });
    expect(await rows()).toMatchObject([{ state: "skipped", skip_reason: "whatsapp_covers" }]);
    expect(mail.sent).toHaveLength(0);
  });

  it("si el aviso de WhatsApp aún no se resuelve, el correo espera y luego decide", async () => {
    await enable(24);
    await whatsappOn();
    const id = await reserva();
    expect(await run()).toMatchObject({ deferred: 1, sent: 0 }); // WhatsApp todavía no creó su fila
    expect(await rows()).toMatchObject([{ state: "pending", skip_reason: "whatsapp_pending" }]);
    await whatsappRow(id, "failed");
    now = new Date(now.getTime() + hours(1));
    expect(await run()).toMatchObject({ sent: 1 }); // WhatsApp falló: va por correo
    expect(mail.sent).toHaveLength(1);
  });

  it("si WhatsApp omitió o canceló su aviso, el correo sale", async () => {
    await enable(24);
    await whatsappOn();
    const id = await reserva();
    await whatsappRow(id, "skipped");
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("sin consentimiento de WhatsApp, o con el aviso apagado, el correo sale", async () => {
    await enable(24);
    await whatsappOn();
    await reserva({ phone, optin: false });
    expect(await run()).toMatchObject({ sent: 1 });
    await q("TRUNCATE booking_email_reminders, bookings, customers CASCADE");
    mail.sent.length = 0;
    await q("UPDATE whatsapp_template_settings SET enabled = false");
    await reserva();
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it("con la conexión de WhatsApp caída, el correo sale", async () => {
    await enable(24);
    await whatsappOn();
    await reserva();
    await q("UPDATE channel_connections SET status = 'expired'");
    expect(await run()).toMatchObject({ sent: 1 });
  });
});

describe("fallos de envío", () => {
  class Failing implements EmailSender {
    calls = 0;
    constructor(private ok: () => boolean) {}
    async send(_m: EmailMessage): Promise<void> {
      this.calls++;
      if (!this.ok()) throw Object.assign(new Error("Postmark 500: pedro@example.com no existe"), { name: "ProviderError" });
    }
  }

  it("reintenta con retroceso y se rinde tras tres intentos, sin filtrar correos al log", async () => {
    const failing = new Failing(() => false);
    svc = new EmailReminderService({ db: app, email: failing, clock: () => now, log: { info: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) } });
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    expect(await run()).toMatchObject({ created: 1, deferred: 1, failed: 0 });
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1, last_error: "send_failed" }]);
    expect(await run()).toMatchObject({ deferred: 0 }); // el retroceso aún no vence
    now = new Date(now.getTime() + hours(1));
    expect(await run()).toMatchObject({ deferred: 1 });
    now = new Date(now.getTime() + hours(1));
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await rows()).toMatchObject([{ state: "failed", attempts: 3, last_error: "send_failed" }]);
    expect(failing.calls).toBe(3);
    now = new Date(now.getTime() + hours(5));
    await run();
    expect(failing.calls).toBe(3); // no insiste más
    expect(logs.join("\n")).not.toContain("pedro@example.com");
    expect(logs.join("\n")).not.toContain("Postmark");
  });

  it("si el proveedor se recupera, el reintento sale", async () => {
    let up = false;
    const flaky = new Failing(() => up);
    svc = new EmailReminderService({ db: app, email: flaky, clock: () => now, log: { info() {}, warn() {}, error() {} } });
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    await run();
    up = true;
    now = new Date(now.getTime() + hours(1));
    expect(await run()).toMatchObject({ sent: 1 });
    expect(await rows()).toMatchObject([{ state: "sent", attempts: 2, last_error: null }]);
  });

  it("un aviso que quedó 'sending' porque el proceso murió vuelve a pendiente", async () => {
    await enable(24);
    const id = await booking({ startsAt: ny("2026-10-13", "10:00") });
    await run();
    await q("UPDATE booking_email_reminders SET state = 'sending', updated_at = $1 WHERE booking_id = $2", [new Date(now.getTime() - hours(1)), id]);
    mail.sent.length = 0;
    expect(await run()).toMatchObject({ sent: 1 });
    expect(mail.sent).toHaveLength(1);
  });
});

describe("lista, trabajo y aislamiento", () => {
  it("la lista de avisos no trae correos ni nombres", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    await run();
    const list = await svc.recent(IDS.tenantB, { locationId: IDS.locB });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ state: "sent", bookingStart: "2026-10-13T10:00", skipReason: null });
    expect(JSON.stringify(list)).not.toMatch(/example\.com|Pedro/);
    // otro negocio no ve nada
    expect(await svc.recent(IDS.tenantA)).toHaveLength(0);
  });

  it("emailRemindersDue solo devuelve sitios con el aviso encendido de negocios activos, y solo ids", async () => {
    expect(await emailRemindersDue(app, now, 10)).toEqual([]);
    await enable(24);
    expect(await emailRemindersDue(app, now, 10)).toEqual([{ tenantId: IDS.tenantB, locationId: IDS.locB }]);
    await run(); // lo atiende: ya no toca hasta la siguiente pasada
    expect(await emailRemindersDue(app, new Date(now.getTime() - 1000), 10)).toEqual([]);
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [IDS.tenantB]);
    try {
      expect(await emailRemindersDue(app, new Date(now.getTime() + hours(1)), 10)).toEqual([]);
    } finally {
      await q("UPDATE tenants SET status = 'active' WHERE id = $1", [IDS.tenantB]);
    }
  });

  it("reconciliar un sitio con el negocio equivocado no toca nada (RLS)", async () => {
    await enable(24);
    await booking({ startsAt: ny("2026-10-13", "10:00") });
    expect(await svc.reconcile(IDS.tenantA, IDS.locB, now)).toMatchObject({ created: 0, sent: 0 });
    expect(mail.sent).toHaveLength(0);
  });
});

describe("texto del correo", () => {
  const base = { to: "a@b.cl", name: "Ana María López", locale: "es" as const, business: "Salón\nAurora", serviceName: "Corte", date: "2026-10-13", time: "10:00" };

  it("español: saludo con el primer nombre, profesional y aviso por si no fue el cliente", () => {
    const m = reminderEmail({ ...base, staffName: "Diego" });
    expect(m.subject).toBe("Recordatorio de tu cita — Salón Aurora");
    expect(m.text.split("\n")).toEqual([
      "Hola, Ana:",
      "Te recordamos tu cita en Salón Aurora.",
      "Corte con Diego, martes 13 de octubre a las 10:00.",
      "Si necesitas cambiarla o cancelarla, escríbele al negocio por su chat.",
      "Si no hiciste esta reserva, ignora este correo.",
    ]);
  });

  it("inglés, con sitio y mesa para varias personas", () => {
    const m = reminderEmail({ ...base, locale: "en", siteName: "Providencia", partySize: 4 });
    expect(m.subject).toBe("Reminder of your appointment — Salón Aurora");
    expect(m.text).toContain("Hi Ana,");
    expect(m.text).toContain("Corte for 4 people, Tuesday, October 13 at 10:00 AM. Location: Providencia.");
    expect(m.text).toContain("If you did not make this booking, just ignore this email.");
  });

  it("estadía: entrada y salida, sin precios", () => {
    const m = reminderEmail({ ...base, serviceName: "Habitación doble", endDate: "2026-10-15", endTime: "11:00", nights: 2, guests: 2, time: "15:00" });
    expect(m.subject).toMatch(/^Recordatorio de tu reserva — /);
    expect(m.text).toContain("Habitación doble, 2 huéspedes");
    expect(m.text).toContain("2 noches");
    expect(m.text).not.toContain("Total");
  });

  it("sin nombre, saluda sin nombre", () => {
    expect(reminderEmail({ ...base, name: null }).text.startsWith("Hola:\n")).toBe(true);
    expect(reminderEmail({ ...base, name: "  ", locale: "en" }).text.startsWith("Hi,\n")).toBe(true);
  });
});
