import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import { AgentRunner, BookingService, createBusinessRecords, handleBookingTool, WebChatProcessor, type ConversationContext } from "@hablahora/core";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../../src/server.js";
import { call, FAKE_MODEL, FakeLlm, findInHistory, lastToolResult, say, type Step } from "../../../../test/support/fake-llm.js";
import { clearBookings, IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";
import { chatClient } from "../../../../test/support/web-chat.js";

/**
 * Reservar en otro sitio de la misma empresa desde el chat de un sitio, con el modelo como guion. Prueban lo que
 * el código garantiza (qué claves de sitio caben en el esquema de cada turno, que el servidor las vuelve a validar,
 * en qué sitio queda la reserva, qué ve el modelo y que el prompt no cambia dentro de una conversación), no el
 * criterio del modelo real.
 */

const SCL = AURORA.timezone;
const CHI = "America/Chicago";
const TUE = "2026-10-13";
const WED = "2026-10-14";
const TRATTORIA_NORTE = { location: "a0000000-0000-4000-8000-000000000003", slug: "trattoria-norte", table: "a0000000-0000-4000-8000-000000000031", service: "a0000000-0000-4000-8000-000000000032" };

let admin: pg.Pool;
let app: pg.Pool;
let now: Date;
let server: ReturnType<typeof buildServer>;
let bookings: BookingService;
let hotel: { tenantId: string; slug: string; norteSlug: string; norteLocation: string; doble: string; norteDoble: string };
const llm = new FakeLlm();

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  await seed(admin); // Trattoria Demo y Salón Demo (de otra empresa que Aurora)
  const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

  // Trattoria con un segundo sitio en otra zona horaria (Chicago), con su propia mesa
  const T = TRATTORIA_NORTE;
  await q(
    `INSERT INTO locations (id, tenant_id, name, public_name, address, timezone, web_chat_slug, chat_enabled)
     VALUES ($1, $2, 'Norte', 'Trattoria Norte', 'Calle Norte 1, Chicago', $3, $4, true)`,
    [T.location, IDS.tenantA, CHI, T.slug],
  );
  await q(
    `INSERT INTO resources (id, tenant_id, location_id, kind, name, capacity_min, capacity_max, sort_order)
     VALUES ($1, $2, $3, 'table', 'Mesa N1', 1, 4, 1)`,
    [T.table, IDS.tenantA, T.location],
  );
  await q(
    `INSERT INTO services (id, tenant_id, location_id, name, resource_kind, duration_min, buffer_after_min)
     VALUES ($1, $2, $3, 'Mesa cena', 'table', 90, 15)`,
    [T.service, IDS.tenantA, T.location],
  );
  await q(`INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)`, [T.service, T.table, IDS.tenantA]);
  await q(
    `INSERT INTO availability_rules (tenant_id, location_id, weekday, start_time, end_time)
     SELECT $1, $2, d, '18:00', '23:00' FROM generate_series(0, 6) d`,
    [IDS.tenantA, T.location],
  );
  await q(
    `INSERT INTO booking_policies (tenant_id, location_id, slot_interval_min, min_lead_time_min, max_advance_days, cancel_cutoff_min, hold_ttl_sec, auto_confirm)
     VALUES ($1, $2, 15, 60, 60, 120, 300, true)`,
    [IDS.tenantA, T.location],
  );

  // Hotel con un segundo sitio (copia del tipo Doble con una habitación, precio propio)
  const [{ id: typeId }] = await q("SELECT id FROM business_types WHERE key = 'hotel'");
  const slug = `hotel-sitios-${randomUUID().slice(0, 8)}`;
  const r = await createBusinessRecords(admin, {
    name: "Hotel Sitios",
    country: "CL",
    timezone: SCL,
    locale: "es",
    slug,
    organizationId: randomUUID(),
    businessTypeId: typeId,
    ownerName: "Dueño",
  });
  await q("UPDATE locations SET chat_enabled = true WHERE tenant_id = $1", [r.tenantId]);
  const norteSlug = `hotel-norte-${randomUUID().slice(0, 8)}`;
  const [loc] = await q(
    `INSERT INTO locations (tenant_id, name, public_name, address, timezone, web_chat_slug, chat_enabled)
     VALUES ($1, 'Norte', 'Hotel Norte', 'Av. Norte 100', $2, $3, true) RETURNING id`,
    [r.tenantId, SCL, norteSlug],
  );
  const [doble] = await q("SELECT id FROM services WHERE tenant_id = $1 AND name = 'Doble'", [r.tenantId]);
  const [room] = await q(
    `SELECT sr.resource_id FROM service_resources sr WHERE sr.service_id = $1 ORDER BY sr.resource_id LIMIT 1`,
    [doble.id],
  );
  await q(
    `INSERT INTO booking_policies SELECT (jsonb_populate_record(null::booking_policies,
       to_jsonb(p) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid))).*
       FROM booking_policies p WHERE p.location_id = $1 AND p.service_id IS NULL`,
    [r.locationId, loc.id],
  );
  const [svcRow] = await q(
    `INSERT INTO services SELECT (jsonb_populate_record(null::services,
       to_jsonb(s) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid))).*
       FROM services s WHERE s.id = $1 RETURNING id`,
    [doble.id, loc.id],
  );
  const [norteRoom] = await q(
    `INSERT INTO resources SELECT (jsonb_populate_record(null::resources,
       to_jsonb(x) || jsonb_build_object('id', gen_random_uuid(), 'location_id', $2::uuid, 'name', 'Norte 1'))).*
       FROM resources x WHERE x.id = $1 RETURNING id`,
    [room.resource_id, loc.id],
  );
  await q("INSERT INTO service_resources (service_id, resource_id, tenant_id) VALUES ($1, $2, $3)", [svcRow.id, norteRoom.id, r.tenantId]);
  await q("UPDATE services SET price = 70000 WHERE id = $1", [svcRow.id]);
  hotel = { tenantId: r.tenantId, slug, norteSlug, norteLocation: loc.id, doble: doble.id, norteDoble: svcRow.id };

  const clock = () => now;
  bookings = new BookingService(app, clock);
  const runner = new AgentRunner({ db: app, bookings, clock, model: FAKE_MODEL, llm: llm.client, chatPublicURL: "https://chat.hablahora.test" });
  const quiet = { info() {}, warn() {}, error() {} };
  server = buildServer({ webChat: new WebChatProcessor({ db: app, runner, clock, log: quiet }), chatSessionsPerIpPerHour: 100_000 });
});

afterAll(async () => {
  await server.app.close();
  for (const table of ["booking_events", "booking_resources", "bookings", "tool_calls", "llm_usage", "conversation_messages", "conversations", "customers", "service_resources", "services", "availability_exceptions", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [hotel.tenantId]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [hotel.tenantId]);
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await clearBookings(admin);
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await admin.query("UPDATE locations SET chat_enabled = true WHERE id = ANY($1)", [[AURORA.location, AURORA_NORTE.location]]);
  now = DateTime.fromISO("2026-10-12T12:00", { zone: SCL }).toJSDate(); // lunes
  llm.reset();
});

afterEach(() => {
  expect(llm.stepErrors).toEqual([]);
  expect(llm.script).toEqual([]); // el guion se cumplió entero
});

// ---------- ayudas ----------

const rows = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

/** Un cliente del chat web con su sesión; cada turno consume su guion y devuelve la respuesta. */
function session(slug: string) {
  const chat = chatClient(server.app, slug);
  let id: string | undefined;
  return {
    async turn(text: string, steps: Step[]) {
      id ??= await chat.newSession();
      llm.script = steps;
      const { reply, events } = await chat.send(id, text);
      expect(events.at(-1)?.event).toBe("done");
      return reply;
    },
    async calls() {
      return rows(
        `SELECT tc.name, tc.input, tc.result, tc.is_error FROM tool_calls tc JOIN conversations c ON c.id = tc.conversation_id
          WHERE c.channel = 'web' AND c.external_id = $1 ORDER BY tc.id`,
        [id],
      );
    },
    async conversation() {
      const [c] = await rows("SELECT id, location_id FROM conversations WHERE channel = 'web' AND external_id = $1", [id]);
      return c as { id: string; location_id: string };
    },
  };
}

const toolList = (p: Anthropic.MessageCreateParamsNonStreaming) => (p.tools ?? []) as unknown as { name: string; input_schema: any }[];
const siteEnum = (p: Anthropic.MessageCreateParamsNonStreaming, tool: string) => toolList(p).find((t) => t.name === tool)?.input_schema.properties.site?.enum;
const serviceIdOf = (p: Anthropic.MessageCreateParamsNonStreaming, name: string) =>
  findInHistory(p, "services").services.find((s: any) => s.name === name)?.service_id;
const bookingId = (p: Anthropic.MessageCreateParamsNonStreaming) => findInHistory(p, "booking_id").booking_id;
const contact = (phone: string) => call("save_customer_contact", { name: "Ana Pérez", phone, email: "ana@example.com" });

/** El prompt y las herramientas no cambiaron en ninguna llamada de la conversación. */
function expectStablePrompt() {
  expect(llm.calls.length).toBeGreaterThan(1);
  expect(new Set(llm.calls.map((c) => JSON.stringify(c.system))).size).toBe(1);
  expect(new Set(llm.calls.map((c) => JSON.stringify(c.tools))).size).toBe(1);
}

// ---------- el esquema de cada negocio ----------

describe("las claves de sitio de cada turno", () => {
  async function firstCall(slug: string) {
    const s = session(slug);
    await s.turn("hola", [say("Hola")]);
    return llm.calls.at(-1)!;
  }

  it("profesionales (Aurora): site con enum [propio, hermano] en las tres herramientas por sitio, y la lista del prompt", async () => {
    const p = await firstCall(AURORA.slug);
    for (const tool of ["list_services", "check_availability", "hold_slot"]) expect(siteEnum(p, tool)).toEqual([AURORA.slug, AURORA_NORTE.slug]);
    for (const tool of ["confirm_booking", "list_my_bookings", "reschedule_booking", "cancel_booking", "save_customer_contact", "request_human"]) {
      expect(JSON.stringify(toolList(p).find((t) => t.name === tool)!.input_schema)).not.toContain("site");
    }
    const prompt = (p.system as Anthropic.TextBlockParam[]).map((b) => b.text).join("\n");
    expect(prompt).toContain(`(site: ${AURORA_NORTE.slug} ·`);
    // desde el hermano, la lista cambia pero siguen siendo las dos
    const n = await firstCall(AURORA_NORTE.slug);
    expect(siteEnum(n, "check_availability")).toEqual([AURORA_NORTE.slug, AURORA.slug]);
  });

  it("mesas (Trattoria): check_availability y hold_slot llevan site", async () => {
    const p = await firstCall("trattoria-demo");
    expect(siteEnum(p, "check_availability")).toEqual(["trattoria-demo", TRATTORIA_NORTE.slug]);
    expect(siteEnum(p, "hold_slot")).toEqual(["trattoria-demo", TRATTORIA_NORTE.slug]);
  });

  it("estadías (hotel): list_services, check_stay_availability y hold_stay llevan site", async () => {
    const p = await firstCall(hotel.slug);
    for (const tool of ["list_services", "check_stay_availability", "hold_stay"]) expect(siteEnum(p, tool)).toEqual([hotel.slug, hotel.norteSlug]);
    expect(toolList(p).find((t) => t.name === "reschedule_stay")!.input_schema.properties.site).toBeUndefined();
  });

  it("un negocio de un solo sitio (Salón Demo) no tiene site, ni en las herramientas ni en el prompt", async () => {
    const p = await firstCall("salon-demo");
    expect(JSON.stringify(p.tools)).not.toContain('"site"');
    expect((p.system as Anthropic.TextBlockParam[]).map((b) => b.text).join("\n")).not.toMatch(/Otros sitios de la empresa|parámetro `site`/);
  });

  it("un sitio sin chat habilitado no está en el enum (ni se puede nombrar)", async () => {
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [AURORA_NORTE.location]);
    const p = await firstCall(AURORA.slug);
    expect(JSON.stringify(p.tools)).not.toContain('"site"');
  });
});

// ---------- profesionales: Aurora -> Aurora Norte ----------

describe("profesionales: de Aurora a Aurora Norte", () => {
  it("consulta, aparta y confirma en Norte; la reserva queda en Norte y la conversación en Aurora; ver, mover y cancelar entre sitios", async () => {
    const s = session(AURORA.slug);
    const N = AURORA_NORTE;

    await s.turn("Quiero un corte en Aurora Norte el martes a las 11", [
      call("list_services", { site: N.slug }),
      (p) => {
        const r = lastToolResult(p);
        expect(r.site).toMatchObject({ key: N.slug, name: "Aurora Norte", address: expect.stringContaining("Recoleta") });
        // misma zona horaria que la conversación: sin nota de zona
        expect(r.site.timezone).toBeUndefined();
        expect(r.services.map((x: any) => x.service_id).sort()).toEqual([N.services.corteMujer, N.services.manicure].sort());
        return call("check_availability", { site: N.slug, service_id: serviceIdOf(p, "Corte de mujer"), date: TUE, party_size: 1, preferred_time: "11:00" })(p);
      },
      (p) => {
        const r = lastToolResult(p);
        expect(r.site.name).toBe("Aurora Norte");
        expect(r.options.map((o: any) => o.time)).toContain("11:00");
        return say("En Aurora Norte (Av. Recoleta 456) tengo el martes a las 11:00. ¿Me das tu nombre, teléfono y email?")(p);
      },
    ]);

    const reply = await s.turn("Ana Pérez, +56 9 1234 5678, ana@example.com", [
      contact("+56 9 1234 5678"),
      call("hold_slot", (p) => ({ site: N.slug, service_id: N.services.corteMujer, date: TUE, time: "11:00", party_size: 1 })),
      (p) => {
        const r = lastToolResult(p);
        expect(r).toMatchObject({ held: true, site: { key: N.slug, name: "Aurora Norte" }, summary: { site: "Aurora Norte", date: TUE, time: "11:00" } });
        expect(r.site.address).toContain("Recoleta");
        return say(`Te aparté el corte en ${r.site.name} (${r.site.address}), martes 13 a las 11:00. ¿Lo confirmo?`)(p);
      },
    ]);
    expect(reply).toContain("Aurora Norte");
    expect(reply).toContain("Av. Recoleta 456");

    await s.turn("Sí", [
      call("confirm_booking", (p) => ({ booking_id: bookingId(p) })),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ confirmed: true, status: "confirmed", summary: { site: "Aurora Norte" } });
        return say("Listo, confirmado en Aurora Norte.")(p);
      },
    ]);

    const conv = await s.conversation();
    expect(conv.location_id).toBe(AURORA.location);
    const [norte] = await rows("SELECT id, location_id, conversation_id, status FROM bookings WHERE tenant_id = $1", [AURORA.tenant]);
    expect(norte).toMatchObject({ location_id: N.location, conversation_id: conv.id, status: "confirmed" });

    // una reserva más, ahora en el sitio de la conversación (sin site)
    await s.turn("Y otra en Providencia el miércoles a las 14", [
      call("hold_slot", { service_id: AURORA.services.corteMujer, date: WED, time: "14:00", party_size: 1 }),
      (p) => {
        const r = lastToolResult(p);
        expect(r.held).toBe(true);
        expect(r.site.key).toBe(AURORA.slug);
        expect(r.site.timezone).toBeUndefined();
        return call("confirm_booking", { booking_id: r.booking_id })(p);
      },
      say("Listo."),
    ]);
    expect((await rows("SELECT location_id FROM bookings WHERE status = 'confirmed' ORDER BY starts_at")).map((r) => r.location_id)).toEqual([N.location, AURORA.location]);

    // ver: las dos, cada una con su sitio
    await s.turn("¿Qué reservas tengo?", [
      call("list_my_bookings", {}),
      (p) => {
        const r = lastToolResult(p);
        expect(r.bookings).toHaveLength(2);
        expect(r.bookings.map((b: any) => b.site)).toEqual(["Aurora Norte", expect.not.stringContaining("Norte")]);
        return say("Tienes dos reservas.")(p);
      },
    ]);

    // mover la de Norte desde la conversación de Aurora: queda en Norte
    await s.turn("Muévela al martes a las 15", [
      call("check_availability", { site: N.slug, service_id: N.services.corteMujer, date: TUE, party_size: 1, preferred_time: "15:00" }),
      call("reschedule_booking", { booking_id: norte.id, date: TUE, time: "15:00" }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ rescheduled: true, summary: { site: "Aurora Norte", time: "15:00" } });
        return say("Movida a las 15:00 en Aurora Norte.")(p);
      },
    ]);
    const moved = await rows("SELECT id, location_id, status, to_char(starts_at AT TIME ZONE $2, 'HH24:MI') AS hhmm FROM bookings WHERE tenant_id = $1 AND location_id = $3 ORDER BY created_at", [AURORA.tenant, SCL, N.location]);
    expect(moved).toMatchObject([{ status: "cancelled" }, { status: "confirmed", hhmm: "15:00", location_id: N.location }]);

    // cancelar la de Norte
    await s.turn("Cancela la de Norte", [
      call("cancel_booking", { booking_id: moved[1].id }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ cancelled: true, summary: { site: "Aurora Norte" } });
        return say("Cancelada.")(p);
      },
    ]);
    expect((await rows("SELECT status FROM bookings WHERE id = $1", [moved[1].id]))[0].status).toBe("cancelled");

    // la traza guardó el parámetro site
    const traced = (await s.calls()).filter((c) => c.name === "hold_slot" || c.name === "check_availability");
    expect(traced.some((c) => c.input.site === N.slug)).toBe(true);
    expectStablePrompt();
  });
});

// ---------- mesas: Trattoria -> Trattoria Norte (otra zona horaria) ----------

describe("mesas: de la Trattoria a Trattoria Norte", () => {
  const T = TRATTORIA_NORTE;

  it("reserva, mueve y cancela en el otro sitio; el resultado trae la zona horaria del sitio elegido porque es distinta", async () => {
    const s = session("trattoria-demo");
    await s.turn("Una mesa para 2 en la Trattoria Norte el martes a las 19", [
      call("list_services", { site: T.slug }),
      (p) => {
        const r = lastToolResult(p);
        expect(r.services.map((x: any) => x.service_id)).toEqual([T.service]);
        expect(r.site).toMatchObject({ key: T.slug, name: "Trattoria Norte", address: "Calle Norte 1, Chicago", timezone: CHI });
        expect(r.site.note).toContain("locales de este sitio");
        return call("check_availability", { site: T.slug, service_id: T.service, date: TUE, party_size: 2, preferred_time: "19:00" })(p);
      },
      (p) => {
        const r = lastToolResult(p);
        expect(r.site.timezone).toBe(CHI);
        expect(r.options.map((o: any) => o.time)).toContain("19:00");
        return say("En Trattoria Norte (hora de Chicago) tengo el martes a las 19:00. ¿Me das tus datos?")(p);
      },
    ]);
    await s.turn("Ana Pérez, +1 305 555 0101, ana@example.com", [
      contact("+1 305 555 0101"),
      call("hold_slot", { site: T.slug, service_id: T.service, date: TUE, time: "19:00", party_size: 2 }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ held: true, site: { key: T.slug, name: "Trattoria Norte" }, summary: { site: "Trattoria Norte", time: "19:00", with: "Mesa N1" } });
        return say("Te aparté una mesa en Trattoria Norte (Calle Norte 1, Chicago), hora local de ese sitio. ¿La confirmo?")(p);
      },
    ]);
    await s.turn("Sí", [call("confirm_booking", (p) => ({ booking_id: bookingId(p) })), say("Confirmada.")]);

    const conv = await s.conversation();
    const [b] = await rows("SELECT id, location_id, conversation_id, status, to_char(starts_at AT TIME ZONE $1, 'HH24:MI') AS hhmm FROM bookings", [CHI]);
    expect(b).toMatchObject({ location_id: T.location, conversation_id: conv.id, status: "confirmed", hhmm: "19:00" });
    expect(conv.location_id).toBe(IDS.locA);

    await s.turn("Muévela a las 20", [
      call("reschedule_booking", { booking_id: b.id, date: TUE, time: "20:00" }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ rescheduled: true, summary: { site: "Trattoria Norte", time: "20:00" } });
        return call("list_my_bookings", {})(p);
      },
      (p) => {
        expect(lastToolResult(p).bookings.map((x: any) => x.site)).toEqual(["Trattoria Norte"]);
        return say("Listo.")(p);
      },
    ]);
    const live = (await rows("SELECT id, location_id FROM bookings WHERE status = 'confirmed'"))[0];
    expect(live.location_id).toBe(T.location);
    await s.turn("Cancélala", [call("cancel_booking", { booking_id: live.id }), say("Cancelada.")]);
    expect(await rows("SELECT 1 FROM bookings WHERE status = 'confirmed'")).toEqual([]);
    expectStablePrompt();
  });
});

// ---------- estadías: Hotel -> Hotel Norte ----------

describe("estadías: del hotel a Hotel Norte", () => {
  it("consulta el catálogo, cotiza, aparta y confirma en el otro sitio; mueve y cancela", async () => {
    now = DateTime.fromISO("2026-11-25T12:00", { zone: SCL }).toJSDate();
    const s = session(hotel.slug);
    const dates = { check_in: "2026-12-10", check_out: "2026-12-12", guests: 2 };
    await s.turn("¿Tienen pieza doble en Hotel Norte del 10 al 12 de diciembre?", [
      call("list_services", { site: hotel.norteSlug }),
      (p) => {
        const r = lastToolResult(p);
        expect(r.site).toMatchObject({ key: hotel.norteSlug, name: "Hotel Norte", address: "Av. Norte 100" });
        expect(r.services.map((x: any) => x.service_id)).toEqual([hotel.norteDoble]);
        return call("check_stay_availability", { site: hotel.norteSlug, service_id: hotel.norteDoble, ...dates })(p);
      },
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ available: true, nights: 2, total: "$140.000", site: { name: "Hotel Norte" } });
        return say("En Hotel Norte hay doble, 2 noches, $140.000. ¿Me das tus datos?")(p);
      },
    ]);
    await s.turn("Ana Pérez, +56911112222, ana@example.com", [
      contact("+56911112222"),
      call("hold_stay", { site: hotel.norteSlug, service_id: hotel.norteDoble, ...dates }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ held: true, site: { name: "Hotel Norte", address: "Av. Norte 100" }, summary: { site: "Hotel Norte", nights: 2, total: "$140.000" } });
        return say("Te aparté la doble en Hotel Norte (Av. Norte 100), 2 noches, $140.000. ¿La confirmo?")(p);
      },
    ]);
    await s.turn("Sí", [call("confirm_booking", (p) => ({ booking_id: bookingId(p) })), say("Confirmada.")]);

    const conv = await s.conversation();
    const [b] = await rows("SELECT id, location_id, conversation_id, status, unit_price, nights FROM bookings WHERE tenant_id = $1", [hotel.tenantId]);
    expect(b).toMatchObject({ location_id: hotel.norteLocation, conversation_id: conv.id, status: "confirmed", unit_price: 70000, nights: 2 });

    await s.turn("Cámbiala del 14 al 17", [
      call("check_stay_availability", { site: hotel.norteSlug, service_id: hotel.norteDoble, check_in: "2026-12-14", check_out: "2026-12-17", guests: 2 }),
      call("reschedule_stay", { booking_id: b.id, check_in: "2026-12-14", check_out: "2026-12-17" }),
      (p) => {
        expect(lastToolResult(p)).toMatchObject({ rescheduled: true, summary: { site: "Hotel Norte", nights: 3, total: "$210.000" } });
        return call("list_my_bookings", {})(p);
      },
      (p) => {
        expect(lastToolResult(p).bookings.map((x: any) => x.site)).toEqual(["Hotel Norte"]);
        return say("Listo.")(p);
      },
    ]);
    const live = (await rows("SELECT id, location_id, nights FROM bookings WHERE status = 'confirmed'"))[0];
    expect(live).toMatchObject({ location_id: hotel.norteLocation, nights: 3 });
    await s.turn("Cancélala", [call("cancel_booking", { booking_id: live.id }), say("Cancelada.")]);
    expect(await rows("SELECT 1 FROM bookings WHERE status = 'confirmed'")).toEqual([]);
    expectStablePrompt();
  });
});

// ---------- el modelo intenta salirse de la lista ----------

describe("claves fuera de la lista", () => {
  const BAD: [string, unknown][] = [
    ["la clave de otra empresa", "salon-demo"],
    ["una clave que no existe", "no-existe"],
    ["un uuid de sitio", AURORA_NORTE.location],
    ["mayúsculas y un caracter raro", "Aurora-Norte; DROP TABLE locations"],
    ["un número", 5],
    ["un objeto", { slug: AURORA_NORTE.slug }],
  ];

  it("el esquema ya excluye lo que no es de la lista; y si el modelo lo escribe igual, el servidor responde site_not_found sin tocar la agenda", async () => {
    const s = session(AURORA.slug);
    const results: any[] = [];
    const steps: Step[] = BAD.map(([, site]) =>
      call("check_availability", { site, service_id: AURORA.services.corteMujer, date: TUE, party_size: 1 }),
    );
    // cada paso revisa el resultado del anterior
    const script: Step[] = [
      steps[0],
      ...steps.slice(1).map((step): Step => (p) => {
        results.push(lastToolResult(p));
        return step(p);
      }),
      (p) => {
        results.push(lastToolResult(p));
        return call("hold_slot", { site: "salon-demo", service_id: AURORA.services.corteMujer, date: TUE, time: "11:00", party_size: 1 })(p);
      },
      (p) => {
        results.push(lastToolResult(p));
        return say("No puedo reservar ahí.")(p);
      },
    ];
    await s.turn("Resérvame en cualquier lado", script);
    expect(results).toHaveLength(BAD.length + 1);
    for (const r of results) expect(r).toEqual({ error: "site_not_found", message: "Sitio no encontrado" });
    expect((await s.calls()).every((c) => c.is_error)).toBe(true);
    expect(await rows("SELECT 1 FROM bookings")).toEqual([]);
    // el enum del turno no incluía ninguna de esas claves
    const keys = siteEnum(llm.calls[0], "check_availability");
    expect(keys).toEqual([AURORA.slug, AURORA_NORTE.slug]);
    for (const [, site] of BAD) expect(keys).not.toContain(site);
  });

  it("directo al manejador (sin el esquema): otra empresa, desconocida, uuid y sitio con chat apagado dan el mismo error", async () => {
    const ctx: ConversationContext = { tenantId: AURORA.tenant, locationId: AURORA.location, channel: "whatsapp", verifiedPhone: "+56912345678" };
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [AURORA_NORTE.location]);
    const input = { service_id: AURORA_NORTE.services.corteMujer, date: TUE, party_size: 1 };
    const errors: unknown[] = [];
    for (const site of ["salon-demo", "no-existe", AURORA_NORTE.location, AURORA_NORTE.slug]) {
      errors.push(await handleBookingTool(bookings, ctx, "check_availability", { ...input, site }));
      errors.push(await handleBookingTool(bookings, ctx, "list_services", { site }));
      errors.push(await handleBookingTool(bookings, ctx, "hold_slot", { ...input, time: "11:00", site }));
    }
    for (const e of errors) expect(e).toEqual({ error: "site_not_found", message: "Sitio no encontrado" });
    expect(await rows("SELECT 1 FROM bookings")).toEqual([]);
    // confirmar o cancelar la reserva de otro cliente sigue sin funcionar aunque sea de otro sitio
    await admin.query("UPDATE locations SET chat_enabled = true WHERE id = $1", [AURORA_NORTE.location]);
    const mine = await handleBookingTool(bookings, ctx, "hold_slot", { ...input, time: "11:00", site: AURORA_NORTE.slug, customer_name: "Ana" });
    expect(mine).toMatchObject({ held: true });
    const other: ConversationContext = { ...ctx, verifiedPhone: "+56999999999" };
    expect(await handleBookingTool(bookings, other, "cancel_booking", { booking_id: (mine as any).booking_id })).toMatchObject({ cancelled: false });
    expect(await handleBookingTool(bookings, other, "list_my_bookings", {})).toEqual({ bookings: [] });
  });

  it("una reserva en un sitio con el chat apagado igual nombra su sitio en list_my_bookings, confirm y cancel", async () => {
    const ctx: ConversationContext = { tenantId: AURORA.tenant, locationId: AURORA.location, channel: "whatsapp", verifiedPhone: "+56912345678" };
    const input = { service_id: AURORA_NORTE.services.corteMujer, date: TUE, party_size: 1, time: "11:00", site: AURORA_NORTE.slug, customer_name: "Ana" };
    const held = (await handleBookingTool(bookings, ctx, "hold_slot", input)) as any;
    expect(held).toMatchObject({ held: true });
    // ahora el hermano apaga su chat: sin claves de sitios en el turno, pero la reserva sigue siendo de Norte
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [AURORA_NORTE.location]);
    const confirmed = (await handleBookingTool(bookings, ctx, "confirm_booking", { booking_id: held.booking_id })) as any;
    expect(confirmed.summary.site).toBe("Aurora Norte");
    const list = (await handleBookingTool(bookings, ctx, "list_my_bookings", {})) as any;
    expect(list.bookings.map((b: any) => b.site)).toEqual(["Aurora Norte"]);
    const cancelled = (await handleBookingTool(bookings, ctx, "cancel_booking", { booking_id: held.booking_id })) as any;
    expect(cancelled.summary.site).toBe("Aurora Norte");
  });
});
