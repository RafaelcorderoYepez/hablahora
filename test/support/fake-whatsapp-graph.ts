/**
 * Graph API de WhatsApp falsa en memoria (por `fetch`) para la conexión por sitio: lee un número, lista los números de una
 * cuenta de WhatsApp Business y recibe los mensajes enviados. Cada número tiene su token (el de su negocio): un token que no
 * es el del número se rechaza con 401 / código 190, como Meta. Registra las llamadas y deja fallar un paso a la vez.
 */
export interface FakeWaNumber {
  token: string;
  waba: string;
  display: string;
  name: string;
}

export type FakeWaStep = "phone" | "waba" | "subscribe" | "send" | "read" | "templates";

export class FakeWhatsAppGraph {
  readonly numbers = new Map<string, FakeWaNumber>();
  readonly calls: { step: FakeWaStep; method: string; path: string; auth: string | null; query: Record<string, string>; body?: any }[] = [];
  /** envíos de mensajes aceptados */
  readonly sends: { phoneNumberId: string; auth: string; body: any }[] = [];
  /** cuentas a las que se suscribió la app */
  readonly subscribed = new Set<string>();
  readonly failures = new Map<FakeWaStep, [number, unknown]>();
  /** plantillas de la cuenta (waba) que ve Meta: nombre + idioma -> estado (APPROVED, PENDING...) */
  readonly templates = new Map<string, { waba: string; name: string; language: string; status: string; category: string }>();
  /** fallos que se consumen: los siguientes N pedidos del paso fallan y luego vuelve a funcionar */
  readonly failuresLeft = new Map<FakeWaStep, { left: number; status: number; body: unknown }>();
  private wamidSeq = 0;
  /** tamaño de página de /{waba}/phone_numbers (para probar la paginación) */
  pageSize = 100;

  add(phoneNumberId: string, n: Partial<FakeWaNumber> = {}): FakeWaNumber {
    const num = { token: `EAAG-token-${phoneNumberId}`, waba: "900000000000001", display: "+56 9 1111 2222", name: "Salón Aurora", ...n };
    this.numbers.set(phoneNumberId, num);
    return num;
  }

  fail(step: FakeWaStep, status = 500, body: unknown = { error: { message: "falla de prueba", code: status === 500 ? 2 : 190 } }) {
    this.failures.set(step, [status, body]);
  }

  /** los próximos `times` pedidos del paso fallan con ese estado y cuerpo; después funciona */
  failTimes(step: FakeWaStep, times: number, status: number, body: unknown) {
    this.failuresLeft.set(step, { left: times, status, body });
  }

  addTemplate(waba: string, name: string, language = "es", status = "APPROVED", category = "UTILITY") {
    this.templates.set(`${waba}:${name}:${language}`, { waba, name, language, status, category });
  }

  /** envíos de plantilla aceptados */
  get templateSends() {
    return this.sends.filter((s) => s.body?.type === "template");
  }

  stepCalls(step: FakeWaStep) {
    return this.calls.filter((c) => c.step === step);
  }

  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    const query = Object.fromEntries(url.searchParams);
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const record = (step: FakeWaStep) => {
      this.calls.push({ step, method, path, auth, query, body });
      const once = this.failuresLeft.get(step);
      if (once && once.left > 0) {
        once.left--;
        return this.json(once.body, once.status);
      }
      const f = this.failures.get(step);
      return f ? this.json(f[1], f[0]) : null;
    };
    const badToken = () => this.json({ error: { message: "Invalid OAuth access token", type: "OAuthException", code: 190 } }, 401);
    const notFound = () => this.json({ error: { message: "Unsupported get request", type: "GraphMethodException", code: 100 } }, 400);

    let m = /^\/([^/]+)\/messages$/.exec(path);
    if (m && method === "POST") {
      const step: FakeWaStep = body?.status === "read" ? "read" : "send";
      const failed = record(step);
      if (failed) return failed;
      const num = this.numbers.get(m[1]);
      if (!num) return notFound();
      if (auth !== num.token) return badToken();
      if (step === "send") this.sends.push({ phoneNumberId: m[1], auth, body });
      return this.json({ messaging_product: "whatsapp", messages: [{ id: `wamid.out.${++this.wamidSeq}` }] });
    }
    m = /^\/([^/]+)\/message_templates$/.exec(path);
    if (m && method === "GET") {
      const failed = record("templates");
      if (failed) return failed;
      if (![...this.numbers.values()].some((n) => n.waba === m![1] && n.token === auth)) return badToken();
      const data = [...this.templates.values()].filter((t) => t.waba === m![1] && t.name === query.name).map((t) => ({ name: t.name, status: t.status, language: t.language, category: t.category }));
      return this.json({ data });
    }
    m = /^\/([^/]+)\/phone_numbers$/.exec(path);
    if (m && method === "GET") {
      const failed = record("waba");
      if (failed) return failed;
      const inWaba = [...this.numbers.entries()].filter(([, n]) => n.waba === m![1]);
      if (!inWaba.length) return notFound();
      // un token válido pero de otra cuenta no ve esta (Meta: código 100); uno desconocido es un token inválido (190)
      if (![...this.numbers.values()].some((n) => n.token === auth)) return badToken();
      if (!inWaba.some(([, n]) => n.token === auth)) return notFound();
      const start = query.after ? Number(query.after) : 0;
      const slice = inWaba.slice(start, start + this.pageSize);
      const end = start + slice.length;
      return this.json({
        data: slice.map(([id]) => ({ id })),
        paging: { cursors: { before: String(start), after: String(end) }, ...(end < inWaba.length ? { next: `https://graph.facebook.com/v23.0/${m![1]}/phone_numbers?after=${end}` } : {}) },
      });
    }
    m = /^\/([^/]+)\/subscribed_apps$/.exec(path);
    if (m && method === "POST") {
      const failed = record("subscribe");
      if (failed) return failed;
      if (![...this.numbers.values()].some((n) => n.waba === m![1] && n.token === auth)) return badToken();
      this.subscribed.add(m[1]);
      return this.json({ success: true });
    }
    m = /^\/([^/]+)$/.exec(path);
    if (m && method === "GET") {
      const failed = record("phone");
      if (failed) return failed;
      const num = this.numbers.get(m[1]);
      if (!num) return notFound();
      if (auth !== num.token) return badToken();
      return this.json({ id: m[1], display_phone_number: num.display, verified_name: num.name, quality_rating: "GREEN" });
    }
    return this.json({ error: { message: "ruta desconocida" } }, 404);
  };
}
