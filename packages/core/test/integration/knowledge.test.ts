import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBusinessRecords, KnowledgeError, KnowledgeService, MerchantError, platform, withTenant } from "../../src/index.js";
import type { FetchedPage } from "../../src/knowledge/fetch.js";
import { ADMIN_URL, APP_URL } from "../../../../test/support/global-setup.js";

/**
 * Base de conocimiento contra Postgres real con el rol sin BYPASSRLS. Los otros tests comparten la base:
 * nada de conteos absolutos; todo se filtra por negocio o por id.
 */

let admin: pg.Pool;
let app: pg.Pool;
let now = new Date("2026-11-26T12:00:00Z");
const clock = () => now;
const logged: unknown[][] = [];
const logger = { error: (...a: unknown[]) => void logged.push(a) };

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", name));
const html = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main><p>${body}</p></main></body></html>`;

// descargas simuladas: url → página o error
const pages = new Map<string, FetchedPage | Error>();
let fetchCalls: string[] = [];
const fetcher = async (url: string): Promise<FetchedPage> => {
  fetchCalls.push(url);
  const r = pages.get(url);
  if (!r) throw new KnowledgeError("knowledge_fetch_failed", "la página no respondió");
  if (r instanceof Error) throw r;
  return r;
};
const page = (body: string, mime = "text/html; charset=utf-8"): FetchedPage => ({ bytes: Buffer.from(body), mime, finalUrl: "https://x.test/" });

let svc: KnowledgeService;
let A: { tenantId: string; locationId: string; location2: string };
let B: { tenantId: string; locationId: string };
const tenants: string[] = [];
const planIds: string[] = [];

async function newPlan(max: number | null) {
  const { rows } = await admin.query("INSERT INTO plans (name, max_knowledge_sources) VALUES ($1, $2) RETURNING id", [`Test conocimiento ${randomUUID()}`, max]);
  planIds.push(rows[0].id);
  return rows[0].id as string;
}

async function newBusiness(planId: string) {
  const r = await createBusinessRecords(admin, {
    name: "Conocimiento",
    country: "CL",
    timezone: "America/Santiago",
    locale: "es",
    slug: `conocimiento-${randomUUID().slice(0, 8)}`,
    organizationId: randomUUID(),
    planId,
  });
  tenants.push(r.tenantId);
  return r;
}

async function addLocation(tenantId: string) {
  const { rows } = await admin.query(
    "INSERT INTO locations (tenant_id, name, timezone, web_chat_slug) VALUES ($1, 'Segundo', 'America/Santiago', $2) RETURNING id",
    [tenantId, `seg-${randomUUID().slice(0, 8)}`],
  );
  return rows[0].id as string;
}

const q = async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows;

async function note(tenantId: string, title: string, text: string, locationId?: string) {
  return svc.createNote(tenantId, { title, text, locationId });
}
const titles = async (tenantId: string, locationId: string, query: string) => (await svc.search(tenantId, locationId, query)).map((p) => p.source);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  svc = new KnowledgeService({ db: app, fetcher, clock, logger });
  const unlimited = await newPlan(null);
  const a = await newBusiness(unlimited);
  A = { ...a, location2: await addLocation(a.tenantId) };
  B = await newBusiness(unlimited);
});

afterAll(async () => {
  for (const id of tenants) {
    await admin.query("DELETE FROM knowledge_chunks WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM booking_policies WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM locations WHERE tenant_id = $1", [id]);
    await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  }
  for (const id of planIds) await admin.query("DELETE FROM plans WHERE id = $1", [id]);
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  now = new Date("2026-11-26T12:00:00Z");
  pages.clear();
  fetchCalls = [];
  logged.length = 0;
  for (const t of [A.tenantId, B.tenantId]) {
    await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = $1", [t]); // los fragmentos caen en cascada
  }
});

describe("texto pegado", () => {
  it("se indexa al momento y queda lista", async () => {
    const s = await note(A.tenantId, "Políticas", "Se puede cancelar hasta 24 horas antes.\n\nNo se aceptan mascotas.");
    expect(s).toMatchObject({
      kind: "note",
      title: "Políticas",
      status: "ready",
      error: null,
      locationId: null,
      autoSync: false,
      nextSyncAt: null,
      charCount: "Se puede cancelar hasta 24 horas antes.\n\nNo se aceptan mascotas.".length,
      chunkCount: 1,
      syncFailures: 0,
    });
    expect(s.lastSyncedAt).toBe(now.toISOString());
    expect((await q("SELECT content_hash FROM knowledge_sources WHERE id = $1", [s.id]))[0].content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("texto vacío o demasiado largo", async () => {
    await expect(note(A.tenantId, "x", "  \n ")).rejects.toMatchObject({ reason: "knowledge_empty" });
    await expect(note(A.tenantId, "x", "a ".repeat(200_001))).rejects.toMatchObject({ reason: "knowledge_too_large" });
  });

  it("un sitio de otro negocio no vale", async () => {
    await expect(note(A.tenantId, "x", "hola", B.locationId)).rejects.toMatchObject({ code: "not_found", reason: "location_not_found" });
    await expect(note(A.tenantId, "x", "hola", randomUUID())).rejects.toMatchObject({ reason: "location_not_found" });
  });
});

describe("archivos", () => {
  it("registrar (processing) y procesar un PDF", async () => {
    const buf = fixture("carta.pdf");
    const s = await svc.registerFile(A.tenantId, { title: "Carta", filename: "carta.pdf", mime: "application/pdf", bytes: buf.length });
    expect(s).toMatchObject({ kind: "file", status: "processing", filename: "carta.pdf", sourceBytes: buf.length, chunkCount: 0, lastSyncedAt: null });
    const done = await svc.processFile(A.tenantId, s.id, buf);
    expect(done).toMatchObject({ status: "ready", error: null, chunkCount: 1 });
    expect((await svc.getText(A.tenantId, s.id)).text).toContain("Estacionamiento gratis");
    expect(await titles(A.tenantId, A.locationId, "estacionamiento")).toEqual(["Carta"]);
  });

  it("Word, texto y HTML subidos", async () => {
    for (const [title, filename, mime, bytes, word] of [
      ["Políticas", "politicas.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", fixture("politicas.docx"), "cancelar"],
      ["Notas", "notas.md", "text/markdown", Buffer.from("# Notas\n\nHorario especial en Navidad"), "navidad"],
      ["Página", "pagina.html", "text/html", Buffer.from(html("Mi página", "Aceptamos tarjetas")), "tarjetas"],
    ] as const) {
      const s = await svc.registerFile(A.tenantId, { title, filename, mime, bytes: bytes.length });
      expect((await svc.processFile(A.tenantId, s.id, bytes))?.status).toBe("ready");
      expect(await titles(A.tenantId, A.locationId, word)).toContain(title);
    }
  });

  it("un PDF sin texto o protegido queda 'failed' con un motivo claro", async () => {
    const sin = await svc.registerFile(A.tenantId, { title: "Escaneado", filename: "e.pdf", mime: "application/pdf", bytes: 500 });
    expect(await svc.processFile(A.tenantId, sin.id, fixture("sin-texto.pdf"))).toMatchObject({
      status: "failed",
      error: "no tiene texto (¿es una imagen escaneada?)",
      chunkCount: 0,
    });
    const pw = await svc.registerFile(A.tenantId, { title: "Protegido", filename: "p.pdf", mime: "application/pdf", bytes: 500 });
    expect((await svc.processFile(A.tenantId, pw.id, fixture("protegido.pdf")))?.error).toBe("el PDF está protegido con contraseña");
    expect(logged).toHaveLength(0); // son errores esperados, no fallos del sistema
  });

  it("el contenido no coincide con el nombre: queda 'failed'", async () => {
    const s = await svc.registerFile(A.tenantId, { title: "Falso", filename: "falso.pdf", mime: "application/pdf", bytes: 20 });
    const r = await svc.processFile(A.tenantId, s.id, Buffer.from("esto no es un pdf"));
    expect(r).toMatchObject({ status: "failed", error: "formato no soportado" });
  });

  it("al registrar: tipo no soportado, vacío y demasiado grande", async () => {
    await expect(svc.registerFile(A.tenantId, { title: "x", filename: "foto.png", mime: "image/png", bytes: 10 })).rejects.toMatchObject({ reason: "knowledge_unsupported_type" });
    await expect(svc.registerFile(A.tenantId, { title: "x", filename: "a.txt", mime: "text/plain", bytes: 0 })).rejects.toMatchObject({ reason: "knowledge_empty" });
    await expect(svc.registerFile(A.tenantId, { title: "x", filename: "a.pdf", mime: "application/pdf", bytes: 10 * 1024 * 1024 + 1 })).rejects.toMatchObject({ reason: "knowledge_too_large" });
    expect(await svc.list(A.tenantId)).toHaveLength(0);
  });

  it("si borran la fuente mientras se procesa, no pasa nada", async () => {
    let id = "";
    const racing = new KnowledgeService({
      db: app,
      clock,
      logger,
      fetcher: async () => {
        await svc.remove(A.tenantId, id); // la borran mientras se descarga
        return page(html("Hola", "texto"));
      },
    });
    const l = await racing.registerLink(A.tenantId, { url: "https://carrera.test/", autoSync: true });
    id = l.id;
    expect(await racing.processLink(A.tenantId, id)).toBeNull();
    await expect(racing.processLink(A.tenantId, id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    expect(logged).toHaveLength(0);
  });

  it("un error inesperado deja un mensaje genérico y el detalle va al log", async () => {
    const broken = new KnowledgeService({
      db: app,
      clock,
      logger,
      parse: { timeoutMs: 20_000 },
      fetcher: async () => {
        throw new Error("ECONNRESET 10.1.2.3 host-interno.local");
      },
    });
    const l = await broken.registerLink(A.tenantId, { url: "https://publico.test/x", autoSync: false });
    const r = await broken.processLink(A.tenantId, l.id);
    expect(r?.status).toBe("failed");
    expect(r?.error).toBe("no se pudo procesar. Inténtalo de nuevo más tarde.");
    expect(r?.error).not.toMatch(/10\.1|interno|ECONN/);
    expect(logged).toHaveLength(1);
  });
});

describe("enlaces", () => {
  const URL1 = "https://negocio.test/menu";

  it("registrar: processing, título por defecto, sin credenciales ni fragmento", async () => {
    const s = await svc.registerLink(A.tenantId, { url: `${URL1}#seccion`, autoSync: true });
    expect(s).toMatchObject({ kind: "link", status: "processing", title: "negocio.test/menu", url: URL1, autoSync: true, nextSyncAt: null });
    await expect(svc.registerLink(A.tenantId, { url: "https://u:p@negocio.test/", autoSync: true })).rejects.toMatchObject({ reason: "knowledge_url_blocked" });
    await expect(svc.registerLink(A.tenantId, { url: "http://127.0.0.1/", autoSync: true })).rejects.toMatchObject({ reason: "knowledge_url_blocked" });
    await expect(svc.registerLink(A.tenantId, { url: "ftp://negocio.test/", autoSync: true })).rejects.toMatchObject({ reason: "knowledge_url_blocked" });
    await expect(svc.registerLink(A.tenantId, { url: "no es url", autoSync: true })).rejects.toMatchObject({ reason: "knowledge_url_blocked" });
    expect(await svc.list(A.tenantId)).toHaveLength(1);
  });

  it("procesar: ready, título tomado de la página, próxima lectura en 24 h", async () => {
    pages.set(URL1, page(html("Nuestro menú", "Pizza margarita y ensalada")));
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: true });
    const r = await svc.processLink(A.tenantId, s.id);
    expect(r).toMatchObject({ status: "ready", title: "Nuestro menú", error: null, syncFailures: 0 });
    expect(r?.lastSyncedAt).toBe(now.toISOString());
    expect(r?.nextSyncAt).toBe(new Date(now.getTime() + 24 * 3600_000).toISOString());
    expect(await titles(A.tenantId, A.locationId, "pizza")).toEqual(["Nuestro menú"]);
  });

  it("un título escrito por el negocio no se reemplaza; sin autoSync no hay próxima lectura", async () => {
    pages.set(URL1, page(html("Otro título", "Contenido")));
    const s = await svc.registerLink(A.tenantId, { url: URL1, title: "Mi menú", autoSync: false });
    const r = await svc.processLink(A.tenantId, s.id);
    expect(r).toMatchObject({ title: "Mi menú", status: "ready", autoSync: false, nextSyncAt: null });
  });

  it("PDF y texto plano por enlace", async () => {
    pages.set("https://negocio.test/carta.pdf", { bytes: fixture("carta.pdf"), mime: "application/pdf", finalUrl: "x" });
    pages.set("https://negocio.test/t.txt", page("Reglas del local: silencio", "text/plain"));
    for (const u of ["https://negocio.test/carta.pdf", "https://negocio.test/t.txt"]) {
      const s = await svc.registerLink(A.tenantId, { url: u, autoSync: false });
      expect((await svc.processLink(A.tenantId, s.id))?.status).toBe("ready");
    }
    expect((await svc.search(A.tenantId, A.locationId, "silencio"))).toHaveLength(1);
  });

  it("falla: motivo claro, sync_failures y reintento al día siguiente; a los 3 fallos se pausa", async () => {
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: true });
    const r1 = await svc.processLink(A.tenantId, s.id); // sin página: "la página no respondió"
    expect(r1).toMatchObject({ status: "failed", error: "la página no respondió", syncFailures: 1, autoSync: true });
    expect(r1?.nextSyncAt).toBe(new Date(now.getTime() + 24 * 3600_000).toISOString());
    const r2 = await svc.processLink(A.tenantId, s.id);
    expect(r2).toMatchObject({ syncFailures: 2, autoSync: true });
    const r3 = await svc.processLink(A.tenantId, s.id);
    expect(r3).toMatchObject({ status: "failed", syncFailures: 3, autoSync: false, nextSyncAt: null, error: "la página no respondió" });
    // pausado: ya no aparece entre los pendientes
    now = new Date(now.getTime() + 3 * 24 * 3600_000);
    expect((await svc.dueSources(500)).map((d) => d.id)).not.toContain(s.id);
    // una lectura manual que funciona lo reactiva
    pages.set(URL1, page(html("Menú", "Hola")));
    const ok = await svc.resync(A.tenantId, s.id);
    expect(ok).toMatchObject({ status: "ready", syncFailures: 0, autoSync: true, error: null });
    expect(ok?.nextSyncAt).not.toBeNull();
  });

  it("un enlace sin autoSync no cuenta fallos ni se pausa", async () => {
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: false });
    for (let i = 0; i < 4; i++) await svc.processLink(A.tenantId, s.id);
    expect(await svc.get(A.tenantId, s.id)).toMatchObject({ status: "failed", syncFailures: 0, autoSync: false });
  });

  it("falla por contenido no válido (imagen de la página sin texto)", async () => {
    pages.set(URL1, page("<html><body><script>x()</script></body></html>"));
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: false });
    expect(await svc.processLink(A.tenantId, s.id)).toMatchObject({ status: "failed", error: "no tiene texto que se pueda leer" });
  });

  it("volver a leer sin cambios no reindexa; con cambios reemplaza los fragmentos", async () => {
    pages.set(URL1, page(html("Menú", "Pizza margarita")));
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: true });
    await svc.processLink(A.tenantId, s.id);
    const ids1 = (await q("SELECT id FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [s.id])).map((r) => r.id);

    now = new Date(now.getTime() + 24 * 3600_000);
    const same = await svc.resync(A.tenantId, s.id);
    expect(same?.lastSyncedAt).toBe(now.toISOString());
    expect((await q("SELECT id FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [s.id])).map((r) => r.id)).toEqual(ids1);

    pages.set(URL1, page(html("Menú", "Hamburguesa con papas")));
    const changed = await svc.resync(A.tenantId, s.id);
    expect(changed?.status).toBe("ready");
    const ids2 = (await q("SELECT id FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [s.id])).map((r) => r.id);
    expect(ids2).not.toEqual(ids1);
    expect(await titles(A.tenantId, A.locationId, "pizza")).toEqual([]);
    expect(await titles(A.tenantId, A.locationId, "hamburguesa")).toEqual(["Menú"]);
  });

  it("una fuente lista sigue buscable mientras se vuelve a leer; una fallida pasa a processing", async () => {
    pages.set(URL1, page(html("Menú", "Pizza")));
    const s = await svc.registerLink(A.tenantId, { url: URL1, autoSync: false });
    await svc.processLink(A.tenantId, s.id);
    expect((await svc.beginResync(A.tenantId, s.id)).status).toBe("ready");
    pages.delete(URL1);
    await svc.processLink(A.tenantId, s.id); // falla
    expect((await svc.get(A.tenantId, s.id)).status).toBe("failed");
    expect((await svc.beginResync(A.tenantId, s.id)).status).toBe("processing");
    await expect(svc.resync(A.tenantId, (await note(A.tenantId, "n", "hola")).id)).rejects.toMatchObject({ code: "unprocessable" });
  });
});

describe("límite del plan", () => {
  it("el motor corta al llegar al máximo, cuenta todas las fuentes y 'ilimitado' no corta", async () => {
    const two = await newPlan(2);
    const t = await newBusiness(two);
    try {
      await svc.createNote(t.tenantId, { title: "1", text: "uno" });
      await svc.registerLink(t.tenantId, { url: "https://x.test/", autoSync: false });
      await expect(svc.createNote(t.tenantId, { title: "3", text: "tres" })).rejects.toMatchObject({ code: "conflict", reason: "plan_limit_knowledge", details: { max: 2 } });
      await expect(svc.registerFile(t.tenantId, { title: "3", filename: "a.txt", mime: "text/plain", bytes: 3 })).rejects.toMatchObject({ reason: "plan_limit_knowledge" });
      await expect(svc.registerLink(t.tenantId, { url: "https://y.test/", autoSync: false })).rejects.toBeInstanceOf(MerchantError);
      // borrar una libera un lugar
      const [first] = await svc.list(t.tenantId);
      await svc.remove(t.tenantId, first.id);
      await svc.createNote(t.tenantId, { title: "3", text: "tres" });
      // el límite es por negocio
      await svc.createNote(A.tenantId, { title: "a1", text: "a" });
      await svc.createNote(A.tenantId, { title: "a2", text: "a" });
      await svc.createNote(A.tenantId, { title: "a3", text: "a" });
    } finally {
      await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = $1", [t.tenantId]);
    }
  });

  it("altas simultáneas no pasan del límite", async () => {
    const three = await newPlan(3);
    const t = await newBusiness(three);
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => svc.createNote(t.tenantId, { title: `n${i}`, text: `texto ${i}` })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect((await svc.list(t.tenantId))).toHaveLength(3);
  });

  it("el plan guarda el límite; si no se indica al editar, queda como estaba", async () => {
    const created = await platform.savePlan(admin, null, { name: `Plan ${randomUUID()}`, maxConversationsPerMonth: 10, maxActiveStaff: 2, maxLocations: 1, maxKnowledgeSources: 7, isDefault: false });
    planIds.push(created.id);
    expect(created.maxKnowledgeSources).toBe(7);
    const edited = await platform.savePlan(admin, created.id, { name: created.name, maxConversationsPerMonth: 20, maxActiveStaff: 2, maxLocations: 1, isDefault: false });
    expect(edited).toMatchObject({ maxConversationsPerMonth: 20, maxKnowledgeSources: 7 });
    expect((await platform.savePlan(admin, created.id, { name: created.name, maxConversationsPerMonth: 20, maxActiveStaff: 2, maxLocations: 1, maxKnowledgeSources: null, isDefault: false })).maxKnowledgeSources).toBeNull();
  });

  it("los planes sembrados traen 5 y 25 fuentes", async () => {
    const rows = await q("SELECT name, max_knowledge_sources FROM plans WHERE name IN ('Inicial', 'Profesional') ORDER BY name");
    for (const r of rows) expect(r.max_knowledge_sources).toBe(r.name === "Inicial" ? 5 : 25);
  });
});

describe("aislamiento entre negocios (RLS)", () => {
  it("B no ve, no busca, no lee ni toca las fuentes de A", async () => {
    const s = await note(A.tenantId, "Secreto de A", "La clave del almacén es mandarina");
    await note(B.tenantId, "Cosa de B", "Vendemos zapatos");
    expect(await titles(B.tenantId, B.locationId, "mandarina")).toEqual([]);
    expect(await titles(B.tenantId, A.locationId, "mandarina")).toEqual([]); // ni con el sitio de A
    expect((await svc.list(B.tenantId)).map((x) => x.title)).toEqual(["Cosa de B"]);
    await expect(svc.get(B.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.getText(B.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.update(B.tenantId, s.id, { title: "hackeado" })).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.remove(B.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.processLink(B.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    expect((await svc.get(A.tenantId, s.id)).title).toBe("Secreto de A");
  });

  it("sin negocio fijado, la app no ve ninguna fila; con otro negocio fijado, tampoco las de A", async () => {
    await note(A.tenantId, "De A", "texto de A");
    expect((await app.query("SELECT * FROM knowledge_sources")).rows).toHaveLength(0);
    expect((await app.query("SELECT * FROM knowledge_chunks")).rows).toHaveLength(0);
    const seenByB = await withTenant(app, B.tenantId, async (tx) => (await tx.query("SELECT * FROM knowledge_chunks WHERE tenant_id = $1", [A.tenantId])).rows);
    expect(seenByB).toHaveLength(0);
    // ni escribir con el tenant de otro
    await expect(
      withTenant(app, B.tenantId, (tx) =>
        tx.query("INSERT INTO knowledge_sources (tenant_id, kind, title) VALUES ($1, 'note', 'colado')", [A.tenantId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("un sitio de otro negocio no se puede usar como alcance al editar", async () => {
    const s = await note(A.tenantId, "n", "hola");
    await expect(svc.update(A.tenantId, s.id, { locationId: B.locationId })).rejects.toMatchObject({ reason: "location_not_found" });
    expect((await svc.get(A.tenantId, s.id)).locationId).toBeNull();
  });
});

describe("alcance: un sitio o toda la empresa", () => {
  it("la fuente de un sitio solo aparece en ese sitio; la de la empresa, en todos", async () => {
    await note(A.tenantId, "Solo sitio 1", "Piscina temperada en la azotea", A.locationId);
    await note(A.tenantId, "Para todos", "Piscina municipal cerca");
    expect((await titles(A.tenantId, A.locationId, "piscina")).sort()).toEqual(["Para todos", "Solo sitio 1"]);
    expect(await titles(A.tenantId, A.location2, "piscina")).toEqual(["Para todos"]);
    expect(await svc.hasReadySources(A.tenantId, A.location2)).toBe(true);
    expect((await svc.list(A.tenantId, { locationId: A.location2 })).map((s) => s.title)).toEqual(["Para todos"]);
    expect(await svc.list(A.tenantId)).toHaveLength(2);
  });

  it("hasReadySources: solo con fuentes listas del sitio o de la empresa", async () => {
    expect(await svc.hasReadySources(A.tenantId, A.locationId)).toBe(false);
    const f = await svc.registerFile(A.tenantId, { title: "f", filename: "f.txt", mime: "text/plain", bytes: 3, locationId: A.locationId });
    expect(await svc.hasReadySources(A.tenantId, A.locationId)).toBe(false); // processing
    await svc.processFile(A.tenantId, f.id, Buffer.from("hola"));
    expect(await svc.hasReadySources(A.tenantId, A.locationId)).toBe(true);
    expect(await svc.hasReadySources(A.tenantId, A.location2)).toBe(false);
    expect(await svc.hasReadySources(B.tenantId, B.locationId)).toBe(false);
  });

  it("cambiar el alcance mueve también los fragmentos", async () => {
    const s = await note(A.tenantId, "Móvil", "El gimnasio abre temprano", A.locationId);
    expect(await titles(A.tenantId, A.location2, "gimnasio")).toEqual([]);
    const moved = await svc.update(A.tenantId, s.id, { locationId: A.location2 });
    expect(moved.locationId).toBe(A.location2);
    expect(await titles(A.tenantId, A.locationId, "gimnasio")).toEqual([]);
    expect(await titles(A.tenantId, A.location2, "gimnasio")).toEqual(["Móvil"]);
    expect((await q("SELECT DISTINCT location_id FROM knowledge_chunks WHERE source_id = $1", [s.id])).map((r) => r.location_id)).toEqual([A.location2]);
    const all = await svc.update(A.tenantId, s.id, { locationId: null, title: "  Nuevo título " });
    expect(all).toMatchObject({ locationId: null, title: "Nuevo título" });
    expect(await titles(A.tenantId, A.locationId, "gimnasio")).toEqual(["Nuevo título"]);
    expect((await q("SELECT count(*)::int AS n FROM knowledge_chunks WHERE source_id = $1 AND location_id IS NULL", [s.id]))[0].n).toBe(1);
  });

  it("borrar un sitio borra sus fuentes", async () => {
    const loc = await addLocation(A.tenantId);
    const s = await note(A.tenantId, "Del sitio", "texto", loc);
    await admin.query("DELETE FROM locations WHERE id = $1", [loc]);
    expect(await q("SELECT 1 FROM knowledge_sources WHERE id = $1", [s.id])).toHaveLength(0);
    expect(await q("SELECT 1 FROM knowledge_chunks WHERE source_id = $1", [s.id])).toHaveLength(0);
  });
});

describe("búsqueda", () => {
  it("acentos: 'menu' encuentra 'menú' y al revés; ñ", async () => {
    await note(A.tenantId, "Carta", "Nuestro menú del día incluye postre de piña y ñoquis");
    expect(await titles(A.tenantId, A.locationId, "menu")).toEqual(["Carta"]);
    expect(await titles(A.tenantId, A.locationId, "MENÚ")).toEqual(["Carta"]);
    expect(await titles(A.tenantId, A.locationId, "pina")).toEqual(["Carta"]);
    expect(await titles(A.tenantId, A.locationId, "ñoquis")).toEqual(["Carta"]);
  });

  it("raíces: 'reservas' encuentra 'reserva' y 'reservar'", async () => {
    await note(A.tenantId, "Reservas", "Para hacer una reserva escribe al chat");
    expect(await titles(A.tenantId, A.locationId, "¿Cómo hago reservas?")).toEqual(["Reservas"]);
    expect(await titles(A.tenantId, A.locationId, "quiero reservar")).toEqual(["Reservas"]);
  });

  it("inglés: consulta y documento", async () => {
    await note(A.tenantId, "Parking", "We offer free parking and hot breakfasts for all guests");
    expect(await titles(A.tenantId, A.locationId, "Is there free parking?")).toEqual(["Parking"]);
    expect(await titles(A.tenantId, A.locationId, "breakfast")).toEqual(["Parking"]);
  });

  it("prefijo: 'estacion' encuentra 'estacionamiento'", async () => {
    await note(A.tenantId, "Auto", "Hay estacionamiento para clientes");
    expect(await titles(A.tenantId, A.locationId, "estacion")).toEqual(["Auto"]);
  });

  it("OR entre términos y el que más coincide va primero", async () => {
    await note(A.tenantId, "Solo gatos", "Aceptamos gatos en todas las habitaciones");
    await note(A.tenantId, "Gatos y perros", "Aceptamos gatos y también perros pequeños");
    await note(A.tenantId, "Solo perros", "Los perros grandes no pueden entrar");
    await note(A.tenantId, "Otra cosa", "El desayuno es a las ocho");
    const found = await titles(A.tenantId, A.locationId, "gatos perros");
    expect(found).toHaveLength(3);
    expect(found[0]).toBe("Gatos y perros");
    expect(found).not.toContain("Otra cosa");
  });

  it("hasta 5 pasajes de 1.200 caracteres como máximo, con título y sourceId", async () => {
    for (let i = 0; i < 8; i++) await note(A.tenantId, `Fuente ${i}`, `Información sobre el jardín número ${i}. ` + "x".repeat(100));
    const found = await svc.search(A.tenantId, A.locationId, "jardín");
    expect(found).toHaveLength(5);
    expect(await svc.search(A.tenantId, A.locationId, "jardín", { limit: 2 })).toHaveLength(2);
    for (const p of found) {
      expect(p.text.length).toBeLessThanOrEqual(1200);
      expect(p.source).toMatch(/^Fuente \d$/);
      expect(p.sourceId).toMatch(/^[0-9a-f-]{36}$/);
    }
    // un texto largo se parte en fragmentos y cada pasaje respeta el tope
    await note(A.tenantId, "Largo", ("La terraza tiene vista al mar. " + "relleno ".repeat(30) + "\n\n").repeat(40));
    for (const p of await svc.search(A.tenantId, A.locationId, "terraza")) expect(p.text.length).toBeLessThanOrEqual(1200);
  });

  it("sin términos o sin coincidencias: lista vacía", async () => {
    await note(A.tenantId, "X", "algo de texto");
    for (const query of ["", "   ", "?¿!", "a", "zzzzinexistente"]) expect(await svc.search(A.tenantId, A.locationId, query)).toEqual([]);
  });

  it("sanea operadores de tsquery y SQL: sin errores ni coincidencias de más", async () => {
    await note(A.tenantId, "Uno", "El gato duerme en el sofá");
    await note(A.tenantId, "Dos", "El perro corre en el parque");
    for (const evil of [
      "' | & ! ( ) :*",
      "gato' OR 1=1 --",
      "gato:* & !perro",
      "(gato | perro",
      "gato <-> sofá",
      "'; DROP TABLE knowledge_sources; --",
      "gato\\",
      "\u0000gato",
      "!!!&&&|||",
      "a:*",
    ]) {
      const found = await titles(A.tenantId, A.locationId, evil);
      expect(found.length).toBeLessThanOrEqual(2);
    }
    // "gato' OR 1=1 --" solo busca gato (y 'or' es palabra vacía): no devuelve "Dos"
    expect(await titles(A.tenantId, A.locationId, "gato' OR 1=1 --")).toEqual(["Uno"]);
    expect((await titles(A.tenantId, A.locationId, "gato:* & !perro")).sort()).toEqual(["Dos", "Uno"]); // sin '!': es gato OR perro
    expect((await q("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1", [A.tenantId]))[0].n).toBe(2);
  });

  it("solo fuentes 'ready': processing y failed no se devuelven", async () => {
    const f = await svc.registerFile(A.tenantId, { title: "Pendiente", filename: "p.txt", mime: "text/plain", bytes: 10 });
    expect(await titles(A.tenantId, A.locationId, "pendiente")).toEqual([]);
    await svc.processFile(A.tenantId, f.id, Buffer.from("contenido pendiente de revisar"));
    expect(await titles(A.tenantId, A.locationId, "pendiente")).toEqual(["Pendiente"]);
    // una que quedó fallida (con fragmentos viejos) deja de buscarse
    await admin.query("UPDATE knowledge_sources SET status = 'failed' WHERE id = $1", [f.id]);
    expect(await titles(A.tenantId, A.locationId, "pendiente")).toEqual([]);
    await admin.query("UPDATE knowledge_sources SET status = 'processing' WHERE id = $1", [f.id]);
    expect(await titles(A.tenantId, A.locationId, "pendiente")).toEqual([]);
  });

  const URL_CARTA = "https://negocio.test/carta-viernes";
  it("un enlace que ya se había leído sigue buscable si la relectura falla (o está en curso); uno que nunca se leyó, no", async () => {
    pages.set(URL_CARTA, page(html("Carta", "Hay pizza margarita los viernes")));
    const s = await svc.registerLink(A.tenantId, { url: URL_CARTA, autoSync: false });
    await svc.processLink(A.tenantId, s.id);
    expect(await titles(A.tenantId, A.locationId, "pizza")).toEqual(["Carta"]);
    pages.delete(URL_CARTA);
    expect((await svc.processLink(A.tenantId, s.id))?.status).toBe("failed");
    expect(await titles(A.tenantId, A.locationId, "pizza")).toEqual(["Carta"]);
    expect(await svc.hasReadySources(A.tenantId, A.locationId)).toBe(true);
    expect((await svc.beginResync(A.tenantId, s.id)).status).toBe("processing");
    expect(await titles(A.tenantId, A.locationId, "pizza")).toEqual(["Carta"]);
    // un enlace que nunca se leyó bien no tiene fragmentos: no cuenta
    const never = await svc.registerLink(B.tenantId, { url: URL_CARTA, autoSync: false });
    await svc.processLink(B.tenantId, never.id);
    expect((await svc.get(B.tenantId, never.id)).status).toBe("failed");
    expect(await svc.hasReadySources(B.tenantId, B.locationId)).toBe(false);
  });

  it("las palabras de solo una letra y las vacías no traen todo", async () => {
    await note(A.tenantId, "Unica", "Texto con una palabra rara: xilófono");
    expect(await titles(A.tenantId, A.locationId, "el la de y a")).toEqual([]);
  });
});

describe("texto extraído paginado", () => {
  it("se rearma sin el solape, por páginas de cualquier tamaño", async () => {
    const text = Array.from({ length: 120 }, (_, i) => `Párrafo ${i}: el niño comió piñas en la pastelería número ${i}.`).join("\n\n");
    const s = await note(A.tenantId, "Largo", text);
    expect(s.chunkCount).toBeGreaterThan(5);
    const whole = await svc.getText(A.tenantId, s.id, { limit: 100_000 });
    expect(whole).toEqual({ text, offset: 0, total: text.length });
    for (const size of [1, 77, 800, 1500, 7000]) {
      let out = "";
      for (let offset = 0; offset < s.charCount; offset += size) {
        const p = await svc.getText(A.tenantId, s.id, { offset, limit: size });
        expect(p.total).toBe(text.length);
        expect(p.text).toBe(text.slice(offset, offset + size));
        out += p.text;
      }
      expect(out).toBe(text);
    }
    expect(await svc.getText(A.tenantId, s.id, { offset: text.length + 5 })).toEqual({ text: "", offset: text.length + 5, total: text.length });
  });

  it("emoji y acentos viajan intactos", async () => {
    const text = "Café ☕ con 😀 y ñandú. ".repeat(200).trim();
    const s = await note(A.tenantId, "Unicode", text);
    expect((await svc.getText(A.tenantId, s.id, { limit: 100_000 })).text).toBe(text);
    expect((await svc.getText(A.tenantId, s.id, { offset: 801, limit: 400 })).text).toBe(text.slice(801, 1201));
  });
});

describe("editar el texto de una nota", () => {
  const OLD = "El estacionamiento cuesta dos mil pesos.\n\nLa piscina abre en verano.";
  const chunkRows = async (id: string) => q("SELECT position, text FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [id]);

  it("reemplaza los fragmentos: se busca el texto nuevo y ya no el viejo, con los conteos al día", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    const other = await note(A.tenantId, "Otra", "La lavandería funciona todo el año.");
    const otherChunks = await chunkRows(other.id);
    expect(await titles(A.tenantId, A.locationId, "estacionamiento")).toEqual(["Info"]);

    now = new Date("2026-11-27T09:00:00Z");
    const next = "Ahora hay ñoquis los jueves.\n\n" + "El niño comió piñas. ".repeat(150).trim();
    const upd = await svc.update(A.tenantId, s.id, { text: next });
    expect(upd).toMatchObject({ status: "ready", error: null, charCount: next.length, title: "Info", updatedAt: now.toISOString() });
    expect(upd.chunkCount).toBeGreaterThan(1);
    expect((await chunkRows(s.id)).length).toBe(upd.chunkCount);
    expect(await titles(A.tenantId, A.locationId, "estacionamiento")).toEqual([]);
    expect(await titles(A.tenantId, A.locationId, "ñoquis")).toEqual(["Info"]);
    expect(await svc.getNoteText(A.tenantId, s.id)).toBe(next);
    expect((await q("SELECT content_hash FROM knowledge_sources WHERE id = $1", [s.id]))[0].content_hash).toMatch(/^[0-9a-f]{64}$/);
    // la otra fuente no se tocó
    expect(await chunkRows(other.id)).toEqual(otherChunks);
    expect(await titles(A.tenantId, A.locationId, "lavandería")).toEqual(["Otra"]);
  });

  it("un texto igual no toca los fragmentos (ni sus ids)", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    const ids = await q("SELECT id FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [s.id]);
    const upd = await svc.update(A.tenantId, s.id, { text: `\r\n${OLD}  \n`, title: "Info 2" });
    expect(upd).toMatchObject({ title: "Info 2", chunkCount: s.chunkCount, charCount: s.charCount });
    expect(await q("SELECT id FROM knowledge_chunks WHERE source_id = $1 ORDER BY position", [s.id])).toEqual(ids);
  });

  it("solo notas: un archivo o un enlace no se editan (ni siquiera su título junto al texto)", async () => {
    const buf = Buffer.from("Horario especial en Navidad");
    const f = await svc.registerFile(A.tenantId, { title: "Notas", filename: "notas.md", mime: "text/markdown", bytes: buf.length });
    await svc.processFile(A.tenantId, f.id, buf);
    pages.set("https://x.test/p", page(html("Página", "Aceptamos tarjetas")));
    const l = await svc.registerLink(A.tenantId, { url: "https://x.test/p", autoSync: false });
    await svc.processLink(A.tenantId, l.id);
    for (const src of [await svc.get(A.tenantId, f.id), await svc.get(A.tenantId, l.id)]) {
      await expect(svc.update(A.tenantId, src.id, { text: "otro", title: "Cambio" })).rejects.toMatchObject({ code: "unprocessable", reason: "knowledge_not_editable" });
      await expect(svc.getNoteText(A.tenantId, src.id)).rejects.toMatchObject({ reason: "knowledge_not_editable" });
      expect((await svc.get(A.tenantId, src.id)).title).toBe(src.title);
    }
    // el título y el alcance de un archivo siguen editándose
    expect((await svc.update(A.tenantId, f.id, { title: "Nuevo" })).title).toBe("Nuevo");
  });

  it("texto vacío o demasiado largo se rechaza y deja la nota intacta", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    await expect(svc.update(A.tenantId, s.id, { text: " \n " })).rejects.toMatchObject({ reason: "knowledge_empty" });
    await expect(svc.update(A.tenantId, s.id, { text: "a ".repeat(200_001) })).rejects.toMatchObject({ reason: "knowledge_too_large" });
    expect(await svc.getNoteText(A.tenantId, s.id)).toBe(OLD);
  });

  it("cambiar texto y alcance a la vez deja los fragmentos nuevos en el alcance nuevo", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    await svc.update(A.tenantId, s.id, { text: "Texto nuevo del sitio dos", locationId: A.location2 });
    expect((await q("SELECT DISTINCT location_id FROM knowledge_chunks WHERE source_id = $1", [s.id]))).toEqual([{ location_id: A.location2 }]);
    expect(await titles(A.tenantId, A.locationId, "sitio")).toEqual([]);
    expect(await titles(A.tenantId, A.location2, "sitio")).toEqual(["Info"]);
  });

  it("no hay duplicados ni topes por texto: editar no cambia cuántas fuentes hay (el tope del plan cuenta fuentes)", async () => {
    const plan = await newPlan(2);
    const biz = await newBusiness(plan);
    const a = await svc.createNote(biz.tenantId, { title: "A", text: "mismo texto" });
    const b = await svc.createNote(biz.tenantId, { title: "B", text: "otro texto" });
    // con el plan lleno, editar sigue permitido (no agrega fuentes) y dos notas pueden tener el mismo texto
    const upd = await svc.update(biz.tenantId, b.id, { text: "mismo texto" });
    expect(upd.charCount).toBe("mismo texto".length);
    expect((await svc.list(biz.tenantId)).length).toBe(2);
    expect(await svc.getNoteText(biz.tenantId, a.id)).toBe("mismo texto");
  });

  it("ediciones concurrentes de la misma nota: gana una completa, sin mezclar fragmentos", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    const texts = Array.from({ length: 6 }, (_, i) => `Versión ${i}: ` + `palabra${i} `.repeat(300).trim());
    await Promise.all(texts.map((t) => svc.update(A.tenantId, s.id, { text: t })));
    const final = await svc.getNoteText(A.tenantId, s.id);
    expect(texts).toContain(final);
    const src = await svc.get(A.tenantId, s.id);
    expect(src.charCount).toBe(final.length);
    expect(src.chunkCount).toBe((await chunkRows(s.id)).length);
    expect(new Set((await chunkRows(s.id)).map((r) => r.position)).size).toBe(src.chunkCount);
  });

  it("quien busca mientras se edita ve el texto viejo o el nuevo, nunca la fuente vacía", async () => {
    const s = await note(A.tenantId, "Info", "marcador " + "relleno ".repeat(400));
    let stop = false;
    let empty = 0;
    const reader = (async () => {
      while (!stop) {
        if (!(await svc.search(A.tenantId, A.locationId, "marcador")).length) empty++;
        await new Promise((ok) => setTimeout(ok, 5));
      }
    })();
    try {
      for (let i = 0; i < 5; i++) await svc.update(A.tenantId, s.id, { text: `marcador ${i} ` + "relleno ".repeat(400 + i) });
    } finally {
      stop = true;
      await reader;
    }
    expect(empty).toBe(0);
  });

  it("otro negocio no puede leer ni editar la nota (404 uniforme) y no se altera", async () => {
    const s = await note(A.tenantId, "Info", OLD);
    await expect(svc.getNoteText(B.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.update(B.tenantId, s.id, { text: "intruso" })).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.getNoteText(A.tenantId, randomUUID())).rejects.toMatchObject({ reason: "knowledge_not_found" });
    expect(await svc.getNoteText(A.tenantId, s.id)).toBe(OLD);
  });
});

describe("borrar", () => {
  it("borra la fuente y sus fragmentos", async () => {
    const s = await note(A.tenantId, "Borrar", "texto ".repeat(500));
    expect((await q("SELECT count(*)::int AS n FROM knowledge_chunks WHERE source_id = $1", [s.id]))[0].n).toBeGreaterThan(1);
    await svc.remove(A.tenantId, s.id);
    expect((await q("SELECT count(*)::int AS n FROM knowledge_chunks WHERE source_id = $1", [s.id]))[0].n).toBe(0);
    await expect(svc.get(A.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
    await expect(svc.remove(A.tenantId, s.id)).rejects.toMatchObject({ reason: "knowledge_not_found" });
  });
});

describe("tareas periódicas (funciones SECURITY DEFINER)", () => {
  const link = async (tenantId: string, nextSyncAt: Date | null, o: { status?: string; autoSync?: boolean } = {}) => {
    const s = await svc.registerLink(tenantId, { url: `https://t.test/${randomUUID()}`, autoSync: true });
    await admin.query("UPDATE knowledge_sources SET status = $3, auto_sync = $4, next_sync_at = $2 WHERE id = $1", [
      s.id,
      nextSyncAt,
      o.status ?? "ready",
      o.autoSync ?? true,
    ]);
    return s.id;
  };
  const min = (n: number) => new Date(now.getTime() + n * 60_000);

  it("knowledge_sources_due: vencidos, en orden, con límite, de todos los negocios, solo (tenant_id, id)", async () => {
    const a = await link(A.tenantId, min(-30));
    const b = await link(B.tenantId, min(-60));
    const c = await link(A.tenantId, min(-10));
    const future = await link(A.tenantId, min(90));
    const paused = await link(A.tenantId, min(-100), { autoSync: false });
    const failedButActive = await link(A.tenantId, min(-5), { status: "failed" });
    const stillProcessing = await link(A.tenantId, min(-200), { status: "processing" });
    const note_ = await note(A.tenantId, "no es enlace", "hola");
    await admin.query("UPDATE knowledge_sources SET next_sync_at = $2 WHERE id = $1", [note_.id, min(-300)]);

    const raw = await app.query("SELECT * FROM knowledge_sources_due($1, 500)", [now]);
    expect(raw.fields.map((f) => f.name)).toEqual(["tenant_id", "id"]);
    const mine = raw.rows.filter((r) => [a, b, c, future, paused, failedButActive, stillProcessing, note_.id].includes(r.id)).map((r) => r.id);
    expect(mine).toEqual([b, a, c, failedButActive]);
    expect(raw.rows.find((r) => r.id === b)).toEqual({ tenant_id: B.tenantId, id: b });

    // con límite
    const limited = await app.query("SELECT * FROM knowledge_sources_due($1, 1)", [now]);
    expect(limited.rows).toHaveLength(1);
    expect((await app.query("SELECT * FROM knowledge_sources_due($1, 0)", [now])).rows).toHaveLength(0);
    // el servicio lo expone con la misma forma
    expect((await svc.dueSources(500)).find((d) => d.id === a)).toEqual({ tenantId: A.tenantId, id: a });
    // más adelante, el futuro también vence
    now = min(120);
    expect((await svc.dueSources(500)).map((d) => d.id)).toContain(future);
  });

  it("la función no abre las tablas: sin negocio fijado, SELECT directo no ve nada", async () => {
    await link(A.tenantId, min(-1));
    expect((await app.query("SELECT id FROM knowledge_sources")).rows).toHaveLength(0);
    expect((await app.query("SELECT tenant_id, id FROM knowledge_sources_due(now(), 5)")).rows.length).toBeGreaterThan(0);
  });

  it("syncDue lee los enlaces que tocan y sigue aunque uno falle", async () => {
    pages.set("https://uno.test/", page(html("Uno", "primer enlace")));
    const ok = await svc.registerLink(A.tenantId, { url: "https://uno.test/", autoSync: true });
    const bad = await svc.registerLink(B.tenantId, { url: "https://roto.test/", autoSync: true });
    await admin.query("UPDATE knowledge_sources SET status = 'ready', next_sync_at = $2 WHERE id = ANY($1)", [[ok.id, bad.id], min(-1)]);
    const n = await svc.syncDue(500);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(await svc.get(A.tenantId, ok.id)).toMatchObject({ status: "ready", title: "Uno" });
    expect(await svc.get(B.tenantId, bad.id)).toMatchObject({ status: "failed", syncFailures: 1 });
    expect(fetchCalls).toContain("https://uno.test/");
  });

  it("knowledge_expire_stuck: solo las atascadas en processing pasan a failed, con su mensaje", async () => {
    const stuck = await svc.registerFile(A.tenantId, { title: "Atascada", filename: "a.pdf", mime: "application/pdf", bytes: 10 });
    const fresh = await svc.registerFile(A.tenantId, { title: "Reciente", filename: "b.pdf", mime: "application/pdf", bytes: 10 });
    const ready = await note(A.tenantId, "Lista", "hola");
    await admin.query("UPDATE knowledge_sources SET updated_at = $2 WHERE id = ANY($1)", [[stuck.id, ready.id], new Date(now.getTime() - 11 * 60_000)]);
    await admin.query("UPDATE knowledge_sources SET updated_at = $2 WHERE id = $1", [fresh.id, new Date(now.getTime() - 5 * 60_000)]);

    const raw = await app.query("SELECT knowledge_expire_stuck($1, 10) AS n", [now]);
    expect(raw.fields.map((f) => f.name)).toEqual(["n"]);
    expect(typeof raw.rows[0].n).toBe("number");
    expect(raw.rows[0].n).toBeGreaterThanOrEqual(1);

    expect(await svc.get(A.tenantId, stuck.id)).toMatchObject({ status: "failed", error: "Se interrumpió el procesamiento: vuelve a subirla." });
    expect((await svc.get(A.tenantId, fresh.id)).status).toBe("processing");
    expect((await svc.get(A.tenantId, ready.id)).status).toBe("ready");
    expect(await svc.expireStuck(10)).toBe(0); // ya no queda ninguna
  });
});

describe("esquema", () => {
  it("las restricciones rechazan datos inválidos", async () => {
    const bad = (sql: string, params: unknown[]) => admin.query(sql, params);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title) VALUES ($1, 'otro', 'x')", [A.tenantId])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title) VALUES ($1, 'note', '')", [A.tenantId])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title) VALUES ($1, 'note', $2)", [A.tenantId, "x".repeat(161)])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title, status) VALUES ($1, 'note', 'x', 'rara')", [A.tenantId])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title, url) VALUES ($1, 'link', 'x', $2)", [A.tenantId, "h".repeat(2049)])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO knowledge_sources (tenant_id, kind, title, char_count) VALUES ($1, 'note', 'x', -1)", [A.tenantId])).rejects.toThrow(/check/i);
    await expect(bad("INSERT INTO plans (name, max_knowledge_sources) VALUES ('cero', 0)", [])).rejects.toThrow(/check/i);
  });

  it("tsv_es y tsv_en se calculan solos", async () => {
    const s = await note(A.tenantId, "T", "Las reservas del jardín");
    const r = (await q("SELECT tsv_es::text AS es, tsv_en::text AS en FROM knowledge_chunks WHERE source_id = $1", [s.id]))[0];
    expect(r.es).toContain("reserv");
    expect(r.en).toContain("reserva");
  });
});
