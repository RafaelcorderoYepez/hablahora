import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ChannelConnectionService,
  decryptSecret,
  ownSecretAad,
  encryptSecret,
  WhatsAppConnectError,
  WhatsAppConnectionService,
  WhatsAppGraphClient,
  type WhatsAppConnectReason,
} from "../src/index.js";
import { FakeWhatsAppGraph } from "../../../test/support/fake-whatsapp-graph.js";
import { IDS, seed } from "../../../test/support/fixtures.js";
import { ADMIN_URL, APP_URL } from "../../../test/support/global-setup.js";

/**
 * WhatsApp por sitio: conexión propia validada contra Meta (Graph falsa), secretos cifrados con AAD = id de la conexión,
 * una conexión por sitio y número, y la función que encuentra la conexión por la clave del webhook (solo ids).
 */

const KEY = randomBytes(32).toString("base64");
const APP_SECRET = "0123456789abcdef0123456789abcdef";
const LOC_A2 = "a0000000-0000-4000-8000-0000000000a2";

let admin: pg.Pool;
let app: pg.Pool;
let graph: FakeWhatsAppGraph;
let svc: WhatsAppConnectionService;
const connections = () => new ChannelConnectionService(app, KEY);

const make = (key: string | null = KEY, g = graph) =>
  new WhatsAppConnectionService({ db: app, key, graph: new WhatsAppGraphClient({ graphVersion: "v23.0", graphBase: "https://graph.facebook.com", fetchImpl: g.fetch }) });
const input = (id: string, o: Partial<Record<"phoneNumberId" | "wabaId" | "accessToken" | "appSecret", string>> = {}) => ({
  phoneNumberId: id,
  wabaId: graph.numbers.get(id)?.waba ?? "900000000000001",
  accessToken: graph.numbers.get(id)?.token ?? "EAAG-token-desconocido",
  appSecret: APP_SECRET,
  ...o,
});
const reasonOf = async (p: Promise<unknown>): Promise<WhatsAppConnectReason | "no-error"> => {
  try {
    await p;
    return "no-error";
  } catch (err) {
    if (err instanceof WhatsAppConnectError) return err.reason;
    throw err;
  }
};
const rows = async () => (await admin.query("SELECT * FROM channel_connections WHERE provider = 'whatsapp' ORDER BY created_at")).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 5 });
  await seed(admin);
  await admin.query(`INSERT INTO locations (id, tenant_id, name, timezone) VALUES ($1, $2, 'Norte', 'America/New_York')`, [LOC_A2, IDS.tenantA]);
});
afterAll(async () => {
  await app.end();
  await admin.end();
});
beforeEach(async () => {
  await admin.query("TRUNCATE channel_connections CASCADE");
  graph = new FakeWhatsAppGraph();
  graph.add("111111111111", { waba: "900000000000001" });
  graph.add("222222222222", { waba: "900000000000002", name: "Salón B" });
  graph.add("333333333333", { waba: "900000000000001", name: "Otro número" });
  svc = make();
});

describe("conectar: se valida contra Meta antes de guardar", () => {
  it("guarda la conexión propia y devuelve la URL del webhook y el token de verificación", async () => {
    const setup = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    expect(setup).toMatchObject({ locationId: IDS.locA, phoneNumberId: "111111111111", wabaId: "900000000000001", displayPhoneNumber: "+56 9 1111 2222", verifiedName: "Salón Aurora" });
    expect(setup.webhookPath).toMatch(/^\/api\/webhooks\/whatsapp\/[A-Za-z0-9_-]{43}$/);
    expect(setup.verifyToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const [r] = await rows();
    expect(r).toMatchObject({ mode: "own", status: "ok", external_account_id: "111111111111", display_name: "Salón Aurora", token_expires_at: null });
    expect(r.meta).toMatchObject({ waba_id: "900000000000001", display_phone_number: "+56 9 1111 2222", verified_name: "Salón Aurora" });
    // la validación usó el token del negocio, solo por cabecera
    expect(graph.stepCalls("phone")[0]).toMatchObject({ path: "/111111111111", auth: "EAAG-token-111111111111" });
    expect(graph.stepCalls("waba")).toHaveLength(1);
    // el token se lee con el servicio común de conexiones (mismo cifrado y AAD)
    expect(await connections().readToken(IDS.tenantA, IDS.locA, "whatsapp")).toBe("EAAG-token-111111111111");
  });

  it("token rechazado: invalid_token y no se guarda nada", async () => {
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111", { accessToken: "EAAG-token-equivocado-0000" })))).toBe("invalid_token");
    expect(await rows()).toHaveLength(0);
  });

  it("número que no existe o que el token no ve: number_not_found", async () => {
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("999999999999", { accessToken: "EAAG-cualquiera-00000" })))).toBe("number_not_found");
    graph.fail("phone", 400, { error: { code: 100, message: "texto de Meta que no debe salir" } });
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("number_not_found");
    graph.failures.clear();
    graph.fail("phone", 403, { error: { code: 10 } });
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("number_not_found");
    expect(await rows()).toHaveLength(0);
  });

  it("la cuenta de WhatsApp Business no coincide: waba_mismatch (otra cuenta, o una que no existe)", async () => {
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111", { wabaId: "900000000000002" })))).toBe("waba_mismatch");
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111", { wabaId: "123456789012" })))).toBe("waba_mismatch");
    expect(await rows()).toHaveLength(0);
  });

  it("suscribe la app a la cuenta al conectar: sin eso Meta no entrega los mensajes", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    expect([...graph.subscribed]).toEqual(["900000000000001"]);
    expect(graph.stepCalls("subscribe").map((c) => c.method)).toEqual(["POST"]);
  });

  it("si Meta no deja suscribir la app, no se guarda la conexión", async () => {
    graph.fail("subscribe", 403, { error: { code: 200, message: "texto de Meta que no debe salir" } });
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("subscribe_failed");
    graph.failures.clear();
    graph.fail("subscribe", 500);
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("unavailable");
    expect(await rows()).toHaveLength(0);
  });

  it("encuentra el número aunque la cuenta tenga más de una página de números", async () => {
    graph.pageSize = 1;
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("333333333333")))).toBe("no-error");
    expect(graph.stepCalls("waba").length).toBeGreaterThan(1);
  });

  it("una cuenta con más de 500 números: si el número no aparece en lo recorrido no es un 'no coincide' falso", async () => {
    graph.pageSize = 100;
    for (let i = 0; i < 520; i++) graph.add(`7${String(i).padStart(11, "0")}`, { waba: "900000000000001" });
    // el 444... es el último de la cuenta: queda fuera de las 5 páginas de 100
    graph.add("444444444444", { waba: "900000000000001" });
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("444444444444")))).toBe("no-error");
    // y una cuenta chica sigue diciendo que no coincide
    expect(await reasonOf(svc.connect(IDS.tenantB, IDS.locB, input("222222222222", { wabaId: "900000000000001" })))).toBe("waba_mismatch");
  });

  it("Meta caído o lento: unavailable, y no se guarda nada", async () => {
    graph.fail("phone", 500);
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("unavailable");
    graph.failures.clear();
    graph.fail("waba", 429, { error: { code: 4 } });
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("unavailable");
    const dead = new WhatsAppConnectionService({
      db: app,
      key: KEY,
      graph: new WhatsAppGraphClient({
        fetchImpl: (async () => {
          throw new TypeError("fetch failed https://graph.facebook.com/v23.0/111?access_token=SECRETO");
        }) as typeof fetch,
      }),
    });
    expect(await reasonOf(dead.connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("unavailable");
    expect(await rows()).toHaveLength(0);
  });

  it("entradas con mala forma se rechazan sin llamar a Meta; sitio ajeno o inexistente; sin INTEGRATIONS_KEY", async () => {
    for (const bad of [{ phoneNumberId: "abc" }, { wabaId: "12" }, { accessToken: "corto" }, { accessToken: "con espacios en el token 123456" }, { appSecret: "x" }, { appSecret: "con\nsalto-0123456789" }]) {
      expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("111111111111", bad))), JSON.stringify(bad)).toBe("invalid_input");
    }
    expect(graph.calls).toHaveLength(0);
    expect(await reasonOf(svc.connect(IDS.tenantB, IDS.locA, input("111111111111")))).toBe("location_not_found");
    expect(await reasonOf(svc.connect(IDS.tenantA, "a0000000-0000-4000-8000-00000000ffff", input("111111111111")))).toBe("location_not_found");
    expect(await reasonOf(make(null).connect(IDS.tenantA, IDS.locA, input("111111111111")))).toBe("encryption_unavailable");
    expect(make(null).available).toBe(false);
    expect(graph.calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });
});

describe("secretos cifrados", () => {
  it("el token, el App Secret y el token de verificación no están en claro en la tabla", async () => {
    const setup = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const { rows: raw } = await admin.query("SELECT t::text AS everything, token_enc, secret_enc, verify_token_enc FROM channel_connections t");
    const all = raw[0].everything + Buffer.concat([raw[0].token_enc, raw[0].secret_enc, raw[0].verify_token_enc]).toString("latin1");
    for (const secret of ["EAAG-token-111111111111", APP_SECRET, setup.verifyToken]) {
      expect(all).not.toContain(secret);
      expect(Buffer.concat([raw[0].token_enc, raw[0].secret_enc, raw[0].verify_token_enc]).includes(Buffer.from(secret))).toBe(false);
    }
  });

  it("el AAD es el id de la conexión: un blob copiado a otra conexión no se descifra", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    await svc.connect(IDS.tenantB, IDS.locB, input("222222222222"));
    const [a, b] = await rows();
    // cada uno se lee bien en su fila
    const wa = await svc.readWebhookConnection(IDS.tenantA, a.id);
    expect(wa).toMatchObject({ appSecret: APP_SECRET, locationId: IDS.locA, phoneNumberId: "111111111111" });
    expect(decryptSecret(a.secret_enc, KEY, ownSecretAad(a.id, "secret"))).toBe(APP_SECRET);
    expect(() => decryptSecret(a.secret_enc, KEY, ownSecretAad(b.id, "secret"))).toThrow();
    // copiar los blobs de A a B (por el superusuario)
    await admin.query("UPDATE channel_connections SET secret_enc = $2, verify_token_enc = $3, token_enc = $4 WHERE id = $1", [b.id, a.secret_enc, a.verify_token_enc, a.token_enc]);
    expect(await svc.readWebhookConnection(IDS.tenantB, b.id)).toBeNull();
    await expect(connections().readTokenById(IDS.tenantB, b.id)).rejects.toThrow();
    await expect(svc.readSetup(IDS.tenantB, IDS.locB)).rejects.toThrow();
  });

  it("cada secreto lleva su propio AAD: los blobs no se pueden cambiar de columna dentro de la misma fila", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const [a] = await rows();
    expect(() => decryptSecret(a.token_enc, KEY, a.id)).toThrow(); // ni siquiera con el id a secas
    expect(() => decryptSecret(a.secret_enc, KEY, ownSecretAad(a.id, "token"))).toThrow();
    expect(() => decryptSecret(a.verify_token_enc, KEY, ownSecretAad(a.id, "secret"))).toThrow();
    expect(() => decryptSecret(a.token_enc, KEY, ownSecretAad(a.id, "verify"))).toThrow();
    // intercambiar token y secreto en la misma fila: ni el webhook ni el token se leen
    await admin.query("UPDATE channel_connections SET token_enc = secret_enc, secret_enc = token_enc WHERE id = $1", [a.id]);
    expect(await svc.readWebhookConnection(IDS.tenantA, a.id)).toBeNull();
    await expect(connections().readToken(IDS.tenantA, IDS.locA, "whatsapp")).rejects.toThrow();
    // las filas del camino de siempre conservan su AAD (el id a secas)
    await admin.query("TRUNCATE channel_connections CASCADE");
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "111111111111", token: "EAAG-token-plataforma-1" });
    const [p] = await rows();
    expect(p.mode).toBe("platform");
    expect(decryptSecret(p.token_enc, KEY, p.id)).toBe("EAAG-token-plataforma-1");
    expect(await connections().readToken(IDS.tenantA, IDS.locA, "whatsapp")).toBe("EAAG-token-plataforma-1");
  });

  it("sin la clave correcta no hay secretos", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const [a] = await rows();
    expect(await make(randomBytes(32).toString("base64")).readWebhookConnection(IDS.tenantA, a.id)).toBeNull();
    expect(await make(null).readWebhookConnection(IDS.tenantA, a.id)).toBeNull();
  });

  it("la restricción de la tabla exige todo lo de una conexión propia (y nada en las de plataforma)", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const [a] = await rows();
    await expect(admin.query("UPDATE channel_connections SET secret_enc = NULL WHERE id = $1", [a.id])).rejects.toThrow(/channel_connections_mode_shape/);
    await expect(admin.query("UPDATE channel_connections SET provider = 'instagram' WHERE id = $1", [a.id])).rejects.toThrow(/channel_connections_mode_shape/);
    await expect(admin.query("UPDATE channel_connections SET webhook_key = 'corta' WHERE id = $1", [a.id])).rejects.toThrow();
    await expect(
      admin.query("INSERT INTO channel_connections (tenant_id, location_id, provider, external_account_id, webhook_key) VALUES ($1, $2, 'whatsapp', 'x', $3)", [IDS.tenantB, IDS.locB, "a".repeat(43)]),
    ).rejects.toThrow(/channel_connections_mode_shape/);
  });
});

describe("una conexión por sitio y un número por conexión", () => {
  it("el mismo número en otro negocio o en otro sitio: account_in_use, sin decir de quién es", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    for (const [t, l] of [
      [IDS.tenantB, IDS.locB],
      [IDS.tenantA, LOC_A2],
    ]) {
      try {
        await svc.connect(t, l, input("111111111111"));
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WhatsAppConnectError);
        expect((err as WhatsAppConnectError).reason).toBe("account_in_use");
        expect(JSON.stringify([(err as Error).message, IDS.tenantA, IDS.locA])).not.toContain("Salón Aurora");
        expect((err as Error).message).not.toContain(IDS.tenantA);
      }
    }
    expect(await rows()).toHaveLength(1);
  });

  it("reconectar el sitio con otro número reemplaza la conexión (una por sitio) y conserva la URL y el token de verificación", async () => {
    const first = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const again = await svc.connect(IDS.tenantA, IDS.locA, input("333333333333"));
    expect(again.webhookPath).toBe(first.webhookPath);
    expect(again.verifyToken).toBe(first.verifyToken);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ external_account_id: "333333333333", status: "ok" });
    expect(await connections().readToken(IDS.tenantA, IDS.locA, "whatsapp")).toBe("EAAG-token-333333333333");
  });

  it("si el número nuevo ya es de otro sitio, la conexión anterior queda intacta", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    await svc.connect(IDS.tenantB, IDS.locB, input("222222222222"));
    expect(await reasonOf(svc.connect(IDS.tenantA, IDS.locA, input("222222222222")))).toBe("account_in_use");
    expect((await rows()).map((r) => r.external_account_id).sort()).toEqual(["111111111111", "222222222222"]);
  });

  it("un sitio con una conexión de plataforma pasa a propia al conectar, y un alta de plataforma posterior la devuelve a plataforma", async () => {
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "tok-plataforma" });
    expect((await rows())[0]).toMatchObject({ mode: "platform", webhook_key: null, secret_enc: null });
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    expect((await rows())[0]).toMatchObject({ mode: "own", external_account_id: "111111111111" });
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "tok-plataforma" });
    expect((await rows())[0]).toMatchObject({ mode: "platform", webhook_key: null, secret_enc: null, verify_token_enc: null, meta: {} });
    expect(await svc.findByWebhookKey("a".repeat(43))).toBeNull();
  });
});

describe("estado, configuración, rotación y baja", () => {
  it("status: un registro por sitio, sin secretos", async () => {
    const setup = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const list = await svc.status(IDS.tenantA);
    expect(list).toHaveLength(2);
    expect(list.find((s) => s.locationId === IDS.locA)).toMatchObject({
      connected: true,
      mode: "own",
      status: "ok",
      displayPhoneNumber: "+56 9 1111 2222",
      verifiedName: "Salón Aurora",
      wabaId: "900000000000001",
      webhookPath: setup.webhookPath,
    });
    expect(list.find((s) => s.locationId === LOC_A2)).toMatchObject({ connected: false, mode: null, webhookPath: null });
    const dump = JSON.stringify(list);
    for (const secret of ["EAAG-token", APP_SECRET, setup.verifyToken]) expect(dump).not.toContain(secret);
  });

  it("readSetup devuelve la URL y el token de verificación; rotar los cambia y deja de valer la URL anterior", async () => {
    const first = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    expect(await svc.readSetup(IDS.tenantA, IDS.locA)).toMatchObject({ webhookPath: first.webhookPath, verifyToken: first.verifyToken });
    const rotated = await svc.rotateWebhook(IDS.tenantA, IDS.locA);
    expect(rotated.webhookPath).not.toBe(first.webhookPath);
    expect(rotated.verifyToken).not.toBe(first.verifyToken);
    expect(await svc.readSetup(IDS.tenantA, IDS.locA)).toMatchObject({ webhookPath: rotated.webhookPath, verifyToken: rotated.verifyToken });
    expect(await svc.findByWebhookKey(first.webhookPath.split("/").pop()!)).toBeNull();
    expect(await svc.findByWebhookKey(rotated.webhookPath.split("/").pop()!)).not.toBeNull();
    expect(await reasonOf(svc.rotateWebhook(IDS.tenantA, LOC_A2))).toBe("not_connected");
    expect(await reasonOf(svc.readSetup(IDS.tenantA, LOC_A2))).toBe("not_connected");
  });

  it("disconnect borra la fila (y con ella token, secreto y clave): la URL deja de funcionar", async () => {
    const setup = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const key = setup.webhookPath.split("/").pop()!;
    expect(await svc.findByWebhookKey(key)).not.toBeNull();
    await svc.disconnect(IDS.tenantA, IDS.locA);
    expect(await rows()).toHaveLength(0);
    expect(await svc.findByWebhookKey(key)).toBeNull();
    expect(await reasonOf(svc.disconnect(IDS.tenantA, IDS.locA))).toBe("not_connected");
    // el número queda libre para otro negocio
    expect(await reasonOf(svc.connect(IDS.tenantB, IDS.locB, input("111111111111")))).toBe("no-error");
  });

  it("disconnect no toca una conexión de plataforma", async () => {
    await connections().upsert(IDS.tenantA, { locationId: IDS.locA, provider: "whatsapp", accountId: "wa-111", token: "tok" });
    expect(await reasonOf(svc.disconnect(IDS.tenantA, IDS.locA))).toBe("not_connected");
    expect(await rows()).toHaveLength(1);
  });
});

describe("channel_connection_by_webhook_key", () => {
  it("devuelve solo ids (negocio, conexión, canal) y solo de conexiones propias en buen estado", async () => {
    const setup = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const key = setup.webhookPath.split("/").pop()!;
    const [a] = await rows();
    const res = await app.query("SELECT * FROM channel_connection_by_webhook_key($1)", [key]);
    expect(res.fields.map((f) => f.name)).toEqual(["tenant_id", "connection_id", "provider"]);
    expect(res.rows).toEqual([{ tenant_id: IDS.tenantA, connection_id: a.id, provider: "whatsapp" }]);
    expect(await svc.findByWebhookKey(key)).toEqual({ tenantId: IDS.tenantA, connectionId: a.id });

    for (const status of ["expired", "error", "disabled"]) {
      await admin.query("UPDATE channel_connections SET status = $1 WHERE id = $2", [status, a.id]);
      expect((await app.query("SELECT * FROM channel_connection_by_webhook_key($1)", [key])).rows, status).toEqual([]);
      expect(await svc.readWebhookConnection(IDS.tenantA, a.id), status).toBeNull();
    }
    await admin.query("UPDATE channel_connections SET status = 'ok' WHERE id = $1", [a.id]);
    expect((await app.query("SELECT * FROM channel_connection_by_webhook_key($1)", [key])).rows).toHaveLength(1);
  });

  it("claves desconocidas o con mala forma no encuentran nada; app_user no ve las filas sin tenant", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    for (const k of ["", "x", "a".repeat(43), "a".repeat(44), "../../etc/passwd", "a".repeat(42) + "%"]) expect(await svc.findByWebhookKey(k), k).toBeNull();
    expect((await app.query("SELECT * FROM channel_connections")).rows).toEqual([]); // RLS: sin tenant no hay filas
  });

  it("aislamiento entre negocios: cada uno ve, lee y borra solo lo suyo", async () => {
    const a = await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    await svc.connect(IDS.tenantB, IDS.locB, input("222222222222"));
    const [ra, rb] = await rows();
    expect((await svc.status(IDS.tenantB)).every((s) => s.locationId !== IDS.locA)).toBe(true);
    expect(await reasonOf(svc.readSetup(IDS.tenantB, IDS.locA))).toBe("not_connected");
    expect(await reasonOf(svc.disconnect(IDS.tenantB, IDS.locA))).toBe("not_connected");
    expect(await reasonOf(svc.rotateWebhook(IDS.tenantB, IDS.locA))).toBe("not_connected");
    // la conexión de A no se lee con el negocio de B (y al revés)
    expect(await svc.readWebhookConnection(IDS.tenantB, ra.id)).toBeNull();
    expect(await svc.readWebhookConnection(IDS.tenantA, rb.id)).toBeNull();
    expect(await svc.readSetup(IDS.tenantA, IDS.locA)).toMatchObject({ webhookPath: a.webhookPath });
    expect(await rows()).toHaveLength(2);
  });
});

describe("el cifrado comparte formato con el resto de los canales", () => {
  it("un blob hecho con encryptSecret y el id de la fila se lee con la clave", async () => {
    await svc.connect(IDS.tenantA, IDS.locA, input("111111111111"));
    const [a] = await rows();
    expect(decryptSecret(a.token_enc, KEY, ownSecretAad(a.id, "token"))).toBe("EAAG-token-111111111111");
    expect(decryptSecret(encryptSecret("x", KEY, ownSecretAad(a.id, "token")), KEY, ownSecretAad(a.id, "token"))).toBe("x");
  });
});
