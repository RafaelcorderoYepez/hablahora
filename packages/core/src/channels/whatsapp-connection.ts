import { randomBytes, randomUUID } from "node:crypto";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { decryptSecret, encryptSecret } from "../integrations/crypto.js";
import { ownSecretAad, type ChannelConnectionStatus } from "./connections.js";
import { META_GRAPH_FACEBOOK_BASE } from "./meta-bases.js";
import { asRecord } from "./meta-parse.js";

/**
 * WhatsApp por sitio con la cuenta propia del negocio (sin ser Tech Provider). Cada negocio usa SU app de Meta: su App
 * Secret firma los webhooks y su token de verificación abre el GET de suscripción. Por eso el webhook es por conexión
 * (`/api/webhooks/whatsapp/<clave>`): la clave de la URL identifica la conexión ANTES de leer el cuerpo, y la firma se
 * verifica con el secreto de esa conexión.
 *
 * Hechos de la Graph API que usa la conexión (revisarlos contra la documentación vigente de Meta antes de operar):
 *  - `GET /{version}/{phone-number-id}?fields=display_phone_number,verified_name,quality_rating` con el token del usuario
 *    del sistema (`Authorization: Bearer`): confirma que el token ve ese número;
 *  - `GET /{version}/{waba-id}/phone_numbers?fields=id` lista los números de la cuenta de WhatsApp Business: confirma que
 *    el número pertenece a la cuenta que el negocio escribió;
 *  - `POST /{version}/{waba-id}/subscribed_apps` suscribe la app del token a la cuenta. Sin esto Meta NO entrega los
 *    mensajes, aunque el webhook esté verificado y el campo `messages` suscrito (visto con Meta real, dic. 2026).
 * El App Secret no se puede comprobar contra Meta desde aquí: uno equivocado se nota en el primer webhook (401).
 */

export const WHATSAPP_WEBHOOK_PATH = "/api/webhooks/whatsapp";
export const WHATSAPP_WEBHOOK_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

/** Textos fijos que quedan en `channel_connections.last_error` (la consola los traduce; nunca texto de Meta). */
export const WHATSAPP_LAST_ERRORS = {
  tokenExpired: "El acceso de WhatsApp venció: vuelve a conectar el número con un token nuevo",
  tokenRejected: "WhatsApp rechazó el acceso del número: vuelve a conectar con un token válido",
} as const;

export type WhatsAppConnectReason =
  | "location_not_found"
  | "encryption_unavailable"
  | "invalid_input"
  | "invalid_token"
  | "number_not_found"
  | "waba_mismatch"
  | "subscribe_failed"
  | "unavailable"
  | "account_in_use"
  | "not_connected";

export class WhatsAppConnectError extends Error {
  constructor(
    public reason: WhatsAppConnectReason,
    message: string,
  ) {
    super(message);
    this.name = "WhatsAppConnectError";
  }
}

// ---------- cliente de la Graph API ----------

export class WhatsAppGraphError extends Error {
  constructor(
    message: string,
    readonly info: { httpStatus: number; code?: number; transient: boolean; authProblem: boolean },
  ) {
    super(message);
    this.name = "WhatsAppGraphError";
  }
}

export interface WhatsAppPhoneInfo {
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
}

/** Lo único que el servicio de conexión necesita de Meta (inyectable en los tests). */
export interface WhatsAppGraph {
  phoneNumber(phoneNumberId: string, token: string): Promise<WhatsAppPhoneInfo>;
  /**
   * ¿el número pertenece a esa cuenta de WhatsApp Business? `"unverifiable"`: la lista de la cuenta es más larga de lo que se
   * recorre (500 números) y el número no apareció; no se puede afirmar que no pertenece.
   */
  wabaHasPhone(wabaId: string, phoneNumberId: string, token: string): Promise<boolean | "unverifiable">;
  /** suscribe la app del token a la cuenta, para que Meta entregue sus mensajes (repetirlo no cambia nada) */
  subscribeApp(wabaId: string, token: string): Promise<void>;
}

/** Una plantilla de la cuenta de WhatsApp Business tal como la reporta Meta. */
export interface WhatsAppTemplateInfo {
  name: string;
  /** código de idioma (es, es_CL, en_US...) */
  language: string;
  /** APPROVED, PENDING, REJECTED, PAUSED, DISABLED... (en mayúsculas, tal como lo manda Meta) */
  status: string;
  category: string | null;
}

/** Lo que el servicio de recordatorios necesita de Meta para comprobar plantillas (inyectable en los tests). */
export interface WhatsAppTemplateGraph {
  /**
   * `GET {base}/{versión}/{waba-id}/message_templates?name=<nombre>&fields=name,status,language,category`
   * (verificar contra la documentación vigente de Meta). Devuelve todas las versiones por idioma del nombre pedido.
   */
  templates(wabaId: string, name: string, token: string): Promise<WhatsAppTemplateInfo[]>;
}

export interface WhatsAppGraphClientOptions {
  graphVersion?: string;
  /** por defecto graph.facebook.com; solo se cambia en tests (config.ts lo bloquea en un entorno desplegado) */
  graphBase?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

export class WhatsAppGraphClient implements WhatsAppGraph, WhatsAppTemplateGraph {
  private version: string;
  private base: string;
  private timeoutMs: number;

  constructor(private o: WhatsAppGraphClientOptions = {}) {
    this.version = o.graphVersion ?? "v23.0";
    this.base = (o.graphBase ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  async phoneNumber(phoneNumberId: string, token: string): Promise<WhatsAppPhoneInfo> {
    const u = new URL(`${this.base}/${this.version}/${encodeURIComponent(phoneNumberId)}`);
    u.searchParams.set("fields", "display_phone_number,verified_name,quality_rating");
    const json = asRecord(await this.get(u.toString(), token));
    // Meta devuelve el id del número: si no coincide con el pedido, algo no cuadra
    if (json?.id !== undefined && String(json.id) !== phoneNumberId) throw new WhatsAppGraphError("WhatsApp: respuesta de otro número", { httpStatus: 200, transient: false, authProblem: false });
    return { displayPhoneNumber: str(json?.display_phone_number, 40), verifiedName: str(json?.verified_name, 200), qualityRating: str(json?.quality_rating, 20) };
  }

  async wabaHasPhone(wabaId: string, phoneNumberId: string, token: string): Promise<boolean | "unverifiable"> {
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const u = new URL(`${this.base}/${this.version}/${encodeURIComponent(wabaId)}/phone_numbers`);
      u.searchParams.set("fields", "id");
      u.searchParams.set("limit", "100");
      if (after) u.searchParams.set("after", after);
      const json = asRecord(await this.get(u.toString(), token));
      const data = Array.isArray(json?.data) ? json!.data : [];
      if (data.some((p) => String(asRecord(p)?.id ?? "") === phoneNumberId)) return true;
      const next = asRecord(asRecord(json?.paging)?.cursors)?.after;
      if (!asRecord(json?.paging)?.next || typeof next !== "string" || !next) return false;
      after = next;
    }
    // la cuenta tiene más números de los que se recorren: no se devuelve un "no coincide" falso (ver `connect`)
    return "unverifiable";
  }

  async templates(wabaId: string, name: string, token: string): Promise<WhatsAppTemplateInfo[]> {
    const u = new URL(`${this.base}/${this.version}/${encodeURIComponent(wabaId)}/message_templates`);
    u.searchParams.set("name", name);
    u.searchParams.set("fields", "name,status,language,category");
    u.searchParams.set("limit", "50");
    const json = asRecord(await this.get(u.toString(), token));
    const data = Array.isArray(json?.data) ? json!.data : [];
    const out: WhatsAppTemplateInfo[] = [];
    for (const d of data) {
      const t = asRecord(d);
      if (!t || typeof t.name !== "string" || typeof t.status !== "string" || typeof t.language !== "string") continue;
      out.push({ name: t.name.slice(0, 512), status: t.status.toUpperCase().slice(0, 40), language: t.language.slice(0, 20), category: str(t.category, 40) });
    }
    return out;
  }

  async subscribeApp(wabaId: string, token: string): Promise<void> {
    const url = `${this.base}/${this.version}/${encodeURIComponent(wabaId)}/subscribed_apps`;
    const json = asRecord(await this.request("POST", url, token));
    if (json?.success !== true) throw new WhatsAppGraphError("WhatsApp: suscripción no confirmada", { httpStatus: 200, transient: false, authProblem: false });
  }

  private get(url: string, token: string): Promise<unknown> {
    return this.request("GET", url, token);
  }

  private async request(method: "GET" | "POST", url: string, token: string): Promise<unknown> {
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error", // la petición lleva el token: jamás se sigue una redirección
      });
    } catch (err) {
      // el mensaje solo trae el tipo de error (la URL y el token no)
      throw new WhatsAppGraphError(`WhatsApp: sin respuesta (${err instanceof Error ? err.name : "error"})`, { httpStatus: 0, transient: true, authProblem: false });
    }
    const text = await res.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok) return parsed;
    const e = asRecord(asRecord(parsed)?.error);
    const code = typeof e?.code === "number" ? e.code : undefined;
    const authProblem = res.status === 401 || code === 190 || code === 102;
    const transient = !authProblem && (res.status === 429 || res.status >= 500 || (code !== undefined && [1, 2, 4, 17, 32, 613].includes(code)));
    // nunca el texto que manda Meta: solo estado y código
    throw new WhatsAppGraphError(`WhatsApp ${res.status}${code !== undefined ? ` (${code})` : ""}`, { httpStatus: res.status, code, transient, authProblem });
  }
}

// ---------- servicio ----------

export interface WhatsAppSiteStatus {
  locationId: string;
  locationName: string;
  connected: boolean;
  /** 'own' = conexión propia; 'platform' = el número del camino de siempre (token por sitio o del entorno) */
  mode: "own" | "platform" | null;
  status: ChannelConnectionStatus | null;
  lastError: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  wabaId: string | null;
  /** solo conexiones propias: el camino del webhook que se pega en la app de Meta del negocio */
  webhookPath: string | null;
}

export interface WhatsAppSetup {
  locationId: string;
  phoneNumberId: string;
  wabaId: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  /** `/api/webhooks/whatsapp/<clave>` (el dominio lo pone quien lo muestra) */
  webhookPath: string;
  /** el token de verificación que se pega en Meta: es un secreto, solo para administradores */
  verifyToken: string;
}

export interface WhatsAppConnectInput {
  phoneNumberId: string;
  wabaId: string;
  accessToken: string;
  appSecret: string;
}

/** Lo que el webhook necesita de una conexión propia (secretos descifrados: no salen del servidor). */
export interface WhatsAppWebhookConnection {
  tenantId: string;
  connectionId: string;
  locationId: string;
  phoneNumberId: string;
  appSecret: string;
  verifyToken: string;
}

export interface WhatsAppConnectionOptions {
  db: Db;
  /** INTEGRATIONS_KEY; sin ella no se puede conectar (`encryption_unavailable`) */
  key?: string | Buffer | null;
  graph: WhatsAppGraph;
  clock?: () => Date;
}

const ID_RE = /^\d{5,30}$/;
const TOKEN_RE = /^[\x21-\x7e]{16,1000}$/;
const SECRET_RE = /^[\x21-\x7e]{16,200}$/;

const newKey = () => randomBytes(32).toString("base64url");
const newVerifyToken = () => randomBytes(24).toString("base64url");
const webhookPath = (key: string) => `${WHATSAPP_WEBHOOK_PATH}/${key}`;

export class WhatsAppConnectionService {
  private readonly clock: () => Date;

  constructor(private o: WhatsAppConnectionOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** ¿Hay clave para guardar secretos por sitio? */
  get available(): boolean {
    return !!this.o.key;
  }

  /** Los sitios del negocio con el estado de su WhatsApp (sin secretos ni token de verificación). */
  async status(tenantId: string): Promise<WhatsAppSiteStatus[]> {
    return withTenant(this.o.db, tenantId, async (tx) => {
      const sites = (await tx.query("SELECT id, name FROM locations ORDER BY created_at, id")).rows;
      const conns = new Map((await tx.query("SELECT location_id, mode, status, last_error, webhook_key, meta FROM channel_connections WHERE provider = 'whatsapp'")).rows.map((r: any) => [r.location_id, r]));
      return sites.map((s: { id: string; name: string }): WhatsAppSiteStatus => {
        const c: any = conns.get(s.id);
        const meta = asRecord(c?.meta) ?? {};
        return {
          locationId: s.id,
          locationName: s.name,
          connected: !!c,
          mode: c ? c.mode : null,
          status: c?.status ?? null,
          lastError: c?.last_error ?? null,
          displayPhoneNumber: str(meta.display_phone_number, 40),
          verifiedName: str(meta.verified_name, 200),
          wabaId: str(meta.waba_id, 40),
          webhookPath: c?.mode === "own" && c.webhook_key ? webhookPath(c.webhook_key) : null,
        };
      });
    });
  }

  /**
   * Valida contra Meta y guarda la conexión propia del sitio (una por sitio). Todo se comprueba ANTES de escribir: un
   * token malo, un número ajeno o una cuenta que no coincide no dejan nada guardado. Reconectar un sitio que ya tenía
   * conexión propia conserva su URL de webhook y su token de verificación (la app de Meta no hay que reconfigurarla).
   */
  async connect(tenantId: string, locationId: string, input: WhatsAppConnectInput): Promise<WhatsAppSetup> {
    const key = this.o.key;
    if (!key) throw new WhatsAppConnectError("encryption_unavailable", "Falta INTEGRATIONS_KEY: no se pueden guardar credenciales por sitio");
    const phoneNumberId = (input.phoneNumberId ?? "").trim();
    const wabaId = (input.wabaId ?? "").trim();
    const accessToken = (input.accessToken ?? "").trim();
    const appSecret = (input.appSecret ?? "").trim();
    if (!ID_RE.test(phoneNumberId) || !ID_RE.test(wabaId) || !TOKEN_RE.test(accessToken) || !SECRET_RE.test(appSecret)) {
      throw new WhatsAppConnectError("invalid_input", "Revisa el id del número, el id de la cuenta, el token y el App Secret");
    }
    const exists = await withTenant(this.o.db, tenantId, async (tx) => (await tx.query("SELECT 1 FROM locations WHERE id = $1", [locationId])).rowCount);
    if (!exists) throw new WhatsAppConnectError("location_not_found", "Sitio no encontrado");

    // 1. Meta primero: nada se guarda si el token, el número o la cuenta no cuadran
    let phone: WhatsAppPhoneInfo;
    try {
      phone = await this.o.graph.phoneNumber(phoneNumberId, accessToken);
    } catch (err) {
      throw mapGraphError(err);
    }
    try {
      // "unverifiable" (cuentas con más de 500 números): el token ya leyó ese número (paso anterior) y la cuenta es legible con
      // el mismo token; se acepta en vez de dar un "no coincide" falso. Un número de otra cuenta solo se atrapa si la lista cabe.
      if ((await this.o.graph.wabaHasPhone(wabaId, phoneNumberId, accessToken)) === false) {
        throw new WhatsAppConnectError("waba_mismatch", "El número no pertenece a esa cuenta de WhatsApp Business");
      }
    } catch (err) {
      // una cuenta que no existe o que el token no ve es una cuenta que no coincide
      const mapped = mapGraphError(err);
      throw mapped.reason === "number_not_found" ? new WhatsAppConnectError("waba_mismatch", "El token no tiene acceso a esa cuenta de WhatsApp Business") : mapped;
    }

    // 2. Suscribir la app a la cuenta: sin esto la conexión queda "conectada" y no llega ningún mensaje
    try {
      await this.o.graph.subscribeApp(wabaId, accessToken);
    } catch (err) {
      const mapped = mapGraphError(err);
      if (mapped.reason === "invalid_token" || mapped.reason === "unavailable") throw mapped;
      throw new WhatsAppConnectError("subscribe_failed", "Meta no permitió suscribir la app a la cuenta de WhatsApp Business");
    }

    // 3. Guardar (una conexión por sitio; el id de la fila es el AAD de todo lo cifrado)
    const meta = {
      waba_id: wabaId,
      display_phone_number: phone.displayPhoneNumber,
      verified_name: phone.verifiedName,
      quality_rating: phone.qualityRating,
    };
    try {
      return await withTenant(this.o.db, tenantId, async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`channel_conn:${locationId}:whatsapp`]);
        const ex = (await tx.query("SELECT id, mode, webhook_key, verify_token_enc FROM channel_connections WHERE location_id = $1 AND provider = 'whatsapp'", [locationId])).rows[0];
        const id: string = ex?.id ?? randomUUID();
        const reuse = ex?.mode === "own" && ex.webhook_key && ex.verify_token_enc;
        const webhookKey: string = reuse ? ex.webhook_key : newKey();
        const verifyToken: string = reuse ? decryptSecret(ex.verify_token_enc, key, ownSecretAad(id, "verify")) : newVerifyToken();
        await tx.query(
          `INSERT INTO channel_connections
             (id, tenant_id, location_id, provider, external_account_id, display_name, token_enc, token_expires_at, token_issued_at,
              status, last_error, mode, webhook_key, secret_enc, verify_token_enc, meta)
           VALUES ($1, $2, $3, 'whatsapp', $4, $5, $6, NULL, $7, 'ok', NULL, 'own', $8, $9, $10, $11)
           ON CONFLICT (location_id, provider) DO UPDATE
             SET external_account_id = EXCLUDED.external_account_id, display_name = EXCLUDED.display_name,
                 token_enc = EXCLUDED.token_enc, token_expires_at = NULL, token_issued_at = EXCLUDED.token_issued_at,
                 status = 'ok', last_error = NULL, mode = 'own', webhook_key = EXCLUDED.webhook_key,
                 secret_enc = EXCLUDED.secret_enc, verify_token_enc = EXCLUDED.verify_token_enc, meta = EXCLUDED.meta, updated_at = now()`,
          [
            id,
            tenantId,
            locationId,
            phoneNumberId,
            phone.verifiedName ?? phone.displayPhoneNumber,
            encryptSecret(accessToken, key, ownSecretAad(id, "token")),
            this.clock(),
            webhookKey,
            encryptSecret(appSecret, key, ownSecretAad(id, "secret")),
            reuse ? ex.verify_token_enc : encryptSecret(verifyToken, key, ownSecretAad(id, "verify")),
            JSON.stringify(meta),
          ],
        );
        return { locationId, phoneNumberId, wabaId, displayPhoneNumber: phone.displayPhoneNumber, verifiedName: phone.verifiedName, webhookPath: webhookPath(webhookKey), verifyToken };
      });
    } catch (err) {
      // el número pertenece a un solo sitio del mundo: el motivo no dice de quién es
      if ((err as { code?: string }).code === "23505") throw new WhatsAppConnectError("account_in_use", "Ese número ya está conectado");
      throw err;
    }
  }

  /** La URL del webhook y el token de verificación de una conexión propia (para pegarlos en Meta). Solo administradores. */
  async readSetup(tenantId: string, locationId: string): Promise<WhatsAppSetup> {
    const key = this.requireKey();
    return withTenant(this.o.db, tenantId, async (tx) => {
      const c = await ownConnection(tx, locationId, "id, external_account_id, webhook_key, verify_token_enc, meta");
      if (!c) throw new WhatsAppConnectError("not_connected", "Este sitio no tiene WhatsApp propio conectado");
      const meta = asRecord(c.meta) ?? {};
      return {
        locationId,
        phoneNumberId: c.external_account_id,
        wabaId: str(meta.waba_id, 40),
        displayPhoneNumber: str(meta.display_phone_number, 40),
        verifiedName: str(meta.verified_name, 200),
        webhookPath: webhookPath(c.webhook_key),
        verifyToken: decryptSecret(c.verify_token_enc, key, ownSecretAad(c.id, "verify")),
      };
    });
  }

  /** Cambia la URL del webhook y el token de verificación (si se filtraron): hay que pegar los nuevos en Meta. */
  async rotateWebhook(tenantId: string, locationId: string): Promise<WhatsAppSetup> {
    const key = this.requireKey();
    const keyNew = newKey();
    const verify = newVerifyToken();
    await withTenant(this.o.db, tenantId, async (tx) => {
      const c = (await tx.query("SELECT id FROM channel_connections WHERE location_id = $1 AND provider = 'whatsapp' AND mode = 'own' FOR UPDATE", [locationId])).rows[0];
      if (!c) throw new WhatsAppConnectError("not_connected", "Este sitio no tiene WhatsApp propio conectado");
      await tx.query("UPDATE channel_connections SET webhook_key = $2, verify_token_enc = $3, updated_at = now() WHERE id = $1", [c.id, keyNew, encryptSecret(verify, key, ownSecretAad(c.id, "verify"))]);
    });
    return this.readSetup(tenantId, locationId);
  }

  /** Da de baja la conexión propia: borra la fila (token, secreto y clave) y la URL deja de funcionar. Meta no se toca. */
  async disconnect(tenantId: string, locationId: string): Promise<void> {
    const { rowCount } = await withTenant(this.o.db, tenantId, (tx) =>
      tx.query("DELETE FROM channel_connections WHERE location_id = $1 AND provider = 'whatsapp' AND mode = 'own'", [locationId]),
    );
    if (!rowCount) throw new WhatsAppConnectError("not_connected", "Este sitio no tiene WhatsApp propio conectado");
  }

  // ---------- lo que usa el webhook ----------

  /** Negocio y conexión de la clave de la URL (solo ids; solo conexiones propias en buen estado), o null. */
  async findByWebhookKey(webhookKey: string): Promise<{ tenantId: string; connectionId: string } | null> {
    if (!WHATSAPP_WEBHOOK_KEY_RE.test(webhookKey)) return null;
    const { rows } = await this.o.db.query("SELECT * FROM channel_connection_by_webhook_key($1)", [webhookKey]);
    const r = rows[0];
    return r && r.provider === "whatsapp" ? { tenantId: r.tenant_id, connectionId: r.connection_id } : null;
  }

  /** Los secretos de una conexión propia para verificar un webhook; null si no existe, no está 'ok' o no se descifra. */
  async readWebhookConnection(tenantId: string, connectionId: string): Promise<WhatsAppWebhookConnection | null> {
    const key = this.o.key;
    if (!key) return null;
    return withTenant(this.o.db, tenantId, async (tx) => {
      const c = (await tx.query("SELECT id, location_id, external_account_id, secret_enc, verify_token_enc FROM channel_connections WHERE id = $1 AND provider = 'whatsapp' AND mode = 'own' AND status = 'ok'", [connectionId])).rows[0];
      if (!c) return null;
      try {
        return {
          tenantId,
          connectionId,
          locationId: c.location_id,
          phoneNumberId: c.external_account_id,
          appSecret: decryptSecret(c.secret_enc, key, ownSecretAad(c.id, "secret")),
          verifyToken: decryptSecret(c.verify_token_enc, key, ownSecretAad(c.id, "verify")),
        };
      } catch {
        return null;
      }
    });
  }

  private requireKey(): string | Buffer {
    if (!this.o.key) throw new WhatsAppConnectError("encryption_unavailable", "Falta INTEGRATIONS_KEY: no se pueden leer credenciales por sitio");
    return this.o.key;
  }
}

/**
 * La conexión propia de WhatsApp de un sitio (una consulta con las columnas pedidas; nunca `SELECT *`: así los secretos no se
 * cargan en memoria si no hacen falta). `columns` es siempre texto fijo del código, nunca entrada de usuario.
 */
export async function ownConnection(tx: Tx, locationId: string, columns: string): Promise<any | undefined> {
  return (await tx.query(`SELECT ${columns} FROM channel_connections WHERE location_id = $1 AND provider = 'whatsapp' AND mode = 'own'`, [locationId])).rows[0];
}

/** ¿El sitio tiene conexión propia de WhatsApp? */
export async function hasOwnConnection(tx: Tx, locationId: string): Promise<boolean> {
  return !!(await ownConnection(tx, locationId, "1"));
}

/** Error de Meta o del servicio → motivo fijo (nunca el texto de Meta). */
function mapGraphError(err: unknown): WhatsAppConnectError {
  if (err instanceof WhatsAppConnectError) return err;
  if (err instanceof WhatsAppGraphError) {
    if (err.info.authProblem) return new WhatsAppConnectError("invalid_token", "Meta rechazó el token");
    if (err.info.transient || err.info.httpStatus === 0 || err.info.httpStatus >= 500) return new WhatsAppConnectError("unavailable", "No se pudo consultar a Meta; inténtalo de nuevo");
    // 100 (no existe o sin permiso), 10, 200-299 (permisos), 400/403/404: el token no ve ese número o esa cuenta
    return new WhatsAppConnectError("number_not_found", "El token no tiene acceso a ese número o cuenta");
  }
  return new WhatsAppConnectError("unavailable", "No se pudo consultar a Meta; inténtalo de nuevo");
}
