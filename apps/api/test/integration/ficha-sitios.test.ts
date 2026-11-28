import type Anthropic from "@anthropic-ai/sdk";
import { Business } from "@hablahora/contracts";
import { AgentRunner, BookingService, getAgentSettings, MemoryEmailSender, SITE_TOOLS as SITE_TOOL_NAMES, WebChatProcessor, withTenant } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { FAKE_MODEL, FakeLlm, say } from "../../../../test/support/fake-llm.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";
import { chatClient } from "../../../../test/support/web-chat.js";

/** Ficha por sitio, notas comunes de la empresa y sitios hermanos: persistencia, validación, RLS y prompt. */

const A = AURORA;
const N = AURORA_NORTE;
const CHAT_URL = "https://chat.hablahora.test";
const OTHER = { tenant: "c0c0c0c0-0000-4000-8000-000000000001", location: "c0c0c0c0-0000-4000-8000-000000000002", slug: "otro-negocio" };

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let chat: ReturnType<typeof chatClient>;
let now: Date;
const llm = new FakeLlm();

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: new MemoryEmailSender(),
  });
  auth = created.auth;
  authDb = created.pool;
  const clock = () => now;
  const runner = new AgentRunner({ db: app, bookings: new BookingService(app, clock), clock, model: FAKE_MODEL, llm: llm.client, chatPublicURL: CHAT_URL });
  server = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock },
    webChat: new WebChatProcessor({ db: app, runner, clock, log: { info() {}, warn() {}, error() {} } }),
  });
  chat = chatClient(server.app, A.slug);
});

/** Borra el negocio ajeno y lo que su chat dejó (para no afectar a otros archivos de tests). */
async function dropOther() {
  for (const t of ["llm_usage", "tool_calls", "conversation_messages", "conversations", "locations"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [OTHER.tenant]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [OTHER.tenant]);
}

afterAll(async () => {
  await dropOther();
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await dropOther();
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: A.tenant, slug: A.slug });
  // otro negocio, con su propia ficha y notas: nunca debe aparecer en Aurora
  await admin.query(
    `INSERT INTO tenants (id, name, business_type_id, modules, country, currency, agent_instructions)
     VALUES ($1, 'Peluquería Ajena', (SELECT id FROM business_types WHERE key = 'salon'), '{booking}', 'CL', 'CLP', 'NOTA-SECRETA-AJENA')`,
    [OTHER.tenant],
  );
  await admin.query(
    `INSERT INTO locations (id, tenant_id, name, timezone, address, phone, parking, web_chat_slug, chat_enabled)
     VALUES ($1, $2, 'Sucursal Ajena', 'America/Santiago', 'Calle Ajena 999', '+56 9 0000 0000', 'ESTACIONAMIENTO-AJENO', $3, true)`,
    [OTHER.location, OTHER.tenant, OTHER.slug],
  );
  now = DateTime.fromISO("2026-10-12T12:00", { zone: A.timezone }).toJSDate();
  llm.reset();
});

afterEach(() => expect(llm.stepErrors).toEqual([]));

async function as(who: keyof typeof AURORA_USERS) {
  const b = browser(server.app);
  await b.signIn(AURORA_USERS[who].email, DEV_PASSWORD);
  const request = (method: "GET" | "PATCH", url: string, payload?: unknown, site?: string) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, origin: ORIGIN, ...(site ? { "x-location-id": site } : {}) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  return {
    get: (site?: string) => request("GET", "/api/merchant/business", undefined, site),
    patch: (payload: unknown, site?: string) => request("PATCH", "/api/merchant/business", payload, site),
  };
}

const FICHA_A = {
  phone: "+56 2 2111 1111",
  directions: "Frente al metro Los Leones.",
  parking: "Estacionamiento subterráneo gratis.",
  publicHours: "Lunes a sábado de 9 a 19 h.",
  website: "https://aurora.example/providencia",
  social: "@aurora.providencia",
};

describe("ficha del sitio y notas de la empresa: persistencia y validación", () => {
  it("guarda la ficha por sitio y no se mezcla entre sitios", async () => {
    const v = await as("valeria");
    const res = await v.patch(FICHA_A);
    expect(res.statusCode).toBe(200);
    expect(Business.parse(res.json())).toMatchObject(FICHA_A);

    const norte = Business.parse((await v.get(N.location)).json());
    expect(norte).toMatchObject({ phone: null, directions: null, parking: null, publicHours: null, website: null, social: null });
    expect((await v.patch({ phone: "+56 2 2222 2222" }, N.location)).json().phone).toBe("+56 2 2222 2222");
    expect(Business.parse((await v.get()).json())).toMatchObject(FICHA_A);
  });

  it("el parche solo toca lo que trae", async () => {
    const v = await as("valeria");
    await v.patch(FICHA_A);
    const res = await v.patch({ parking: "Sin estacionamiento." });
    expect(res.json()).toMatchObject({ ...FICHA_A, parking: "Sin estacionamiento." });
    // null y vacío borran solo ese campo
    expect((await v.patch({ social: "   ", website: null })).json()).toMatchObject({ social: null, website: null, phone: FICHA_A.phone });
  });

  it("recorta espacios y un texto vacío queda sin dato", async () => {
    const v = await as("valeria");
    const res = await v.patch({ phone: "  +56 9 8765 4321  ", directions: "", companyInstructions: "  \n " });
    expect(res.json()).toMatchObject({ phone: "+56 9 8765 4321", directions: null, companyInstructions: null });
  });

  it("rechaza lo que pasa de los límites y campos desconocidos", async () => {
    const v = await as("valeria");
    for (const bad of [
      { phone: "1".repeat(41) },
      { directions: "x".repeat(401) },
      { parking: "x".repeat(301) },
      { publicHours: "x".repeat(401) },
      { website: `https://a.cl/${"x".repeat(300)}` },
      { social: "x".repeat(301) },
      { companyInstructions: "x".repeat(8001) },
      { companyInstructionsEn: "x".repeat(8001) },
      { fax: "123" },
    ]) {
      expect((await v.patch(bad)).statusCode, JSON.stringify(Object.keys(bad))).toBe(400);
    }
    // los límites exactos sí valen
    expect((await v.patch({ phone: "1".repeat(40), directions: "x".repeat(400), parking: "x".repeat(300), social: "x".repeat(300) })).statusCode).toBe(200);
    expect((await v.patch({ companyInstructions: "x".repeat(8000) })).statusCode).toBe(200);
  });

  it("el sitio web es una URL http o https sin usuario ni contraseña", async () => {
    const v = await as("valeria");
    for (const url of ["aurora.cl", "ftp://aurora.cl", "javascript:alert(1)", "https://usuario:clave@aurora.cl", "https://usuario@aurora.cl", "no es una url"]) {
      expect((await v.patch({ website: url })).statusCode, url).toBe(400);
    }
    for (const url of ["http://aurora.cl", "https://www.aurora.cl/sitio?x=1"]) {
      expect((await v.patch({ website: url })).json().website).toBe(url);
    }
  });

  it("las notas comunes valen para todos los sitios y solo las edita el administrador", async () => {
    const v = await as("valeria");
    const res = await v.patch({ companyInstructions: "Aceptamos tarjetas.", companyInstructionsEn: "We take cards." }, N.location);
    expect(res.json()).toMatchObject({ companyInstructions: "Aceptamos tarjetas.", companyInstructionsEn: "We take cards." });
    // se ven igual desde el otro sitio, y no tocaron las notas del sitio
    const providencia = Business.parse((await v.get()).json());
    expect(providencia).toMatchObject({ companyInstructions: "Aceptamos tarjetas.", companyInstructionsEn: "We take cards." });
    expect(providencia.agentInstructions).toContain("Av. Providencia");
    const { rows } = await admin.query("SELECT id, agent_instructions FROM tenants WHERE id = ANY($1) ORDER BY name", [[A.tenant, OTHER.tenant]]);
    expect(rows.find((r) => r.id === OTHER.tenant).agent_instructions).toBe("NOTA-SECRETA-AJENA");

    const c = await as("camila");
    expect((await c.get()).statusCode).toBe(200);
    expect((await c.patch({ companyInstructions: "Mía" })).statusCode).toBe(403);
    expect((await c.patch({ phone: "1" })).statusCode).toBe(403);
  });

  it("la base rechaza textos vacíos y fuera de tope aunque no pasen por la API", async () => {
    await expect(admin.query("UPDATE locations SET phone = '' WHERE id = $1", [A.location])).rejects.toThrow(/check/i);
    await expect(admin.query("UPDATE locations SET website = $2 WHERE id = $1", [A.location, "x".repeat(301)])).rejects.toThrow(/check/i);
    await expect(admin.query("UPDATE tenants SET agent_instructions = '' WHERE id = $1", [A.tenant])).rejects.toThrow(/check/i);
    await expect(admin.query("UPDATE tenants SET agent_instructions_en = $2 WHERE id = $1", [A.tenant, "x".repeat(8001)])).rejects.toThrow(/check/i);
  });
});

describe("configuración del agente: ficha, notas y sitios hermanos bajo RLS", () => {
  it("el sitio A ve su ficha, las notas comunes y a B como hermano; nada del otro negocio", async () => {
    const v = await as("valeria");
    await v.patch({ ...FICHA_A, companyInstructions: "Común ES", companyInstructionsEn: "Common EN" });
    await v.patch({ phone: "+56 2 2222 2222", publicName: "Aurora Norte Express" }, N.location);

    const s = (await withTenant(app, A.tenant, (tx) => getAgentSettings(tx, A.location)))!;
    expect(s).toMatchObject({ ...FICHA_A, address: expect.stringContaining("Providencia"), companyInstructions: "Común ES", companyInstructionsEn: "Common EN" });
    expect(s.siblings).toEqual([
      { name: "Aurora Norte Express", address: "Av. Recoleta 456, Recoleta, Santiago", phone: "+56 2 2222 2222", chatSlug: N.slug },
    ]);
    expect(JSON.stringify(s)).not.toMatch(/AJENA|Ajena|Calle Ajena/);

    const n = (await withTenant(app, A.tenant, (tx) => getAgentSettings(tx, N.location)))!;
    expect(n.phone).toBe("+56 2 2222 2222");
    expect(n.parking).toBeNull();
    expect(n.siblings!.map((x) => x.name)).toEqual(["Providencia"]);
    expect(n.companyInstructions).toBe("Común ES");
  });

  it("un sitio con el chat apagado no se lista como hermano", async () => {
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [N.location]);
    const s = (await withTenant(app, A.tenant, (tx) => getAgentSettings(tx, A.location)))!;
    expect(s.siblings).toEqual([]);
  });

  it("RLS: desde otro negocio no se leen los ajustes de un sitio ajeno ni se ven sus hermanos", async () => {
    expect(await withTenant(app, OTHER.tenant, (tx) => getAgentSettings(tx, A.location))).toBeNull();
    const own = (await withTenant(app, OTHER.tenant, (tx) => getAgentSettings(tx, OTHER.location)))!;
    expect(own).toMatchObject({ phone: "+56 9 0000 0000", parking: "ESTACIONAMIENTO-AJENO", companyInstructions: "NOTA-SECRETA-AJENA", siblings: [] });
  });
});

describe("el agente de un sitio", () => {
  const systemOf = async (slug: string, text = "¿Dónde están?") => {
    const sessionId = await chat.newSession(slug);
    llm.script = [say("Hola")];
    await chat.send(sessionId, text, slug);
    const params = llm.calls.at(-1)!;
    return { prompt: (params.system as Anthropic.TextBlockParam[]).map((b) => b.text).join("\n"), tools: params.tools as Anthropic.Tool[] };
  };

  it("el prompt del sitio A trae su ficha, las notas comunes y el enlace del hermano; nada ajeno", async () => {
    const v = await as("valeria");
    await v.patch({ ...FICHA_A, companyInstructions: "Aceptamos tarjetas en todos los sitios." });
    await v.patch({ publicName: "Aurora Norte Express" }, N.location);

    const { prompt } = await systemOf(A.slug);
    for (const text of [
      "Datos del sitio",
      "Av. Providencia 1234",
      FICHA_A.phone,
      FICHA_A.directions,
      FICHA_A.parking,
      FICHA_A.publicHours,
      FICHA_A.website,
      FICHA_A.social,
      "Información de la empresa (vale para todos sus sitios):\nAceptamos tarjetas en todos los sitios.",
      "Otros sitios de la empresa:",
      `- Aurora Norte Express (site: ${N.slug} · Dirección: Av. Recoleta 456, Recoleta, Santiago · Chat: ${CHAT_URL}/${N.slug})`,
      `parámetro \`site\` de list_services, check_availability y hold_slot`,
    ]) {
      expect(prompt).toContain(text);
    }
    expect(prompt.indexOf("Información de la empresa")).toBeLessThan(prompt.indexOf("Información del negocio ("));
    expect(prompt).not.toMatch(/AJENA|Ajena|otro-negocio|Calle Ajena/);

    // desde el hermano, el sitio A es el "otro" y no se ve la ficha de A como propia
    const norte = await systemOf(N.slug);
    expect(norte.prompt).toContain(`${CHAT_URL}/${A.slug}`);
    expect(norte.prompt).not.toContain(FICHA_A.parking);
    expect(norte.prompt).not.toMatch(/AJENA|Ajena/);
  });

  it("el otro negocio solo ve lo suyo", async () => {
    const { prompt } = await systemOf(OTHER.slug);
    expect(prompt).toContain("ESTACIONAMIENTO-AJENO");
    expect(prompt).toContain("NOTA-SECRETA-AJENA");
    expect(prompt).not.toContain("Otros sitios de la empresa");
    expect(prompt).not.toMatch(/Providencia|Aurora Norte|salon-aurora/);
  });

  it("sin ficha ni notas comunes, el sitio solo suma su dirección y la lista de hermanos", async () => {
    const { prompt } = await systemOf(A.slug);
    expect(prompt).toMatch(/Datos del sitio \(Providencia\):[^\n]*\n[^\n]*\n- Dirección: [^\n]*\n\n/);
    expect(prompt).not.toMatch(/- (Teléfono|Cómo llegar|Estacionamiento|Horario de atención|Sitio web|Redes):/);
    expect(prompt).not.toContain("Información de la empresa");
  });

  // lo que no puede aparecer en ninguna herramienta, con o sin varios sitios: negocio, sitio por id, teléfono, ids de sitio
  const FORBIDDEN = /location|tenant|branch|sucursal|wa_phone|phone_number|site_id|sitio|location_id|tenant_id/i;
  // además, nada que identifique al negocio, al cliente o al usuario, ni ids en general...
  const IDENTITY = /phone|telefono|business|negocio|empresa|company|customer|cliente|user|(^|_)id$|Id$|ids$|Ids$/i;
  // ...salvo los parámetros que ya son legítimos, uno por uno (herramienta.parámetro): ids de cosas que el propio cliente
  // ve (reserva, servicio, profesional, pedido) y los datos de contacto que el cliente dicta en la conversación
  const ALLOWED_IDENTITY = new Set([
    "save_customer_contact.phone",
    "save_customer_contact.customer_name",
    "hold_slot.customer_name",
    "hold_stay.customer_name",
  ]);
  const ALLOWED_ID_PARAM = /^(booking|service|resource|order|item|option|room)_ids?$/;
  const identityProps = (tool: string, props: string[]) =>
    props.filter((p) => IDENTITY.test(p) && !ALLOWED_IDENTITY.has(`${tool}.${p}`) && !ALLOWED_ID_PARAM.test(p));
  const SITE_TOOLS = [...SITE_TOOL_NAMES];

  it("la regla de parámetros prohibidos rechaza teléfono, negocio e ids de sitio", () => {
    expect(identityProps("hold_slot", ["phone", "business_id", "customerId", "user_id", "tenant_id", "booking_id", "date"])).toEqual(["phone", "business_id", "customerId", "user_id", "tenant_id"]);
    expect(identityProps("save_customer_contact", ["phone", "name"])).toEqual([]);
  });

  it("con varios sitios, solo existe `site` (enum de claves públicas) y solo en las herramientas por sitio; nada de ids, negocio ni teléfono", async () => {
    const { tools, prompt } = await systemOf(A.slug);
    expect(tools.length).toBeGreaterThan(0);
    // las claves permitidas son un subconjunto de las listadas en el prompt (hermanos con enlace) más la del propio sitio
    const listed = [...prompt.matchAll(/\(site: ([a-z0-9-]+)/g)].map((m) => m[1]);
    expect(listed).toEqual([N.slug]);
    for (const t of tools) {
      const props = Object.keys((t.input_schema as any).properties ?? {});
      expect(props.filter((p) => FORBIDDEN.test(p)), t.name).toEqual([]);
      expect(identityProps(t.name, props), t.name).toEqual([]);
      const siteProps = props.filter((p) => /site/i.test(p));
      if (SITE_TOOLS.includes(t.name)) {
        expect(siteProps, t.name).toEqual(["site"]);
        const site = (t.input_schema as any).properties.site;
        expect(site.type).toBe("string");
        expect(site.enum).toEqual([A.slug, ...listed]);
        for (const k of site.enum) expect([A.slug, ...listed]).toContain(k);
        expect((t.input_schema as any).required ?? []).not.toContain("site");
      } else {
        expect(siteProps, t.name).toEqual([]);
      }
      // ningún parámetro lleva un id de sitio o de negocio ni uuid de ejemplo
      expect(JSON.stringify(t.input_schema)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/);
    }
    // una clave de otro negocio o de un sitio sin chat no está en la lista
    for (const t of tools.filter((x) => SITE_TOOLS.includes(x.name))) {
      expect(JSON.stringify((t.input_schema as any).properties.site.enum)).not.toContain(OTHER.slug);
    }
  });

  it("un negocio de un solo sitio no tiene `site` en ninguna herramienta ni habla de otros sitios", async () => {
    const { tools, prompt } = await systemOf(OTHER.slug);
    expect(tools.length).toBeGreaterThan(0);
    expect(JSON.stringify(tools)).not.toMatch(/"site"/);
    for (const t of tools) expect(Object.keys((t.input_schema as any).properties ?? {}).filter((p) => FORBIDDEN.test(p) || /site/i.test(p)), t.name).toEqual([]);
    expect(prompt).not.toMatch(/Otros sitios de la empresa|parámetro `site`/);
  });

  it("si el hermano apaga su chat, deja de estar en la lista y en las claves", async () => {
    await admin.query("UPDATE locations SET chat_enabled = false WHERE id = $1", [N.location]);
    const { tools, prompt } = await systemOf(A.slug);
    expect(JSON.stringify(tools)).not.toMatch(/"site"/);
    expect(prompt).not.toContain("Otros sitios de la empresa");
  });
});
