import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { MAX_KNOWLEDGE_FILE_BYTES, MAX_KNOWLEDGE_HTML_BYTES, MAX_KNOWLEDGE_URL_LENGTH } from "@hablahora/contracts";
import { KnowledgeError } from "./errors.js";
import { mimeEssence } from "./extract.js";

// Descarga segura de enlaces. Solo node:https y node:http (sin fetch ni undici) para controlar la
// conexión: la dirección IP se valida AL CONECTAR (anti DNS rebinding), también tras cada redirección.
// El que llama no puede pasar cabeceras ni cookies: se envía siempre lo mismo.

export interface FetchedPage {
  bytes: Buffer;
  /** content-type tal como llegó (con el charset, si lo trae) */
  mime: string;
  /** dirección final, tras las redirecciones */
  finalUrl: string;
}

export type Fetcher = (url: string) => Promise<FetchedPage>;

// ---------- Direcciones prohibidas ----------

const blocked = new net.BlockList();
function block(list: [string, number][], family: "ipv4" | "ipv6") {
  for (const [addr, prefix] of list) blocked.addSubnet(addr, prefix, family);
}
block(
  [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16], // incluye 169.254.169.254 (metadatos de la nube)
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4], // incluye 255.255.255.255
  ],
  "ipv4",
);
block(
  [
    ["::", 128],
    ["::", 96], // compatibles con IPv4 (obsoletas): ::127.0.0.1
    ["::1", 128],
    ["64:ff9b::", 96], // NAT64
    ["100::", 64], // descarte
    ["2001::", 32], // Teredo
    ["2001:db8::", 32], // documentación
    ["2002::", 16], // 6to4: lleva una IPv4 adentro
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ],
  "ipv6",
);

/** IPv6 → 16 bytes, o null si no es una dirección válida (o trae zona %). */
function parseIPv6(addr: string): number[] | null {
  if (addr.includes("%")) return null;
  let a = addr.toLowerCase();
  const tail4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(a)?.[1];
  if (tail4) {
    if (!net.isIPv4(tail4)) return null;
    const o = tail4.split(".").map(Number);
    a = a.slice(0, -tail4.length) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(missing).fill("0") : []), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

/** ¿Es una dirección a la que no se debe conectar? Lo que no se puede interpretar también se prohíbe. */
export function isBlockedAddress(address: string): boolean {
  const host = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (net.isIPv4(host)) return blocked.check(host, "ipv4");
  if (!net.isIPv6(host)) return true;
  const bytes = parseIPv6(host);
  if (!bytes) return true;
  // IPv4 dentro de IPv6 (::ffff:a.b.c.d): vale lo que valga la IPv4 de adentro
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return blocked.check(bytes.slice(12).join("."), "ipv4");
  }
  return blocked.check(host, "ipv6");
}

// ---------- Resolución de nombres validada al conectar ----------

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

const defaultResolver: Resolver = async (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

const BLOCKED_CODE = "EKNOWLEDGE_BLOCKED";
const blockedError = () => Object.assign(new Error("dirección no permitida"), { code: BLOCKED_CODE });

/**
 * `lookup` para http.request: Node lo llama justo antes de abrir cada conexión, así que lo que se valida
 * es la dirección a la que realmente se conecta (un nombre que cambia de IP entre una consulta y otra
 * no sirve). Si CUALQUIERA de las direcciones del nombre está prohibida, se rechaza todo el nombre.
 */
export function createSafeLookup(resolve: Resolver = defaultResolver, allowPrivate = false): net.LookupFunction {
  return ((hostname: string, options: { all?: boolean; family?: number | string }, callback: (...args: unknown[]) => void) => {
    resolve(hostname).then(
      (all) => {
        const family = Number(options?.family) || 0;
        const addrs = all.filter((a) => !family || a.family === family);
        if (addrs.length === 0) return callback(Object.assign(new Error("sin direcciones"), { code: "ENOTFOUND" }));
        if (!allowPrivate && addrs.some((a) => isBlockedAddress(a.address))) return callback(blockedError());
        if (options?.all) return callback(null, addrs);
        callback(null, addrs[0].address, addrs[0].family);
      },
      (err) => callback(err),
    );
  }) as net.LookupFunction;
}

// ---------- Validación de direcciones web ----------

const blockedUrl = (msg = "no se puede leer esa dirección") => new KnowledgeError("knowledge_url_blocked", msg);

/** Esquema, usuario/clave, puerto y, si el host es una IP escrita, que no sea privada. Se repite en cada redirección. */
export function assertFetchableUrl(url: URL, allowPrivate = false): void {
  if (url.href.length > MAX_KNOWLEDGE_URL_LENGTH) throw blockedUrl("la dirección es demasiado larga");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw blockedUrl("solo se pueden leer direcciones http o https");
  if (url.username || url.password) throw blockedUrl("la dirección no puede incluir usuario ni clave");
  if (!url.hostname) throw blockedUrl("la dirección no es válida");
  if (!allowPrivate) {
    if (url.port !== "" && url.port !== "80" && url.port !== "443") throw blockedUrl();
    // si el host es una IP escrita no hay búsqueda de DNS: se valida aquí
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    if (net.isIP(host) && isBlockedAddress(host)) throw blockedUrl();
    // "localhost" y sus subdominios: al conectar también se bloquearían (resuelven a loopback), pero así se avisa al registrar
    if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) throw blockedUrl();
  }
}

// ---------- Google Docs públicos ----------

const NOT_PUBLIC = "El documento no es público: compártelo con 'cualquiera con el enlace'.";
const notPublic = () => new KnowledgeError("knowledge_fetch_failed", NOT_PUBLIC);

/** Documento, hoja o presentación de Google → su exportación a texto. null si no es uno. */
export function googleExportUrl(url: URL): { url: URL; csv: boolean } | null {
  if (url.hostname !== "docs.google.com") return null;
  const m = /^\/(document|spreadsheets|presentation)\/d\/([\w-]{10,})(?:\/|$)/.exec(url.pathname);
  if (!m || m[2] === "e") return null; // /d/e/… es una página publicada: se lee como web
  const id = m[2];
  const out = new URL(`https://docs.google.com/${m[1]}/d/${id}/`);
  if (m[1] === "presentation") out.pathname += "export/txt";
  else out.pathname += "export";
  if (m[1] === "document") out.search = "?format=txt";
  if (m[1] === "spreadsheets") out.search = "?format=csv";
  return { url: out, csv: m[1] === "spreadsheets" };
}

const isGoogleHost = (h: string) => h === "docs.google.com" || h === "accounts.google.com" || h === "drive.google.com";

// ---------- Transporte ----------

export interface TransportRequest {
  url: URL;
  headers: Record<string, string>;
  lookup: net.LookupFunction;
  signal: AbortSignal;
}
export interface TransportResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}
/** Hace una petición GET. Se puede reemplazar en las pruebas (sin red). */
export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

const nodeTransport: Transport = ({ url, headers, lookup, signal }) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
        lookup,
        agent: false, // una conexión nueva por petición: el lookup siempre se ejecuta
        signal,
      },
      (res) => {
        const flat: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) flat[k] = Array.isArray(v) ? v[0] : v;
        resolve({ status: res.statusCode ?? 0, headers: flat, body: res, close: () => res.destroy() });
      },
    );
    req.on("error", reject);
    req.end();
  });

// ---------- Descarga ----------

export interface FetchOptions {
  /** Permite direcciones privadas y cualquier puerto (solo desarrollo y tests; la API lo prohíbe en producción). */
  allowPrivate?: boolean;
  /** tope del cuerpo, en bytes (2 MB por defecto) */
  maxBytes?: number;
  /** tope del cuerpo cuando es un PDF (10 MB por defecto) */
  maxPdfBytes?: number;
  maxRedirects?: number;
  /** tiempo máximo de todo el proceso, redirecciones incluidas (10 s por defecto) */
  timeoutMs?: number;
  resolve?: Resolver;
  transport?: Transport;
}

const USER_AGENT = "Mozilla/5.0 (compatible; HablaHoraBot/1.0)";
const ALLOWED_TYPES = new Set(["text/html", "application/xhtml+xml", "text/plain", "application/pdf"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const failed = (msg: string) => new KnowledgeError("knowledge_fetch_failed", msg);

export async function fetchPublicUrl(rawUrl: string, opts: FetchOptions = {}): Promise<FetchedPage> {
  const allowPrivate = opts.allowPrivate ?? false;
  const maxBytes = opts.maxBytes ?? MAX_KNOWLEDGE_HTML_BYTES;
  const maxPdfBytes = opts.maxPdfBytes ?? MAX_KNOWLEDGE_FILE_BYTES;
  const maxRedirects = opts.maxRedirects ?? 3;
  const transport = opts.transport ?? nodeTransport;
  const lookup = createSafeLookup(opts.resolve, allowPrivate);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10_000);
  try {
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      throw blockedUrl("la dirección no es válida");
    }
    assertFetchableUrl(url, allowPrivate);
    const google = googleExportUrl(url);
    if (google) url = google.url;
    const allowCsv = google?.csv ?? false;
    const viaGoogle = google !== null;

    for (let hop = 0; ; hop++) {
      assertFetchableUrl(url, allowPrivate);
      let res: TransportResponse;
      try {
        res = await transport({
          url,
          headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/pdf;q=0.9", "accept-encoding": "identity" },
          lookup,
          signal: controller.signal,
        });
      } catch (err) {
        throw mapNetworkError(err, controller.signal.aborted);
      }

      try {
        if (REDIRECTS.has(res.status) && res.headers.location) {
          if (hop >= maxRedirects) throw failed("la página redirige demasiadas veces");
          let next: URL;
          try {
            next = new URL(res.headers.location, url);
          } catch {
            throw failed("la página redirige a una dirección no válida");
          }
          if (url.protocol === "https:" && next.protocol === "http:") throw blockedUrl("la página redirige a una conexión no segura");
          if (viaGoogle && next.hostname === "accounts.google.com") throw notPublic();
          assertFetchableUrl(next, allowPrivate);
          url = next;
          continue;
        }

        if (viaGoogle && (res.status === 401 || res.status === 403)) throw notPublic();
        if (res.status < 200 || res.status >= 300) throw failed(`la página devolvió un error (${res.status})`);

        const type = mimeEssence(res.headers["content-type"]);
        if (viaGoogle && isGoogleHost(url.hostname) && (type === "text/html" || type === "application/xhtml+xml")) {
          throw notPublic(); // inicio de sesión de Google en lugar del documento
        }
        if (!ALLOWED_TYPES.has(type) && !(allowCsv && type === "text/csv")) {
          throw new KnowledgeError("knowledge_unsupported_type", "no es una página de texto");
        }
        const limit = type === "application/pdf" ? maxPdfBytes : maxBytes;
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > limit) throw tooLarge();

        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for await (const chunk of res.body) {
            total += chunk.length;
            if (total > limit) throw tooLarge();
            chunks.push(Buffer.from(chunk));
          }
        } catch (err) {
          if (err instanceof KnowledgeError) throw err;
          throw mapNetworkError(err, controller.signal.aborted);
        }
        if (controller.signal.aborted) throw failed("la página no respondió");
        return { bytes: Buffer.concat(chunks), mime: res.headers["content-type"] ?? type, finalUrl: url.href };
      } finally {
        res.close();
      }
    }
  } finally {
    clearTimeout(timer);
    // si algo quedó abierto, el abort lo corta
    controller.abort();
  }
}

const tooLarge = () => new KnowledgeError("knowledge_too_large", "la página es demasiado grande");

function mapNetworkError(err: unknown, aborted: boolean): KnowledgeError {
  if (err instanceof KnowledgeError) return err;
  const code = (err as { code?: string })?.code;
  if (code === BLOCKED_CODE) return blockedUrl();
  if (aborted || (err as { name?: string })?.name === "AbortError") return failed("la página no respondió");
  return failed("la página no respondió");
}
