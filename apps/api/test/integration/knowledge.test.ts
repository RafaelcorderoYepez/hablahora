import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { KnowledgeDetail, KnowledgeList, KnowledgeSource, Readiness } from "@hablahora/contracts";
import { KnowledgeService, MemoryEmailSender } from "@hablahora/core";
import { AURORA, AURORA_NORTE, seedAuroraNorte, seedSalonAurora } from "@hablahora/db";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { createBusiness } from "../../src/business-create.js";
import { runKnowledgeTick } from "../../src/knowledge-jobs.js";
import { knowledgeErrorStatus } from "../../src/routes/knowledge.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/**
 * API de la base de conocimiento (/api/merchant/knowledge): permisos, aislamiento entre negocios, subida de
 * archivos con cuerpo crudo, enlaces contra un servidor local, y el procesamiento en segundo plano.
 */

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "../../../../packages/core/test/fixtures", name));
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const KB = "/api/merchant/knowledge";

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let publicServer: ReturnType<typeof buildServer>; // con el servicio por defecto: no permite direcciones privadas
let localServer: ReturnType<typeof buildServer>; // con allowPrivateUrls: enlaces contra el servidor de prueba
let site: http.Server;
let siteUrl: string;
let pages: Record<string, { type: string; body: string }>;
let other: { tenantId: string; email: string; orgSlug: string };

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
  publicServer = buildServer({ auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN] } });
  const quiet = { error() {} };
  localServer = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], knowledge: new KnowledgeService({ db: app, allowPrivateUrls: true, logger: quiet }) },
  });
  site = http.createServer((req, res) => {
    const page = pages[req.url ?? "/"];
    if (!page) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": page.type }).end(page.body);
  });
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

  // un segundo negocio, con su dueño, para el aislamiento
  const slug = `kb-otro-${randomUUID().slice(0, 8)}`;
  const email = `${slug}@otro.test`;
  await auth.api.createUser({ body: { email, name: "Otra", password: DEV_PASSWORD } });
  const made = await createBusiness({ auth, authDb, db: app, consoleURL: ORIGIN }, { name: "Otro Negocio", slug, owner: { email, name: "Otra" } });
  other = { tenantId: made.tenantId, email, orgSlug: made.organizationId };
});

afterAll(async () => {
  await localServer.app.close();
  await publicServer.app.close();
  await new Promise((ok) => site.close(ok));
  const id = other.tenantId;
  for (const table of ["knowledge_chunks", "knowledge_sources", "booking_policies", "locations"]) {
    await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [id]);
  }
  await admin.query("DELETE FROM tenants WHERE id = $1", [id]);
  await authDb.query(`DELETE FROM member WHERE "organizationId" = $1`, [other.orgSlug]);
  await authDb.query(`DELETE FROM organization WHERE id = $1`, [other.orgSlug]);
  await authDb.query(`DELETE FROM "user" WHERE email = $1`, [other.email]);
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraNorte(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });
  await admin.query("DELETE FROM knowledge_sources WHERE tenant_id = ANY($1)", [[AURORA.tenant, other.tenantId]]);
  pages = {};
});

type Server = ReturnType<typeof buildServer>;

/** Consola con sesión; `origin: null` = sin cabecera de origen. */
async function login(server: Server, email: string, password = DEV_PASSWORD) {
  const b = browser(server.app);
  expect((await b.signIn(email, password)).statusCode).toBe(200);
  const send = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, origin: string | null = ORIGIN) =>
    server.app.inject({
      method,
      url,
      headers: { cookie: b.cookie, ...(origin ? { origin } : {}) },
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
  const upload = (query: string, body: Buffer | string, type: string, origin: string | null = ORIGIN) =>
    server.app.inject({
      method: "POST",
      url: `${KB}/files?${query}`,
      payload: body,
      headers: { cookie: b.cookie, "content-type": type, ...(origin ? { origin } : {}) },
    });
  return { cookie: b.cookie, send, upload, get: (u: string) => send("GET", u), post: (u: string, p: unknown = {}) => send("POST", u, p), patch: (u: string, p: unknown) => send("PATCH", u, p), del: (u: string) => send("DELETE", u) };
}
const valeria = (s: Server = publicServer) => login(s, AURORA_USERS.valeria.email); // merchant_admin
const camila = (s: Server = publicServer) => login(s, AURORA_USERS.camila.email); // staff
const otra = (s: Server = publicServer) => login(s, other.email);

const addNote = async (v: Awaited<ReturnType<typeof valeria>>, title: string, text: string, locationId?: string) => {
  const res = await v.post(`${KB}/notes`, { title, text, ...(locationId ? { locationId } : {}) });
  expect(res.statusCode).toBe(201);
  return KnowledgeSource.parse(res.json());
};
const row = async (id: string) => (await admin.query("SELECT * FROM knowledge_sources WHERE id = $1", [id])).rows[0];

describe("permisos", () => {
  it("anónimo: 401 en todo; sin origen de confianza: 403 en las escrituras", async () => {
    const anon = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
      publicServer.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as any } : {}) });
    const id = randomUUID();
    expect((await anon("GET", KB)).statusCode).toBe(401);
    expect((await anon("GET", `${KB}/${id}`)).statusCode).toBe(401);
    expect((await anon("POST", `${KB}/notes`, { title: "x", text: "y" })).statusCode).toBe(401);
    expect((await anon("POST", `${KB}/links`, { url: "https://x.test" })).statusCode).toBe(401);
    expect((await anon("PATCH", `${KB}/${id}`, { title: "x" })).statusCode).toBe(401);
    expect((await anon("DELETE", `${KB}/${id}`)).statusCode).toBe(401);
    // la subida también se rechaza antes de leer el cuerpo
    const up = await publicServer.app.inject({
      method: "POST",
      url: `${KB}/files?filename=a.txt`,
      payload: Buffer.alloc(11 * 1024 * 1024),
      headers: { origin: ORIGIN, "content-type": "text/plain" },
    });
    expect(up.statusCode).toBe(401);
  });

  it("guardia de origen: una escritura desde otro origen o sin origen se rechaza", async () => {
    const v = await valeria();
    for (const origin of ["https://malo.example", null]) {
      expect((await v.send("POST", `${KB}/notes`, { title: "x", text: "y" }, origin)).statusCode).toBe(403);
      expect((await v.upload("filename=a.txt", "hola", "text/plain", origin)).statusCode).toBe(403);
      expect((await v.send("POST", `${KB}/links`, { url: "https://x.test" }, origin)).json().error).toBe("forbidden_origin");
    }
    expect((await v.get(KB)).statusCode).toBe(200); // leer no pide origen
    expect(KnowledgeList.parse((await v.get(KB)).json()).items).toHaveLength(0);
  });

  it("el personal lee pero no escribe", async () => {
    const v = await valeria();
    const src = await addNote(v, "Políticas", "Se cancela hasta 24 horas antes.");
    const c = await camila();
    const list = KnowledgeList.parse((await c.get(KB)).json());
    expect(list.items.map((s) => s.title)).toEqual(["Políticas"]);
    expect(list.maxSources).toBe(25);
    const detail = KnowledgeDetail.parse((await c.get(`${KB}/${src.id}`)).json());
    expect(detail.text.text).toContain("24 horas");
    expect((await c.post(`${KB}/notes`, { title: "x", text: "y" })).statusCode).toBe(403);
    expect((await c.post(`${KB}/links`, { url: "https://x.test" })).statusCode).toBe(403);
    expect((await c.upload("filename=a.txt", "hola", "text/plain")).statusCode).toBe(403);
    expect((await c.patch(`${KB}/${src.id}`, { title: "otro" })).statusCode).toBe(403);
    expect((await c.post(`${KB}/${src.id}/resync`)).statusCode).toBe(403);
    expect((await c.del(`${KB}/${src.id}`)).statusCode).toBe(403);
    expect((await row(src.id)).title).toBe("Políticas");
  });
});

describe("aislamiento entre negocios y sitios", () => {
  it("otro negocio no ve, edita, vuelve a leer ni borra mis fuentes (404 knowledge_not_found)", async () => {
    const v = await valeria(localServer);
    pages["/m"] = { type: "text/html", body: "<html><body><p>Menú</p></body></html>" };
    const note = await addNote(v, "Mía", "Texto privado del salón");
    const link = KnowledgeSource.parse((await v.post(`${KB}/links`, { url: `${siteUrl}/m`, autoSync: false })).json());
    await localServer.background.idle();
    const o = await otra(localServer);
    expect(KnowledgeList.parse((await o.get(KB)).json()).items).toEqual([]);
    for (const id of [note.id, link.id]) {
      for (const res of [await o.get(`${KB}/${id}`), await o.patch(`${KB}/${id}`, { title: "robada" }), await o.post(`${KB}/${id}/resync`), await o.del(`${KB}/${id}`)]) {
        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ error: "not_found", reason: "knowledge_not_found" });
      }
    }
    expect((await row(note.id)).title).toBe("Mía");
    expect(await row(link.id)).toBeTruthy();
    // y yo no veo las de ellos
    await addNote(o, "Suya", "Texto del otro negocio");
    expect(KnowledgeList.parse((await v.get(KB)).json()).items.map((s) => s.title).sort()).toEqual(["127.0.0.1/m", "Mía"]);
  });

  it("un sitio de otro negocio se rechaza (listar, crear, mover)", async () => {
    const v = await valeria();
    const o = await otra();
    const foreign = (await admin.query("SELECT id FROM locations WHERE tenant_id = $1", [other.tenantId])).rows[0].id;
    const mine = await addNote(v, "Mía", "texto");
    for (const res of [
      await v.get(`${KB}?locationId=${foreign}`),
      await v.post(`${KB}/notes`, { title: "x", text: "y", locationId: foreign }),
      await v.post(`${KB}/links`, { url: "https://negocio.test/x", locationId: foreign }),
      await v.upload(`filename=a.txt&locationId=${foreign}`, "hola", "text/plain"),
      await v.patch(`${KB}/${mine.id}`, { locationId: foreign }),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().reason).toBe("location_not_found");
    }
    expect((await row(mine.id)).location_id).toBeNull();
    // un id que no es uuid
    expect((await v.get(`${KB}?locationId=no-es-uuid`)).statusCode).toBe(400);
    expect((await o.get(`${KB}/no-es-uuid`)).statusCode).toBe(404);
  });

  it("el alcance: GET ?locationId trae las del sitio y las de toda la empresa; PATCH mueve también los fragmentos", async () => {
    const v = await valeria();
    await addNote(v, "Todos", "para todos los sitios");
    const prov = await addNote(v, "Providencia", "solo providencia", AURORA.location);
    await addNote(v, "Norte", "solo norte", AURORA_NORTE.location);
    const titlesOf = async (loc?: string) => KnowledgeList.parse((await v.get(`${KB}${loc ? `?locationId=${loc}` : ""}`)).json()).items.map((s) => s.title).sort();
    expect(await titlesOf()).toEqual(["Norte", "Providencia", "Todos"]);
    expect(await titlesOf(AURORA.location)).toEqual(["Providencia", "Todos"]);
    expect(await titlesOf(AURORA_NORTE.location)).toEqual(["Norte", "Todos"]);

    const moved = await v.patch(`${KB}/${prov.id}`, { locationId: AURORA_NORTE.location, title: "Ahora en el norte" });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ title: "Ahora en el norte", locationId: AURORA_NORTE.location });
    const chunks = await admin.query("SELECT DISTINCT location_id FROM knowledge_chunks WHERE source_id = $1", [prov.id]);
    expect(chunks.rows).toEqual([{ location_id: AURORA_NORTE.location }]);
    const all = await v.patch(`${KB}/${prov.id}`, { locationId: null });
    expect(all.json().locationId).toBeNull();
    expect((await admin.query("SELECT DISTINCT location_id FROM knowledge_chunks WHERE source_id = $1", [prov.id])).rows).toEqual([{ location_id: null }]);
    // el Zod es estricto
    expect((await v.patch(`${KB}/${prov.id}`, { title: "x", kind: "link" })).statusCode).toBe(400);
    expect((await v.patch(`${KB}/${prov.id}`, { title: "" })).statusCode).toBe(400);
  });
});

describe("archivos", () => {
  it("PDF: 202 en processing y, en segundo plano, queda lista con su texto", async () => {
    const v = await valeria();
    const pdf = fixture("carta.pdf");
    const res = await v.upload("filename=carta.pdf&title=Carta%20de%20platos", pdf, PDF);
    expect(res.statusCode).toBe(202);
    const src = KnowledgeSource.parse(res.json());
    expect(src).toMatchObject({ kind: "file", status: "processing", title: "Carta de platos", filename: "carta.pdf", mime: PDF, sourceBytes: pdf.length });
    await publicServer.background.idle();
    const done = KnowledgeDetail.parse((await v.get(`${KB}/${src.id}`)).json());
    expect(done).toMatchObject({ status: "ready", error: null });
    expect(done.text.text).toContain("Estacionamiento gratis");
    expect(done.chunkCount).toBeGreaterThan(0);
  });

  it("Word, texto y Markdown; la ruta del nombre se quita y el título por defecto es el nombre del archivo", async () => {
    const v = await valeria();
    const word = await v.upload(`filename=${encodeURIComponent("C:\\docs\\..\\politicas.docx")}`, fixture("politicas.docx"), DOCX);
    expect(word.statusCode).toBe(202);
    expect(word.json()).toMatchObject({ filename: "politicas.docx", title: "politicas.docx" });
    const txt = await v.upload("filename=reglas.txt", "Prohibido fumar en el salón", "text/plain; charset=utf-8");
    const md = await v.upload("filename=nota.md", "# Nota\n\nHorario especial", "text/markdown");
    expect([txt.statusCode, md.statusCode]).toEqual([202, 202]);
    await publicServer.background.idle();
    for (const r of [word, txt, md]) expect((await v.get(`${KB}/${r.json().id}`)).json().status).toBe("ready");
    // nombre largo: se acorta a 160 conservando la extensión
    const long = await v.upload(`filename=${"a".repeat(240)}.txt`, "hola", "text/plain");
    expect(long.statusCode).toBe(202);
    expect(long.json().filename).toHaveLength(160);
    expect(long.json().filename.endsWith(".txt")).toBe(true);
    await publicServer.background.idle();
  });

  it("demasiado grande: 413 knowledge_too_large (10 MB), y no se registra nada", async () => {
    const v = await valeria();
    const res = await v.upload("filename=enorme.txt", Buffer.alloc(10 * 1024 * 1024 + 1, 0x61), "text/plain");
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ error: "too_large", reason: "knowledge_too_large" });
    const pdf = await v.upload("filename=enorme.pdf", Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(10 * 1024 * 1024)]), PDF);
    expect(pdf.statusCode).toBe(413);
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant])).rows[0].n).toBe(0);
  });

  it("el formato se comprueba por los primeros bytes: 415 knowledge_unsupported_type y no se registra", async () => {
    const v = await valeria();
    // dice PDF y no lo es; dice Word y es un PDF/otra cosa; ejecutable con nombre de texto
    for (const [filename, body, type] of [
      ["falso.pdf", "esto no es un pdf", PDF],
      ["falso.docx", "tampoco es un docx", DOCX],
      ["programa.exe", Buffer.from([0x4d, 0x5a, 0x90, 0x00]), "text/plain"],
    ] as const) {
      const res = await v.upload(`filename=${filename}`, body, type);
      expect(res.statusCode).toBe(415);
      expect(res.json()).toMatchObject({ error: "unsupported_media_type", reason: "knowledge_unsupported_type" });
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant])).rows[0].n).toBe(0);
  });

  it("tipos que no se aceptan: 415; sin nombre o con cuerpo vacío: error de validación", async () => {
    const v = await valeria();
    for (const type of ["image/png", "application/octet-stream", "application/zip", "text/html"]) {
      const res = await v.upload("filename=a.bin", "xxxx", type);
      expect(res.statusCode).toBe(415);
      expect(res.json().reason).toBe("knowledge_unsupported_type");
    }
    // un cuerpo JSON no es un archivo
    expect((await v.send("POST", `${KB}/files?filename=a.txt`, { hola: 1 })).statusCode).toBe(415);
    expect((await v.upload("title=sin%20nombre", "hola", "text/plain")).statusCode).toBe(400);
    expect((await v.upload("filename=a.txt&otra=1", "hola", "text/plain")).statusCode).toBe(400);
    const empty = await v.upload("filename=vacio.txt", "", "text/plain");
    expect([empty.statusCode, empty.json().reason]).toEqual([422, "knowledge_empty"]);
  });

  it("un PDF sin texto o dañado queda 'failed' con un motivo para el negocio (y el servidor sigue vivo)", async () => {
    const v = await valeria();
    const bad = await v.upload("filename=roto.pdf", fixture("roto.pdf"), PDF);
    const scan = await v.upload("filename=escaneo.pdf", fixture("sin-texto.pdf"), PDF);
    expect([bad.statusCode, scan.statusCode]).toEqual([202, 202]);
    await publicServer.background.idle();
    for (const r of [bad, scan]) {
      const s = (await v.get(`${KB}/${r.json().id}`)).json();
      expect(s.status).toBe("failed");
      expect(s.error).toEqual(expect.any(String));
    }
    expect((await v.get("/health")).statusCode).toBeDefined();
  });

  it("los parsers de cuerpo crudo no cambian al resto de las rutas (el logo y los JSON siguen igual)", async () => {
    const v = await valeria();
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
    const headers = (type: string) => ({ origin: ORIGIN, "content-type": type, cookie: v.cookie });
    const logo = await publicServer.app.inject({ method: "PUT", url: "/api/merchant/web-chat/logo", payload: png, headers: headers("image/png") });
    expect(logo.statusCode).toBe(200);
    // el logo sigue con su propio tope y su propio motivo
    const big = await publicServer.app.inject({ method: "PUT", url: "/api/merchant/web-chat/logo", payload: Buffer.alloc(300 * 1024, 1), headers: headers("image/png") });
    expect(big.statusCode).toBe(413);
    expect(big.json().reason).toBe("logo_too_large");
    // fuera de la base de conocimiento, un text/plain sigue siendo un texto que el contrato rechaza (no un archivo)
    const res = await publicServer.app.inject({ method: "POST", url: "/api/merchant/locations", payload: "hola", headers: headers("text/plain") });
    expect(res.statusCode).toBe(400);
    // y el PDF no es un tipo de ninguna otra ruta
    const pdf = await publicServer.app.inject({ method: "POST", url: "/api/merchant/locations", payload: "%PDF-1.4", headers: headers(PDF) });
    expect(pdf.statusCode).toBe(415);
  });
});

describe("enlaces", () => {
  it("una dirección privada se bloquea (knowledge_url_blocked) y no se registra", async () => {
    const v = await valeria(); // servidor sin allowPrivateUrls
    for (const url of ["http://127.0.0.1/x", "http://localhost/x", "http://169.254.169.254/latest/meta-data", "http://10.0.0.5/", "http://[::1]/", "http://192.168.1.1:8080/"]) {
      const res = await v.post(`${KB}/links`, { url, autoSync: false });
      expect(res.statusCode, url).toBe(422);
      expect(res.json()).toMatchObject({ error: "unprocessable", reason: "knowledge_url_blocked" });
    }
    // usuario y clave en la dirección: lo rechaza el contrato
    expect((await v.post(`${KB}/links`, { url: "https://usuario:clave@negocio.test/" })).statusCode).toBe(400);
    expect((await v.post(`${KB}/links`, { url: "ftp://negocio.test/" })).statusCode).toBe(400);
    expect((await v.post(`${KB}/links`, { url: "https://negocio.test/", extra: 1 })).statusCode).toBe(400);
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant])).rows[0].n).toBe(0);
  });

  it("flujo completo con un servidor local: 202, lista, volver a leer, borrar", async () => {
    const v = await valeria(localServer);
    pages["/menu"] = { type: "text/html; charset=utf-8", body: "<html><head><title>Nuestro menú</title></head><body><main><p>Pizza margarita los viernes</p></main></body></html>" };
    const res = await v.post(`${KB}/links`, { url: `${siteUrl}/menu`, autoSync: true });
    expect(res.statusCode).toBe(202);
    const src = KnowledgeSource.parse(res.json());
    expect(src).toMatchObject({ kind: "link", status: "processing", autoSync: true, url: `${siteUrl}/menu` });
    await localServer.background.idle();
    const done = KnowledgeDetail.parse((await v.get(`${KB}/${src.id}`)).json());
    expect(done).toMatchObject({ status: "ready", title: "Nuestro menú", syncFailures: 0 });
    expect(done.nextSyncAt).not.toBeNull();
    expect(done.text.text).toContain("Pizza margarita");

    // volver a leer: la página cambió
    pages["/menu"] = { type: "text/html", body: "<html><head><title>Nuestro menú</title></head><body><p>Hamburguesa con papas</p></body></html>" };
    const again = await v.post(`${KB}/${src.id}/resync`);
    expect(again.statusCode).toBe(202);
    await localServer.background.idle();
    expect((await v.get(`${KB}/${src.id}`)).json().text.text).toContain("Hamburguesa");

    // la página deja de responder: queda failed, pero conserva los fragmentos de la última lectura buena
    delete pages["/menu"];
    expect((await v.post(`${KB}/${src.id}/resync`)).statusCode).toBe(202);
    await localServer.background.idle();
    expect(await v.get(`${KB}/${src.id}`).then((r) => r.json())).toMatchObject({ status: "failed", chunkCount: 1, error: expect.any(String) });

    expect((await v.del(`${KB}/${src.id}`)).statusCode).toBe(204);
    expect((await v.get(`${KB}/${src.id}`)).statusCode).toBe(404);
    expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_chunks WHERE source_id = $1", [src.id])).rows[0].n).toBe(0);
  });

  it("volver a leer: solo enlaces (422) y no mientras ya se está leyendo (409)", async () => {
    const v = await valeria(localServer);
    const note = await addNote(v, "Nota", "texto");
    const res = await v.post(`${KB}/${note.id}/resync`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: "unprocessable", reason: "knowledge_unsupported_type" });
    pages["/x"] = { type: "text/plain", body: "algo de texto" };
    const link = KnowledgeSource.parse((await v.post(`${KB}/links`, { url: `${siteUrl}/x`, autoSync: false })).json());
    await localServer.background.idle();
    await admin.query("UPDATE knowledge_sources SET status = 'processing' WHERE id = $1", [link.id]);
    const busy = await v.post(`${KB}/${link.id}/resync`);
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: "conflict", reason: "knowledge_processing" });
  });
});

describe("texto pegado y texto extraído", () => {
  it("201, validación estricta y límite del texto", async () => {
    const v = await valeria();
    const res = await v.post(`${KB}/notes`, { title: "  Políticas  ", text: "No se aceptan mascotas." });
    expect(res.statusCode).toBe(201);
    expect(KnowledgeSource.parse(res.json())).toMatchObject({ kind: "note", status: "ready", title: "Políticas", chunkCount: 1 });
    for (const bad of [{ title: "x" }, { text: "y" }, { title: "x", text: "" }, { title: "x", text: "y", extra: true }, { title: "x".repeat(161), text: "y" }]) {
      expect((await v.post(`${KB}/notes`, bad)).statusCode).toBe(400);
    }
    const blank = await v.post(`${KB}/notes`, { title: "x", text: "   \n  " });
    expect([blank.statusCode, blank.json().reason]).toEqual([422, "knowledge_empty"]);
    // más de 400.000 caracteres: lo frena el contrato
    expect((await v.post(`${KB}/notes`, { title: "x", text: "a".repeat(400_001) })).statusCode).toBe(400);
    // un JSON de más de 2 MB: 413 con el motivo de la base de conocimiento (no el del logo)
    const huge = await v.post(`${KB}/notes`, { title: "x", text: "ñ".repeat(1_100_000) });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().reason).toBe("knowledge_too_large");
  });

  it("paginación del texto: offset y limit, con el total", async () => {
    const v = await valeria();
    const text = Array.from({ length: 80 }, (_, i) => `Párrafo ${i}: el niño comió piñas en la pastelería ${i}.`).join("\n\n");
    const src = await addNote(v, "Largo", text);
    const whole = KnowledgeDetail.parse((await v.get(`${KB}/${src.id}?limit=100000`)).json());
    expect(whole.text.total).toBe(src.charCount);
    expect(whole.text.text.length).toBe(src.charCount);
    const p1 = (await v.get(`${KB}/${src.id}?offset=0&limit=500`)).json().text;
    const p2 = (await v.get(`${KB}/${src.id}?offset=500&limit=500`)).json().text;
    expect(p1).toMatchObject({ offset: 0, total: src.charCount });
    expect(p1.text).toHaveLength(500);
    expect(p1.text + p2.text).toBe(whole.text.text.slice(0, 1000));
    expect((await v.get(`${KB}/${src.id}?offset=${src.charCount + 10}`)).json().text.text).toBe("");
    for (const bad of ["offset=-1", "limit=0", "limit=100001", "offset=x", "extra=1"]) {
      expect((await v.get(`${KB}/${src.id}?${bad}`)).statusCode, bad).toBe(400);
    }
  });
});

describe("editar el texto de una nota (API)", () => {
  const TEXT = "Café ☕ con ñandú y acentos: áéíóú.\n\nSegundo párrafo,\ncon salto simple.\n  Sangría al inicio de línea.";

  it("GET /:id/text devuelve el texto exacto, sin caché; PATCH lo reemplaza", async () => {
    const v = await valeria();
    const long = Array.from({ length: 60 }, (_, i) => `Línea ${i}: el niño comió piñas.`).join("\n\n");
    for (const text of [TEXT, long]) {
      const src = await addNote(v, "Mi nota", text);
      const res = await v.get(`${KB}/${src.id}/text`);
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual({ text });
    }
    const src = await addNote(v, "Otra", "texto viejo de la nota");
    const upd = await v.patch(`${KB}/${src.id}`, { text: "texto nuevo\ny\n\nmás" });
    expect(upd.statusCode).toBe(200);
    expect(KnowledgeSource.parse(upd.json())).toMatchObject({ title: "Otra", charCount: "texto nuevo\ny\n\nmás".length, status: "ready" });
    expect((await v.get(`${KB}/${src.id}/text`)).json()).toEqual({ text: "texto nuevo\ny\n\nmás" });
    expect(KnowledgeDetail.parse((await v.get(`${KB}/${src.id}`)).json()).text.text).toBe("texto nuevo\ny\n\nmás");
    // un texto grande (más de 1 MB de JSON) cabe en el PATCH, como en el alta
    const big = "palabra ".repeat(49_000).trim();
    expect((await v.patch(`${KB}/${src.id}`, { text: big })).statusCode).toBe(200);
  });

  it("permisos: anónimo 401, sin origen 403 al escribir, el personal 403 (lee el resto, no el texto)", async () => {
    const v = await valeria();
    const src = await addNote(v, "Mi nota", "texto original");
    expect((await publicServer.app.inject({ method: "GET", url: `${KB}/${src.id}/text`, headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await publicServer.app.inject({ method: "PATCH", url: `${KB}/${src.id}`, headers: { origin: ORIGIN }, payload: { text: "x" } })).statusCode).toBe(401);
    for (const origin of ["https://malo.example", null]) {
      expect((await v.send("PATCH", `${KB}/${src.id}`, { text: "x" }, origin)).statusCode).toBe(403);
    }
    const c = await camila();
    expect((await c.get(`${KB}/${src.id}/text`)).statusCode).toBe(403);
    expect((await c.patch(`${KB}/${src.id}`, { text: "x" })).statusCode).toBe(403);
    expect((await v.get(`${KB}/${src.id}/text`)).json()).toEqual({ text: "texto original" });
  });

  it("validación: vacío, demasiado largo, claves ajenas; id que no es uuid 404", async () => {
    const v = await valeria();
    const src = await addNote(v, "Mi nota", "texto original");
    expect((await v.patch(`${KB}/${src.id}`, { text: "" })).statusCode).toBe(400);
    expect((await v.patch(`${KB}/${src.id}`, { text: "a".repeat(400_001) })).statusCode).toBe(400);
    expect((await v.patch(`${KB}/${src.id}`, { text: 42 })).statusCode).toBe(400);
    expect((await v.patch(`${KB}/${src.id}`, { text: "x", kind: "link" })).statusCode).toBe(400);
    const blank = await v.patch(`${KB}/${src.id}`, { text: "   \n  " });
    expect(blank.statusCode).toBe(422);
    expect(blank.json()).toMatchObject({ reason: "knowledge_empty" });
    expect((await v.get(`${KB}/no-es-uuid/text`)).statusCode).toBe(404);
    expect((await v.get(`${KB}/${src.id}/text`)).json()).toEqual({ text: "texto original" });
  });

  it("archivos y enlaces no se editan: 422 knowledge_not_editable (también el texto)", async () => {
    const v = await valeria();
    const up = await v.upload("filename=notas.txt", "Horario especial", "text/plain");
    const file = KnowledgeSource.parse(up.json());
    for (const url of [`${KB}/${file.id}/text`]) {
      const r = await v.get(url);
      expect(r.statusCode).toBe(422);
      expect(r.json()).toMatchObject({ error: "unprocessable", reason: "knowledge_not_editable" });
    }
    const p = await v.patch(`${KB}/${file.id}`, { text: "otro" });
    expect(p.statusCode).toBe(422);
    expect(p.json()).toMatchObject({ reason: "knowledge_not_editable" });
    expect((await v.patch(`${KB}/${file.id}`, { title: "Solo el título" })).statusCode).toBe(200);
  });

  it("aislamiento: otro negocio recibe 404 uniforme al leer o editar, y la nota no cambia", async () => {
    const v = await valeria();
    const src = await addNote(v, "Mi nota", "texto original");
    const o = await otra();
    for (const r of [await o.get(`${KB}/${src.id}/text`), await o.patch(`${KB}/${src.id}`, { text: "intruso" })]) {
      expect(r.statusCode).toBe(404);
      expect(r.json()).toMatchObject({ error: "not_found", reason: "knowledge_not_found" });
    }
    const missing = await o.get(`${KB}/${randomUUID()}/text`);
    expect(missing.json()).toEqual((await o.get(`${KB}/${src.id}/text`)).json());
    expect((await v.get(`${KB}/${src.id}/text`)).json()).toEqual({ text: "texto original" });
  });
});

describe("límite del plan y listo para chatear", () => {
  it("plan_limit_knowledge (409) al pasar el máximo del plan, en las tres vías", async () => {
    const v = await valeria(localServer);
    await admin.query("UPDATE plans SET max_knowledge_sources = 1 WHERE name = 'Profesional'");
    try {
      await addNote(v, "Primera", "texto");
      expect(KnowledgeList.parse((await v.get(KB)).json()).maxSources).toBe(1);
      for (const res of [
        await v.post(`${KB}/notes`, { title: "Segunda", text: "texto" }),
        await v.post(`${KB}/links`, { url: `${siteUrl}/x` }),
        await v.upload("filename=a.txt", "hola", "text/plain"),
      ]) {
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error: "conflict", reason: "plan_limit_knowledge", details: { max: 1 } });
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1", [AURORA.tenant])).rows[0].n).toBe(1);
    } finally {
      await admin.query("UPDATE plans SET max_knowledge_sources = 25 WHERE name = 'Profesional'");
    }
  });

  it("el chequeo 'agent_knowledge' también se cumple con una fuente utilizable", async () => {
    const v = await valeria();
    await admin.query("UPDATE locations SET agent_instructions = NULL WHERE tenant_id = $1", [AURORA.tenant]);
    const check = async (site?: string) =>
      Readiness.parse((await v.get("/api/merchant/readiness")).json()).checks.find((c) => c.key === "agent_knowledge")!.ok && site === undefined;
    expect(await check()).toBe(false);
    await addNote(v, "Solo Norte", "texto del norte", AURORA_NORTE.location);
    expect(await check()).toBe(false); // la fuente es de otro sitio
    await addNote(v, "Para todos", "texto");
    expect(await check()).toBe(true);
  });
});

describe("estado HTTP de cada motivo", () => {
  it("cada KnowledgeError tiene su código", () => {
    expect(knowledgeErrorStatus("knowledge_too_large")).toBe(413);
    expect(knowledgeErrorStatus("knowledge_unsupported_type")).toBe(415);
    expect(knowledgeErrorStatus("knowledge_url_blocked")).toBe(422);
    expect(knowledgeErrorStatus("knowledge_fetch_failed")).toBe(422);
    expect(knowledgeErrorStatus("knowledge_empty")).toBe(422);
    expect(knowledgeErrorStatus("knowledge_not_found")).toBe(404);
  });
});

describe("trabajo periódico (con la base real)", () => {
  it("una pasada libera lo atascado y vuelve a leer los enlaces que tocan, sin tocar los de otro momento", async () => {
    let now = new Date("2030-01-01T12:00:00Z");
    let body = "Menú de enero: lasaña";
    const fetched: string[] = [];
    const svc = new KnowledgeService({
      db: app,
      clock: () => now,
      logger: { error() {} },
      fetcher: async (url) => (fetched.push(url), { bytes: Buffer.from(`<html><body><p>${body}</p></body></html>`), mime: "text/html", finalUrl: url }),
    });
    const link = await svc.registerLink(AURORA.tenant, { url: "https://negocio.test/menu", autoSync: true });
    await svc.processLink(AURORA.tenant, link.id);
    const stuck = await svc.registerFile(AURORA.tenant, { title: "Colgado", filename: "c.txt", mime: "text/plain", bytes: 5 });
    const log = { error: () => {} };

    // pasadas inmediatas: nada que hacer (el enlace toca en 24 h; el archivo lleva 0 minutos procesándose)
    expect(await runKnowledgeTick(svc, log, 100)).toMatchObject({ expired: 0 });
    expect(fetched).toHaveLength(1);

    now = new Date(now.getTime() + 25 * 3600_000);
    body = "Menú de febrero: risotto";
    const tick = await runKnowledgeTick(svc, log, 100);
    expect(tick.expired).toBeGreaterThanOrEqual(1);
    expect(tick.synced).toBeGreaterThanOrEqual(1);
    expect(await svc.get(AURORA.tenant, stuck.id)).toMatchObject({ status: "failed", error: expect.stringContaining("interrumpió") });
    expect(fetched).toHaveLength(2);
    expect((await svc.getText(AURORA.tenant, link.id)).text).toContain("risotto");
  });
});
