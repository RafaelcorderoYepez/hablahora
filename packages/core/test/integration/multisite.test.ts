import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookingService, type ConversationContext, type StaffContext } from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

// Salón Demo (tenant B) con un segundo sitio, Coral Gables, donde también atiende Ana.
const NY = "America/New_York";
const TUE = "2026-10-13";
const locB2 = "b0000000-0000-4000-8000-000000000003";
const corteB2 = "b0000000-0000-4000-8000-000000000022";
const ny = (date: string, time: string) => DateTime.fromISO(`${date}T${time}`, { zone: NY }).toJSDate();

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let svc: BookingService;

const ctx = (locationId: string, phone = "+13055550001"): ConversationContext => ({
  tenantId: IDS.tenantB,
  locationId,
  verifiedPhone: phone,
  channel: "whatsapp",
});
const staff = (locationId: string): StaffContext => ({ tenantId: IDS.tenantB, locationId, userId: "u1" });
const times = async (locationId: string, serviceId: string) =>
  (await svc.checkAvailability(ctx(locationId), { serviceId, date: TUE, partySize: 1, maxResults: 200 })).slots.map(
    (s) => s.time,
  );

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 }); // rol sin BYPASSRLS
  await seed(admin);
  const q = (sql: string, params: unknown[]) => admin.query(sql, params);
  await q(`INSERT INTO locations (id, tenant_id, name, timezone, web_chat_slug, chat_enabled)
           VALUES ($1, $2, 'Coral Gables', 'America/New_York', 'salon-demo-coral', true)`, [locB2, IDS.tenantB]);
  // el segundo sitio abre más tarde: de 12:00 a 17:00
  await q(`INSERT INTO availability_rules (tenant_id, location_id, weekday, start_time, end_time)
           SELECT $1, $2, d, '12:00', '17:00' FROM generate_series(0, 6) d`, [IDS.tenantB, locB2]);
  await q(`INSERT INTO booking_policies (tenant_id, location_id, auto_confirm) VALUES ($1, $2, true)`, [IDS.tenantB, locB2]);
  await q(`INSERT INTO services (id, tenant_id, location_id, name, resource_kind, duration_min)
           VALUES ($1, $2, $3, 'Corte de pelo', 'staff', 45)`, [corteB2, IDS.tenantB, locB2]);
  await q(`INSERT INTO resource_locations (resource_id, location_id, tenant_id) VALUES ($1, $2, $3)`,
    [IDS.ana, locB2, IDS.tenantB]);
  await q(`INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)`,
    [corteB2, IDS.ana, IDS.tenantB]);
  svc = new BookingService(app, () => now);
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("DELETE FROM availability_rules WHERE resource_id IS NOT NULL");
  now = ny("2026-10-12", "12:00");
});

describe("un profesional en dos sitios", () => {
  it("cada sitio ofrece solo dentro de su horario", async () => {
    const centro = await times(IDS.locB, IDS.corte);
    const coral = await times(locB2, corteB2);
    expect(centro[0]).toBe("09:00");
    expect(coral[0]).toBe("12:00");
    expect(coral.at(-1)).toBe("16:15");
  });

  it("una reserva en un sitio ocupa esa hora en el otro", async () => {
    const held = await svc.holdSlot(ctx(IDS.locB, "+1001"), { serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    expect(held.ok).toBe(true);

    expect(await times(locB2, corteB2)).not.toContain("14:00");
    const other = await svc.holdSlot(ctx(locB2, "+1002"), { serviceId: corteB2, date: TUE, time: "14:00", partySize: 1 });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.reason).toBe("slot_unavailable");
  });

  it("el equipo tampoco puede encimarla, ni marcándola fuera de horario", async () => {
    await svc.holdSlot(ctx(IDS.locB, "+1001"), { serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    const input = { serviceId: corteB2, date: TUE, time: "14:00", staffId: IDS.ana, customer: { name: "Luz", phone: "+13055559999" } };
    const inHours = await svc.staffCreateBooking(staff(locB2), input);
    expect(inHours).toEqual({ ok: false, reason: "slot_unavailable" });
    const forced = await svc.staffCreateBooking(staff(locB2), { ...input, outsideHours: true });
    expect(forced).toEqual({ ok: false, reason: "slot_taken" });
  });

  it("un apartado vencido en otro sitio no bloquea", async () => {
    await svc.holdSlot(ctx(IDS.locB, "+1001"), { serviceId: IDS.corte, date: TUE, time: "14:00", partySize: 1 });
    now = new Date(now.getTime() + 10 * 60_000); // el hold dura 5 min
    const held = await svc.holdSlot(ctx(locB2, "+1002"), { serviceId: corteB2, date: TUE, time: "14:00", partySize: 1 });
    expect(held.ok).toBe(true);
  });

  it("su horario personal (sin sitio) vale en los dos", async () => {
    await admin.query(
      `INSERT INTO availability_rules (tenant_id, location_id, resource_id, weekday, start_time, end_time)
       VALUES ($1, NULL, $2, 2, '13:00', '15:00')`,
      [IDS.tenantB, IDS.ana],
    );
    expect(await times(IDS.locB, IDS.corte)).toEqual(["13:00", "13:15", "13:30", "13:45", "14:00", "14:15"]);
    expect(await times(locB2, corteB2)).toEqual(["13:00", "13:15", "13:30", "13:45", "14:00", "14:15"]);
  });

  it("el equipo mueve una reserva de otro sitio dentro de su propio sitio", async () => {
    const made = await svc.staffCreateBooking(staff(IDS.locB), {
      serviceId: IDS.corte,
      date: TUE,
      time: "10:00",
      staffId: IDS.ana,
      customer: { name: "Luz", phone: "+13055559999" },
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    // la consola tiene elegido el otro sitio
    const moved = await svc.staffReschedule(staff(locB2), made.booking.id, { date: TUE, time: "11:00" });
    expect(moved.ok).toBe(true);
    const { rows } = await admin.query("SELECT location_id FROM bookings WHERE status = 'confirmed'");
    expect(rows).toEqual([{ location_id: IDS.locB }]);
  });

  it("un profesional nuevo queda vinculado a su sitio de origen", async () => {
    const created = await admin.query(
      `INSERT INTO resources (tenant_id, location_id, kind, name) VALUES ($1, $2, 'staff', 'Beto') RETURNING id`,
      [IDS.tenantB, locB2],
    );
    const { rows } = await admin.query("SELECT location_id FROM resource_locations WHERE resource_id = $1", [
      created.rows[0].id,
    ]);
    expect(rows).toEqual([{ location_id: locB2 }]);
    await admin.query("DELETE FROM resources WHERE name = 'Beto'");
  });
});
