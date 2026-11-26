import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeError } from "../src/knowledge/errors.js";
import {
  assertFetchableUrl,
  createSafeLookup,
  fetchPublicUrl,
  googleExportUrl,
  isBlockedAddress,
  type Resolver,
  type Transport,
  type TransportResponse,
} from "../src/knowledge/fetch.js";

async function fails(p: Promise<unknown>): Promise<KnowledgeError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(KnowledgeError);
    return e as KnowledgeError;
  }
  throw new Error("debía fallar");
}

// ---------- servidor local (solo con allowPrivate: true) ----------

let server: http.Server;
let base: string;
const sentHeaders: http.IncomingHttpHeaders[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = req.url ?? "/";
    sentHeaders.push(req.headers);
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    };
    if (path === "/ok") return html("<html><title>Hola</title><body><p>Texto de prueba</p></body></html>");
    if (path === "/text") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("texto plano");
    }
    if (path === "/pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      return res.end(Buffer.alloc(3 * 1024 * 1024, 0x25)); // 3 MB: pasa el tope de PDF pero no el de HTML
    }
    if (path === "/json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end("{}");
    }
    if (path === "/image") {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end("x");
    }
    if (path === "/big") {
      // sin content-length: el tope se aplica mientras llega el cuerpo
      res.writeHead(200, { "content-type": "text/html" });
      const chunk = Buffer.alloc(256 * 1024, 0x61);
      let n = 0;
      const timer = setInterval(() => {
        if (res.destroyed || n++ > 100) {
          clearInterval(timer);
          return res.end();
        }
        res.write(chunk);
      }, 1);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (path === "/big-declared") {
      res.writeHead(200, { "content-type": "text/html", "content-length": String(50 * 1024 * 1024) });
      return res.end("corto");
    }
    if (path === "/hang") return; // nunca responde
    if (path === "/slow-body") {
      res.writeHead(200, { "content-type": "text/html" });
      res.write("<p>empieza");
      return; // y se queda colgado
    }
    if (path === "/r1") return redirect(res, "/r2");
    if (path === "/r2") return redirect(res, "/r3");
    if (path === "/r3") return redirect(res, "/ok");
    if (path === "/r4") return redirect(res, "/r1");
    if (path === "/loop") return redirect(res, "/loop");
    if (path === "/e404") {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("no");
    }
    if (path === "/e500") {
      res.writeHead(500);
      return res.end();
    }
    if (path === "/gzip") {
      // aunque se pida identity, si el servidor comprime el cuerpo no se descomprime: se lee tal cual
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      return res.end("no-es-gzip");
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

function redirect(res: http.ServerResponse, to: string, status = 302) {
  res.writeHead(status, { location: to });
  res.end();
}

const local = { allowPrivate: true };

describe("fetchPublicUrl contra un servidor local (allowPrivate)", () => {
  it("HTML, texto y PDF", async () => {
    const page = await fetchPublicUrl(`${base}/ok`, local);
    expect(page.bytes.toString()).toContain("Texto de prueba");
    expect(page.mime).toBe("text/html; charset=utf-8");
    expect(page.finalUrl).toBe(`${base}/ok`);
    expect((await fetchPublicUrl(`${base}/text`, local)).bytes.toString()).toBe("texto plano");
    // el PDF tiene tope más alto (10 MB)
    expect((await fetchPublicUrl(`${base}/pdf`, local)).bytes.length).toBe(3 * 1024 * 1024);
  });

  it("envía solo cabeceras fijas: sin cookies, sin credenciales, sin compresión, User-Agent genérico", async () => {
    sentHeaders.length = 0;
    await fetchPublicUrl(`${base}/ok`, local);
    const h = sentHeaders[0];
    expect(h["accept-encoding"]).toBe("identity");
    expect(h["user-agent"]).toMatch(/^Mozilla\/5\.0 \(compatible; HablaHoraBot\/1\.0\)$/);
    expect(h.cookie).toBeUndefined();
    expect(h.authorization).toBeUndefined();
    expect(h.referer).toBeUndefined();
  });

  it("rechaza tipos que no son páginas de texto", async () => {
    expect((await fails(fetchPublicUrl(`${base}/json`, local))).message).toBe("no es una página de texto");
    expect((await fails(fetchPublicUrl(`${base}/image`, local))).reason).toBe("knowledge_unsupported_type");
  });

  it("el tope de tamaño se aplica mientras llega el cuerpo (y al declararlo)", async () => {
    const e = await fails(fetchPublicUrl(`${base}/big`, local));
    expect(e).toMatchObject({ reason: "knowledge_too_large", message: "la página es demasiado grande" });
    expect((await fails(fetchPublicUrl(`${base}/big-declared`, local))).reason).toBe("knowledge_too_large");
    // el PDF de 3 MB no pasa con un tope más bajo
    expect((await fails(fetchPublicUrl(`${base}/pdf`, { ...local, maxPdfBytes: 1024 * 1024 }))).reason).toBe("knowledge_too_large");
  });

  it("tiempo máximo: sin respuesta y con el cuerpo a medias", async () => {
    const t0 = Date.now();
    const e1 = await fails(fetchPublicUrl(`${base}/hang`, { ...local, timeoutMs: 300 }));
    expect(e1).toMatchObject({ reason: "knowledge_fetch_failed", message: "la página no respondió" });
    expect(Date.now() - t0).toBeLessThan(3000);
    const e2 = await fails(fetchPublicUrl(`${base}/slow-body`, { ...local, timeoutMs: 300 }));
    expect(e2.message).toBe("la página no respondió");
  });

  it("sigue hasta 3 redirecciones; con más se rinde, y los bucles también", async () => {
    const page = await fetchPublicUrl(`${base}/r1`, local);
    expect(page.finalUrl).toBe(`${base}/ok`);
    expect((await fails(fetchPublicUrl(`${base}/r4`, local))).message).toBe("la página redirige demasiadas veces");
    expect((await fails(fetchPublicUrl(`${base}/loop`, local))).message).toBe("la página redirige demasiadas veces");
  });

  it("errores HTTP con un mensaje claro", async () => {
    expect((await fails(fetchPublicUrl(`${base}/e404`, local))).message).toBe("la página devolvió un error (404)");
    expect((await fails(fetchPublicUrl(`${base}/e500`, local))).message).toBe("la página devolvió un error (500)");
  });

  it("no pide compresión ni la descomprime", async () => {
    expect((await fetchPublicUrl(`${base}/gzip`, local)).bytes.toString()).toBe("no-es-gzip");
  });

  it("un servidor que no existe", async () => {
    const e = await fails(fetchPublicUrl("http://127.0.0.1:1/", local));
    expect(e).toMatchObject({ reason: "knowledge_fetch_failed", message: "la página no respondió" });
  });

  it("sin allowPrivate, el servidor local no se puede leer (puerto y dirección)", async () => {
    expect((await fails(fetchPublicUrl(`${base}/ok`))).reason).toBe("knowledge_url_blocked");
  });
});

// ---------- direcciones, URL y lookup ----------

describe("direcciones prohibidas", () => {
  it.each([
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.9.9.9",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.5", "192.0.2.7", "192.168.1.1", "198.18.0.1", "198.19.255.255",
    "198.51.100.9", "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:169.254.169.254", "::127.0.0.1",
    "64:ff9b::7f00:1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1", "2002:7f00:1::1", "2001::1", "[::1]", "no-es-una-ip", "fe80::1%eth0",
  ])("%s está prohibida", (addr) => {
    expect(isBlockedAddress(addr)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "198.17.255.255", "198.20.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8"])(
    "%s es pública",
    (addr) => {
      expect(isBlockedAddress(addr)).toBe(false);
    },
  );
});

describe("assertFetchableUrl", () => {
  const bad = (u: string, allowPrivate = false) => {
    try {
      assertFetchableUrl(new URL(u), allowPrivate);
    } catch (e) {
      expect((e as KnowledgeError).reason).toBe("knowledge_url_blocked");
      return (e as KnowledgeError).message;
    }
    throw new Error(`debía rechazar ${u}`);
  };

  it("solo http y https", () => {
    for (const u of ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/", "javascript:alert(1)", "data:text/plain,hola"]) {
      expect(bad(u)).toBe("solo se pueden leer direcciones http o https");
    }
  });

  it("sin usuario ni clave", () => {
    expect(bad("https://usuario:clave@example.com/")).toMatch(/usuario ni clave/);
    expect(bad("https://usuario@example.com/")).toMatch(/usuario ni clave/);
    expect(bad("https://usuario@example.com/", true)).toMatch(/usuario ni clave/); // tampoco con allowPrivate
  });

  it("IP escritas: loopback, metadatos, IPv6, mapeadas, CGNAT y formas raras", () => {
    for (const u of [
      "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://[::ffff:10.0.0.1]/", "http://100.64.0.1/",
      "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://0/", "https://[fe80::1]/", "http://[fd00::1]:80/",
    ]) {
      expect(bad(u)).toBe("no se puede leer esa dirección");
    }
  });

  it("localhost y sus subdominios se rechazan al registrar (con allowPrivate, no)", () => {
    for (const u of ["http://localhost/", "https://LOCALHOST/x", "http://app.localhost/", "http://localhost:80/"]) {
      expect(bad(u)).toBe("no se puede leer esa dirección");
    }
    expect(() => assertFetchableUrl(new URL("http://localhost:3000/"), true)).not.toThrow();
    expect(() => assertFetchableUrl(new URL("https://localhost.example.com/"))).not.toThrow(); // solo el nombre localhost
  });

  it("puertos: solo 80 y 443 (cualquiera con allowPrivate)", () => {
    expect(bad("http://example.com:22/")).toBe("no se puede leer esa dirección");
    expect(bad("https://example.com:6379/")).toBe("no se puede leer esa dirección");
    expect(bad("http://example.com:8080/")).toBe("no se puede leer esa dirección");
    expect(() => assertFetchableUrl(new URL("http://example.com:80/"))).not.toThrow();
    expect(() => assertFetchableUrl(new URL("https://example.com:443/x"))).not.toThrow();
    expect(() => assertFetchableUrl(new URL("https://example.com/x"))).not.toThrow();
    expect(() => assertFetchableUrl(new URL("http://127.0.0.1:6379/"), true)).not.toThrow();
  });

  it("direcciones demasiado largas", () => {
    expect(bad(`https://example.com/${"a".repeat(2100)}`)).toBe("la dirección es demasiado larga");
  });

  it("fetchPublicUrl las rechaza antes de tocar la red", async () => {
    const transport: Transport = async () => {
      throw new Error("no debería conectar");
    };
    for (const u of ["file:///etc/passwd", "http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "https://u:p@example.com/", "http://example.com:22/", "no es una url", ""]) {
      const e = await fails(fetchPublicUrl(u, { transport }));
      expect(e.reason).toBe("knowledge_url_blocked");
      expect(e.message).not.toMatch(/\d+\.\d+\.\d+\.\d+/); // no revela direcciones
    }
  });
});

describe("createSafeLookup (validación al conectar)", () => {
  const run = (lookup: ReturnType<typeof createSafeLookup>, host: string, all = true) =>
    new Promise<{ err: (Error & { code?: string }) | null; result: unknown }>((resolve) => {
      (lookup as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void)(host, { all }, (err: unknown, result: unknown) =>
        resolve({ err: err as Error | null, result }),
      );
    });

  it("un nombre público pasa y uno que resuelve a una IP privada se rechaza", async () => {
    const resolver: Resolver = async (h) => (h === "publico.test" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "10.0.0.5", family: 4 }]);
    const lookup = createSafeLookup(resolver);
    expect((await run(lookup, "publico.test")).result).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect((await run(lookup, "interno.test")).err?.code).toBe("EKNOWLEDGE_BLOCKED");
  });

  it("DNS rebinding: la primera consulta es pública y la del momento de conectar es privada", async () => {
    let calls = 0;
    const resolver: Resolver = async () => (++calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const lookup = createSafeLookup(resolver);
    expect((await run(lookup, "rebind.test")).err).toBeNull();
    expect((await run(lookup, "rebind.test")).err?.code).toBe("EKNOWLEDGE_BLOCKED");
  });

  it("si UNA de las direcciones es privada se rechaza el nombre entero", async () => {
    const lookup = createSafeLookup(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:10.0.0.1", family: 6 },
    ]);
    expect((await run(lookup, "mixto.test")).err?.code).toBe("EKNOWLEDGE_BLOCKED");
  });

  it("formato clásico (sin all) y filtro por familia; sin direcciones es ENOTFOUND", async () => {
    const lookup = createSafeLookup(async () => [{ address: "8.8.8.8", family: 4 }]);
    const r = await new Promise<unknown[]>((resolve) =>
      (lookup as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void)("x.test", {}, (...a) => resolve(a)),
    );
    expect(r).toEqual([null, "8.8.8.8", 4]);
    expect((await run(createSafeLookup(async () => []), "vacio.test")).err?.code).toBe("ENOTFOUND");
    expect((await run(lookup, "x.test", true)).result).toEqual([{ address: "8.8.8.8", family: 4 }]);
  });

  it("allowPrivate lo desactiva (solo desarrollo y tests)", async () => {
    const lookup = createSafeLookup(async () => [{ address: "127.0.0.1", family: 4 }], true);
    expect((await run(lookup, "local.test")).err).toBeNull();
  });
});

// ---------- transporte simulado (sin red): redirecciones, rebinding y Google ----------

interface Scripted {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** Transporte falso: como Node, ejecuta `lookup` al "conectar" (si el host no es una IP) y luego responde con el guion. */
function fakeTransport(script: (url: URL, n: number) => Scripted) {
  const seen: string[] = [];
  const transport: Transport = async ({ url, lookup }) => {
    seen.push(url.href);
    const host = url.hostname;
    if (!/^[\d.]+$/.test(host) && !host.startsWith("[")) {
      await new Promise<void>((resolve, reject) => {
        (lookup as unknown as (h: string, o: object, cb: (e: Error | null) => void) => void)(host, { all: true }, (err) => (err ? reject(err) : resolve()));
      });
    }
    const r = script(url, seen.length);
    const data = Buffer.from(r.body ?? "");
    const res: TransportResponse = {
      status: r.status ?? 200,
      headers: { "content-type": "text/html; charset=utf-8", ...r.headers },
      body: (async function* () {
        yield data;
      })(),
      close() {},
    };
    return res;
  };
  return { transport, seen };
}

const publicDns: Resolver = async () => [{ address: "93.184.216.34", family: 4 }];

describe("redirecciones y DNS con transporte simulado", () => {
  it("cadena de redirecciones válida", async () => {
    const { transport, seen } = fakeTransport((url) =>
      url.pathname === "/a" ? { status: 301, headers: { location: "/b" } } : url.pathname === "/b" ? { status: 302, headers: { location: "https://otro.test/c" } } : { body: "final" },
    );
    const page = await fetchPublicUrl("https://sitio.test/a", { transport, resolve: publicDns });
    expect(page.bytes.toString()).toBe("final");
    expect(seen).toEqual(["https://sitio.test/a", "https://sitio.test/b", "https://otro.test/c"]);
  });

  it("más de 3 redirecciones", async () => {
    const { transport } = fakeTransport((url) => ({ status: 302, headers: { location: `/${Number(url.pathname.slice(1) || 0) + 1}` } }));
    expect((await fails(fetchPublicUrl("https://sitio.test/0", { transport, resolve: publicDns }))).message).toBe("la página redirige demasiadas veces");
  });

  it("una redirección a una IP prohibida o a otro puerto se corta antes de conectar", async () => {
    for (const to of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1/", "http://[::1]/", "http://[::ffff:10.0.0.1]/", "http://100.64.0.1/", "https://sitio.test:6379/", "file:///etc/passwd", "ftp://sitio.test/"]) {
      const { transport, seen } = fakeTransport(() => ({ status: 302, headers: { location: to } }));
      const e = await fails(fetchPublicUrl("https://sitio.test/", { transport, resolve: publicDns }));
      expect(e.reason, to).toBe("knowledge_url_blocked");
      expect(seen).toEqual(["https://sitio.test/"]); // nunca se intentó el destino
    }
  });

  it("una redirección a un nombre que resuelve a una IP privada se rechaza al conectar", async () => {
    const resolver: Resolver = async (h) => (h === "malo.test" ? [{ address: "192.168.0.10", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);
    const { transport } = fakeTransport((url) => (url.hostname === "sitio.test" ? { status: 302, headers: { location: "https://malo.test/x" } } : { body: "secreto" }));
    expect((await fails(fetchPublicUrl("https://sitio.test/", { transport, resolve: resolver }))).reason).toBe("knowledge_url_blocked");
  });

  it("DNS rebinding en la petición: pública al validar la primera vez, privada al reconectar en la redirección", async () => {
    const hostCalls: Record<string, number> = {};
    const resolver: Resolver = async (h) => {
      hostCalls[h] = (hostCalls[h] ?? 0) + 1;
      return hostCalls[h] === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
    };
    const { transport } = fakeTransport((url) => (url.pathname === "/" ? { status: 302, headers: { location: "/segundo" } } : { body: "secreto" }));
    const e = await fails(fetchPublicUrl("https://rebind.test/", { transport, resolve: resolver }));
    expect(e.reason).toBe("knowledge_url_blocked");
    expect(hostCalls["rebind.test"]).toBe(2);
  });

  it("no se baja de https a http en una redirección", async () => {
    const { transport, seen } = fakeTransport(() => ({ status: 302, headers: { location: "http://sitio.test/inseguro" } }));
    const e = await fails(fetchPublicUrl("https://sitio.test/", { transport, resolve: publicDns }));
    expect(e).toMatchObject({ reason: "knowledge_url_blocked", message: "la página redirige a una conexión no segura" });
    expect(seen).toHaveLength(1);
  });

  it("http a https sí se permite", async () => {
    const { transport } = fakeTransport((url) => (url.protocol === "http:" ? { status: 301, headers: { location: "https://sitio.test/" } } : { body: "ok" }));
    expect((await fetchPublicUrl("http://sitio.test/", { transport, resolve: publicDns })).bytes.toString()).toBe("ok");
  });

  it("redirección con Location inválido", async () => {
    const { transport } = fakeTransport(() => ({ status: 302, headers: { location: "http://" } }));
    expect((await fails(fetchPublicUrl("https://sitio.test/", { transport, resolve: publicDns }))).reason).toBe("knowledge_fetch_failed");
  });
});

describe("Google Docs públicos", () => {
  const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

  it("reescribe a la exportación de texto", () => {
    expect(googleExportUrl(new URL(`https://docs.google.com/document/d/${ID}/edit?usp=sharing`))?.url.href).toBe(`https://docs.google.com/document/d/${ID}/export?format=txt`);
    expect(googleExportUrl(new URL(`https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`))).toMatchObject({ csv: true });
    expect(googleExportUrl(new URL(`https://docs.google.com/spreadsheets/d/${ID}/edit`))?.url.href).toBe(`https://docs.google.com/spreadsheets/d/${ID}/export?format=csv`);
    expect(googleExportUrl(new URL(`https://docs.google.com/presentation/d/${ID}/edit`))?.url.href).toBe(`https://docs.google.com/presentation/d/${ID}/export/txt`);
    expect(googleExportUrl(new URL(`https://docs.google.com/document/d/${ID}`))?.url.href).toBe(`https://docs.google.com/document/d/${ID}/export?format=txt`);
    expect(googleExportUrl(new URL("https://docs.google.com/document/d/e/2PACX-1vABC/pub"))).toBeNull();
    expect(googleExportUrl(new URL("https://example.com/document/d/abcdefghijkl/edit"))).toBeNull();
    expect(googleExportUrl(new URL("https://docs.google.com/forms/d/abcdefghijkl/edit"))).toBeNull();
  });

  it("lee un documento público (text/plain)", async () => {
    const { transport, seen } = fakeTransport(() => ({ headers: { "content-type": "text/plain; charset=utf-8" }, body: "Texto del documento" }));
    const page = await fetchPublicUrl(`https://docs.google.com/document/d/${ID}/edit`, { transport, resolve: publicDns });
    expect(page.bytes.toString()).toBe("Texto del documento");
    expect(seen[0]).toBe(`https://docs.google.com/document/d/${ID}/export?format=txt`);
  });

  it("una hoja pública llega como CSV", async () => {
    const { transport } = fakeTransport(() => ({ headers: { "content-type": "text/csv" }, body: "a,b\n1,2" }));
    const page = await fetchPublicUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit`, { transport, resolve: publicDns });
    expect(page.mime).toBe("text/csv");
  });

  it("text/csv fuera de una hoja de Google no se acepta", async () => {
    const { transport } = fakeTransport(() => ({ headers: { "content-type": "text/csv" }, body: "a,b" }));
    expect((await fails(fetchPublicUrl("https://sitio.test/datos.csv", { transport, resolve: publicDns }))).reason).toBe("knowledge_unsupported_type");
  });

  const NOT_PUBLIC = "El documento no es público: compártelo con 'cualquiera con el enlace'.";
  it("privado: 401/403, redirección a accounts.google.com o página de inicio de sesión", async () => {
    const url = `https://docs.google.com/document/d/${ID}/edit`;
    for (const script of [
      { status: 401 },
      { status: 403 },
      { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin?continue=x" } },
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<html>Inicia sesión</html>" },
    ] as Scripted[]) {
      const { transport } = fakeTransport(() => script);
      const e = await fails(fetchPublicUrl(url, { transport, resolve: publicDns }));
      expect(e.message).toBe(NOT_PUBLIC);
      expect(e.reason).toBe("knowledge_fetch_failed");
    }
  });

  it("un 404 de un documento de Google no dice que es privado", async () => {
    const { transport } = fakeTransport(() => ({ status: 404 }));
    expect((await fails(fetchPublicUrl(`https://docs.google.com/document/d/${ID}/edit`, { transport, resolve: publicDns }))).message).toBe("la página devolvió un error (404)");
  });
});
