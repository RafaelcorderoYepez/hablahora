import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookingService, type ConversationContext } from "../../src/index.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

// Ritmo ("comensales por intervalo") estricto aunque lleguen varias reservas a la vez: el motor
// serializa la comprobación y el insert con un candado por sucursal y día (`lockPacing`).

const NY = "America/New_York";
const TUE = "2026-10-13";
const EXTRA_TABLES = 8;

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let svc: BookingService;

const ctxA = (phone: string): ConversationContext => ({
  tenantId: IDS.tenantA,
  locationId: IDS.locA,
  verifiedPhone: phone,
  channel: "whatsapp",
});
const hold = (phone: string, time = "20:00", partySize = 2) =>
  svc.holdSlot(ctxA(phone), { customerName: "Cliente", serviceId: IDS.cena, date: TUE, time, partySize });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 12 });
  await seed(admin);
  // mesas de sobra: el límite de comensales debe ser lo único que frene, no la falta de mesas
  for (let i = 0; i < EXTRA_TABLES; i++) {
    const { rows } = await admin.query(
      `INSERT INTO resources (tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
       VALUES ($1, $2, 'table', $3, 1, 4, $4) RETURNING id`,
      [IDS.tenantA, IDS.locA, `Mesa extra ${i + 1}`, 10 + i],
    );
    await admin.query("INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)", [
      IDS.cena,
      rows[0].id,
      IDS.tenantA,
    ]);
  }
  svc = new BookingService(app, () => now);
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await admin.query("UPDATE booking_policies SET pacing_max_covers = NULL WHERE tenant_id = $1", [IDS.tenantA]);
  now = DateTime.fromISO("2026-10-12T12:00", { zone: NY }).toJSDate();
});

const heldCovers = async () => {
  const { rows } = await admin.query(
    "SELECT coalesce(sum(party_size), 0)::int AS covers FROM bookings WHERE status = 'hold' AND tenant_id = $1",
    [IDS.tenantA],
  );
  return rows[0].covers as number;
};

describe("ritmo estricto bajo concurrencia", () => {
  it("con tope de 4 comensales por intervalo, 8 apartados simultáneos de 2 dejan pasar solo 2", async () => {
    await admin.query("UPDATE booking_policies SET pacing_max_covers = 4 WHERE tenant_id = $1", [IDS.tenantA]);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => hold(`+1555000${i}`)));
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(2);
    for (const r of results.filter((x) => !x.ok)) expect(["slot_unavailable", "slot_taken"]).toContain(r.reason);
    expect(await heldCovers()).toBe(4);
  });

  it("sin tope de ritmo no hay candado ni cambio: todos los apartados en mesas distintas pasan", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => hold(`+1555100${i}`)));
    expect(results.filter((r) => r.ok)).toHaveLength(8);
    expect(await heldCovers()).toBe(16);
  });

  it("mover reservas a la vez al mismo intervalo tampoco supera el tope", async () => {
    await admin.query("UPDATE booking_policies SET pacing_max_covers = 4 WHERE tenant_id = $1", [IDS.tenantA]);
    // seis reservas confirmadas en otro intervalo (sin tope aún, para poder crearlas)
    await admin.query("UPDATE booking_policies SET pacing_max_covers = NULL WHERE tenant_id = $1", [IDS.tenantA]);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const h = await hold(`+1555200${i}`, "18:00");
      if (!h.ok) throw new Error("apartado inicial falló");
      await svc.confirmBooking(ctxA(`+1555200${i}`), h.booking.id);
      ids.push(h.booking.id);
    }
    await admin.query("UPDATE booking_policies SET pacing_max_covers = 4 WHERE tenant_id = $1", [IDS.tenantA]);
    const results = await Promise.all(
      ids.map((id, i) => svc.rescheduleBooking(ctxA(`+1555200${i}`), id, { date: TUE, time: "21:00" })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(2);
  });
});
