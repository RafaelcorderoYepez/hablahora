import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { platform, withPlatformWrite } from "../../src/index.js";
import { IDS, seed } from "../../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

// Rubros, planes y ajustes de la plataforma: app_user solo lee; escribe únicamente
// dentro de withPlatformWrite (SET LOCAL ROLE platform_writer).

let admin: pg.Pool;
let app: pg.Pool;
const PREFIX = `pw-${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 1 }); // una sola conexión: se ve si el rol se filtra
  await seed(admin);
});
afterAll(async () => {
  await admin.query("DELETE FROM plans WHERE name LIKE $1", [`${PREFIX}%`]);
  await admin.query("DELETE FROM business_types WHERE key LIKE $1", [`${PREFIX}%`]);
  await app.end();
  await admin.end();
});

const denied = { code: "42501" };

describe("app_user sin escritura directa", () => {
  it("INSERT, UPDATE y DELETE directos sobre las tres tablas fallan con 42501", async () => {
    const statements = [
      `INSERT INTO plans (name) VALUES ('${PREFIX}-directo')`,
      "UPDATE plans SET name = name",
      "DELETE FROM plans WHERE false",
      `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults)
         VALUES ('${PREFIX}-directo', 'x', 'x', 'staff', '{}', '{}')`,
      "UPDATE business_types SET name_es = name_es",
      "DELETE FROM business_types WHERE false",
      "INSERT INTO platform_settings DEFAULT VALUES",
      "UPDATE platform_settings SET default_model = default_model",
      "DELETE FROM platform_settings WHERE false",
    ];
    for (const sql of statements) await expect(app.query(sql), sql).rejects.toMatchObject(denied);
  });

  it("el SELECT sigue funcionando", async () => {
    for (const t of ["plans", "business_types", "platform_settings"]) {
      expect((await app.query(`SELECT * FROM ${t}`)).rows.length).toBeGreaterThan(0);
    }
  });

  it("sin SET ROLE explícito no hereda los permisos (INHERIT FALSE)", async () => {
    await expect(app.query("UPDATE plans SET name = name")).rejects.toMatchObject(denied);
    const { rows } = await admin.query(
      `SELECT inherit_option, set_option FROM pg_auth_members m
         JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
        WHERE r.rolname = 'platform_writer' AND u.rolname = 'app_user'`,
    );
    expect(rows[0]).toEqual({ inherit_option: false, set_option: true });
  });
});

describe("withPlatformWrite", () => {
  it("escribe las tres tablas con SET LOCAL ROLE y el rol no se filtra", async () => {
    await withPlatformWrite(app, async (tx) => {
      expect((await tx.query("SELECT current_user u")).rows[0].u).toBe("platform_writer");
      await tx.query(`INSERT INTO plans (name) VALUES ('${PREFIX}-plan')`);
      await tx.query(`UPDATE plans SET max_locations = 2 WHERE name = '${PREFIX}-plan'`);
      await tx.query(
        `INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, defaults)
         VALUES ('${PREFIX}-rubro', 'x', 'x', 'staff', '{}', '{}')`,
      );
      await tx.query("UPDATE platform_settings SET updated_at = now()");
      await tx.query(`DELETE FROM business_types WHERE key = '${PREFIX}-rubro'`);
      await tx.query(`DELETE FROM plans WHERE name = '${PREFIX}-plan'`);
    });
    // misma conexión del pool (max: 1): vuelve a ser app_user
    expect((await app.query("SELECT current_user u")).rows[0].u).toBe("app_user");
    await expect(app.query("UPDATE plans SET name = name")).rejects.toMatchObject(denied);
  });

  it("tras un error la transacción se deshace y el rol tampoco se filtra", async () => {
    await expect(
      withPlatformWrite(app, async (tx) => {
        await tx.query(`INSERT INTO plans (name) VALUES ('${PREFIX}-revertido')`);
        throw new Error("falla");
      }),
    ).rejects.toThrow("falla");
    expect((await admin.query("SELECT 1 FROM plans WHERE name = $1", [`${PREFIX}-revertido`])).rowCount).toBe(0);
    expect((await app.query("SELECT current_user u")).rows[0].u).toBe("app_user");
  });

  it("platform_writer no toca tablas de negocio", async () => {
    for (const sql of [
      "SELECT 1 FROM bookings",
      "SELECT 1 FROM customers",
      "SELECT 1 FROM conversations",
      "INSERT INTO bookings DEFAULT VALUES",
      "INSERT INTO customers DEFAULT VALUES",
      "DELETE FROM bookings",
    ]) {
      await expect(withPlatformWrite(app, (tx) => tx.query(sql)), sql).rejects.toMatchObject(denied);
    }
  });

  it("las seis operaciones de plataforma funcionan con el pool de app_user", async () => {
    const plan = await platform.savePlan(app, null, {
      name: `${PREFIX}-plan2`,
      maxConversationsPerMonth: 10,
      maxActiveStaff: 2,
      maxLocations: 1,
      isDefault: false,
    });
    await platform.deletePlan(app, plan.id);
    const type = await platform.saveBusinessType(app, null, {
      key: `${PREFIX}-tipo`,
      nameEs: "Prueba",
      nameEn: "Test",
      bookingModel: "staff",
      staffLabel: { es: { one: "Persona", other: "Personas" }, en: { one: "Person", other: "People" } },
      defaults: {
        hours: { weekdays: [1], start: "09:00", end: "17:00" },
        policies: { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 30, cancelCutoffMin: 120, autoConfirm: true },
        chat: { palette: "pacific" },
        services: [],
      },
      isActive: true,
      sortOrder: 99,
      hiddenPages: [],
    } as any);
    await platform.deleteBusinessType(app, type.id);
    const before = await platform.getDefaultModel(app);
    await platform.setDefaultModel(app, before);
    const privacy = await platform.getPrivacy(app);
    await platform.setPrivacy(app, { es: privacy.es, en: privacy.en }, new Date());
  });
});

// El registro de accesos de soporte es solo de añadir: app_user lo lee y le agrega filas, nada más.
describe("support_access_log: solo añadir", () => {
  it("app_user puede añadir y leer, pero no modificar ni borrar", async () => {
    await app.query("INSERT INTO support_access_log (tenant_id, user_id, reason) VALUES ($1, $2, $3)", [IDS.tenantA, `${PREFIX}-u`, "revisar un reclamo"]);
    const { rows } = await app.query("SELECT count(*)::int AS n FROM support_access_log WHERE user_id = $1", [`${PREFIX}-u`]);
    expect(rows[0].n).toBe(1);
    await expect(app.query("UPDATE support_access_log SET reason = 'otro motivo' WHERE user_id = $1", [`${PREFIX}-u`])).rejects.toMatchObject(denied);
    await expect(app.query("DELETE FROM support_access_log WHERE user_id = $1", [`${PREFIX}-u`])).rejects.toMatchObject(denied);
    await expect(app.query("TRUNCATE support_access_log")).rejects.toMatchObject(denied);
    await admin.query("DELETE FROM support_access_log WHERE user_id = $1", [`${PREFIX}-u`]);
  });
});
