import { BusinessTypeDefaults, roomTotal, tableTotal, validateDefaultsForModel } from "@hablahora/contracts";
import { createBusinessRecords } from "@hablahora/core";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_URL } from "../../../../test/support/global-setup.js";

/** Guarda de los rubros sembrados: cada uno es válido y da de alta un negocio completo (CL y US). */

const PREFIX = "seed-guard";
const COUNTRIES = [
  { country: "CL", currency: "CLP", timezone: "America/Santiago" },
  { country: "US", currency: "USD", timezone: "America/New_York" },
] as const;

let admin: pg.Pool;
const createdTenants: string[] = [];

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
});

afterAll(async () => {
  for (const id of createdTenants) {
    for (const table of ["service_resources", "services", "availability_rules", "resource_locations", "resources", "booking_policies", "locations"]) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
    }
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  await admin.end();
});

const seeded = async () => (await admin.query("SELECT * FROM business_types ORDER BY sort_order, key")).rows;

async function create(typeId: string, key: string, c: (typeof COUNTRIES)[number]) {
  const slug = `${PREFIX}-${key}-${c.country.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const r = await createBusinessRecords(admin, {
    name: `Guarda ${key} ${c.country}`,
    country: c.country,
    timezone: c.timezone,
    locale: "es",
    slug,
    organizationId: randomUUID(),
    businessTypeId: typeId,
    ownerName: "Dueño Guarda",
  });
  createdTenants.push(r.tenantId);
  return r;
}

/** Lee con el negocio como tenant; el pool admin salta RLS, así que además se filtra por tenant_id. */
async function inTenant<T>(tenantId: string, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

describe("rubros sembrados", () => {
  it("todos son válidos y consistentes", async () => {
    const types = await seeded();
    expect(types.length).toBeGreaterThan(0);
    for (const t of types) {
      const parsed = BusinessTypeDefaults.safeParse(t.defaults);
      expect(parsed.success, `${t.key}: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
      if (!parsed.success) continue;
      for (const lang of ["es", "en"] as const) {
        expect(t.staff_label[lang].one, `${t.key} staff_label ${lang}`).toBeTruthy();
        expect(t.staff_label[lang].other, `${t.key} staff_label ${lang}`).toBeTruthy();
      }
      expect(["staff", "table", "stay"]).toContain(t.booking_model);
      // lo que pide su modelo (horario y servicios, mesas o habitaciones)
      expect(validateDefaultsForModel(t.booking_model, parsed.data), t.key).toEqual([]);
      if (t.booking_model === "stay") expect(roomTotal(parsed.data.roomTypes), t.key).toBeGreaterThan(0);
      else if (t.booking_model === "table") expect(tableTotal(parsed.data.tables), t.key).toBeGreaterThan(0);
      else expect(parsed.data.tables ?? [], t.key).toHaveLength(0);
    }
  });

  it("cada rubro da de alta un negocio completo en Chile y en Estados Unidos", async () => {
    for (const t of await seeded()) {
      const defaults = BusinessTypeDefaults.parse(t.defaults);
      for (const c of COUNTRIES) {
        const { tenantId } = await create(t.id, t.key, c);
        await inTenant(tenantId, async (q) => {
          const tenant = (await q.query("SELECT currency FROM tenants WHERE id = $1", [tenantId])).rows[0];
          expect(tenant.currency, `${t.key} ${c.country}`).toBe(c.currency);

          const svc = (await q.query("SELECT name, price, resource_kind FROM services WHERE tenant_id = $1 ORDER BY name", [tenantId])).rows;
          // alojamiento: los "servicios" son los tipos de habitación (precio por noche)
          const offered =
            t.booking_model === "stay"
              ? (defaults.roomTypes ?? []).map((r) => ({ name: r.name, price: r.pricePerNight }))
              : (defaults.services ?? []);
          expect(svc, `${t.key} ${c.country}: servicios`).toHaveLength(offered.length);
          const kindOf = { staff: "staff", table: "table", stay: "room" } as const;
          for (const s of svc) expect(s.resource_kind, `${t.key}: tipo de servicio`).toBe(kindOf[t.booking_model as keyof typeof kindOf]);
          for (const d of offered) {
            const row = svc.find((s) => s.name === d.name);
            expect(row, `${t.key}: ${d.name}`).toBeTruthy();
            // el precio se toma de la moneda del negocio; sin precio en el rubro, queda vacío
            expect(row.price, `${t.key} ${d.name} ${c.currency}`).toBe(d.price ? d.price[c.currency] : null);
          }

          const res = (await q.query("SELECT kind FROM resources WHERE tenant_id = $1", [tenantId])).rows;
          if (t.booking_model === "staff") {
            expect(res.filter((r) => r.kind === "staff"), `${t.key}: profesional`).toHaveLength(1);
            const rules = await q.query("SELECT weekday FROM availability_rules WHERE tenant_id = $1", [tenantId]);
            expect(rules.rowCount, `${t.key}: horario`).toBeGreaterThan(0);
          } else if (t.booking_model === "stay") {
            expect(res.filter((r) => r.kind === "room"), `${t.key}: habitaciones`).toHaveLength(roomTotal(defaults.roomTypes));
            const rules = await q.query("SELECT 1 FROM availability_rules WHERE tenant_id = $1", [tenantId]);
            expect(rules.rowCount, `${t.key}: sin horario diario`).toBe(0);
          } else {
            const tables = res.filter((r) => r.kind === "table");
            expect(tables, `${t.key} ${c.country}: mesas`).toHaveLength(tableTotal(defaults.tables));
          }
        });
      }
    }
  });

  it("hotel-servicios: activo, con 4 servicios y 1 encargado", async () => {
    const t = (await seeded()).find((x) => x.key === "hotel-servicios");
    expect(t).toBeTruthy();
    expect(t.is_active).toBe(true);
    expect(t.booking_model).toBe("staff");
    expect(BusinessTypeDefaults.parse(t.defaults).hours?.weekdays).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const { tenantId } = await create(t.id, t.key, COUNTRIES[0]);
    await inTenant(tenantId, async (q) => {
      expect((await q.query("SELECT 1 FROM services WHERE tenant_id = $1", [tenantId])).rowCount).toBe(4);
      expect((await q.query("SELECT 1 FROM resources WHERE kind = 'staff' AND tenant_id = $1", [tenantId])).rowCount).toBe(1);
    });
  });
});
