import type { GoogleClientOptions } from "../../packages/core/src/integrations/google.js";

/**
 * Google Calendar falso en memoria, para los tests: implementa el `fetch` que usa `GoogleCalendarClient`
 * (token OAuth, lista de calendarios y eventos) con syncToken, paginación, 410, cancelados, transparencia,
 * día completo y propiedades extendidas. Registra cada llamada.
 */
export interface FakeEvent {
  id: string;
  status?: string;
  transparency?: string;
  summary?: string;
  description?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  extendedProperties?: { private?: Record<string, string> };
  [k: string]: unknown;
}

interface Calendar {
  name: string;
  /** rol de la cuenta en el calendario (por defecto owner) */
  accessRole?: string;
  events: Map<string, FakeEvent>;
  version: number;
  changes: { version: number; id: string }[];
}

export interface FakeCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: any;
}

interface Failure {
  match: (c: FakeCall) => boolean;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  times: number;
}

export class FakeGoogle {
  readonly apiBase = "https://fake.google/calendar/v3";
  readonly tokenUrl = "https://fake.google/token";
  readonly revokeUrl = "https://fake.google/revoke";
  calls: FakeCall[] = [];
  tokenCalls = 0;
  /** refresh tokens recibidos en el endpoint de token */
  refreshTokensSeen: string[] = [];
  revokedTokens: string[] = [];
  /** el canje del código no devuelve refresh_token (Google lo omite si ya hubo consentimiento) */
  omitRefreshToken = false;
  /** alcances que devuelve el canje del código (por defecto, los dos) */
  grantedScope: string | null = null;
  /** el token de refresco ya no vale (invalid_grant) */
  revoked = false;
  /** tamaño de página de events.list */
  pageSize = 250;
  /** el próximo POST de evento lo crea pero responde 500 (el cliente no se entera del id) */
  failAfterInsert = 0;
  /** los syncToken que ya existen dejan de valer (410) */
  expireSyncTokens = false;
  private calendars = new Map<string, Calendar>();
  private failures: Failure[] = [];
  private seq = 0;
  private accessSeq = 0;
  /** access tokens vigentes */
  private validAccess = new Set<string>();

  calendar(id: string, name = id): Calendar {
    let c = this.calendars.get(id);
    if (!c) {
      c = { name, events: new Map(), version: 1, changes: [] };
      this.calendars.set(id, c);
    }
    return c;
  }

  /** Crea o reemplaza un evento "del negocio" (como si lo hiciera el usuario en Google). */
  put(calendarId: string, ev: Omit<FakeEvent, "id"> & { id?: string }): FakeEvent {
    const c = this.calendar(calendarId);
    const full: FakeEvent = { status: "confirmed", ...ev, id: ev.id ?? `ext${++this.seq}` };
    c.events.set(full.id, full);
    c.changes.push({ version: ++c.version, id: full.id });
    return full;
  }

  /** Borra un evento como lo haría el usuario (en el sondeo incremental aparece "cancelled"). */
  remove(calendarId: string, id: string) {
    const c = this.calendar(calendarId);
    c.events.delete(id);
    c.changes.push({ version: ++c.version, id });
  }

  events(calendarId: string): FakeEvent[] {
    return [...this.calendar(calendarId).events.values()];
  }

  /** Eventos creados por HablaHora (llevan la marca privada). */
  ours(calendarId: string): FakeEvent[] {
    return this.events(calendarId).filter((e) => e.extendedProperties?.private?.hablahoraBooking);
  }

  /** La próxima(s) llamada(s) que cumplan `match` responden con ese estado. */
  failNext(match: (c: FakeCall) => boolean, status: number, opts: { times?: number; headers?: Record<string, string>; body?: unknown } = {}) {
    this.failures.push({ match, status, times: opts.times ?? 1, headers: opts.headers, body: opts.body });
  }

  callsTo(method: string, pathPart: string): FakeCall[] {
    return this.calls.filter((c) => c.method === method && c.path.includes(pathPart));
  }

  /** Opciones para `GoogleCalendarClient` apuntando a este falso. */
  clientOptions(): Pick<GoogleClientOptions, "clientId" | "clientSecret" | "fetchImpl" | "apiBase" | "tokenUrl" | "revokeUrl"> {
    return {
      clientId: "cid",
      clientSecret: "csecret",
      fetchImpl: this.fetch,
      apiBase: this.apiBase,
      tokenUrl: this.tokenUrl,
      revokeUrl: this.revokeUrl,
    };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const query = Object.fromEntries(url.searchParams.entries());
    let body: any;
    const raw = init?.body ? String(init.body) : "";
    if (raw) body = (headers.get("content-type") ?? "").includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));

    if (url.href === this.tokenUrl) return this.token(body);
    if (url.href === this.revokeUrl) {
      this.revokedTokens.push(body?.token);
      return json({}, 200);
    }
    if (!url.href.startsWith(this.apiBase)) return json({ error: { message: "host inesperado" } }, 400);
    const path = url.pathname.slice(new URL(this.apiBase).pathname.length);
    const call: FakeCall = { method, path, query, body };
    this.calls.push(call);

    const auth = headers.get("authorization")?.replace("Bearer ", "");
    if (!auth || !this.validAccess.has(auth)) return json({ error: { code: 401, message: "Invalid Credentials" } }, 401);

    const fail = this.failures.find((f) => f.times > 0 && f.match(call));
    if (fail) {
      fail.times--;
      return json(fail.body ?? { error: { code: fail.status, errors: [{ reason: "backendError" }] } }, fail.status, fail.headers);
    }
    return this.route(call);
  };

  private token(body: any): Response {
    this.tokenCalls++;
    if (body?.refresh_token) this.refreshTokensSeen.push(body.refresh_token);
    if (body?.grant_type === "authorization_code") {
      if (body.code !== "good-code") return json({ error: "invalid_grant" }, 400);
      const at = this.newAccess();
      return json({ access_token: at, expires_in: 3600, ...(this.omitRefreshToken ? {} : { refresh_token: "refresh-from-code" }), scope: this.grantedScope ?? "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly" }, 200);
    }
    if (this.revoked || body?.refresh_token === "revoked") return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
    return json({ access_token: this.newAccess(), expires_in: 3600 }, 200);
  }

  private newAccess() {
    const at = `at-${++this.accessSeq}`;
    this.validAccess.add(at);
    return at;
  }

  /** Invalida los access tokens emitidos (Google los revoca antes de lo esperado). */
  expireAccessTokens() {
    this.validAccess.clear();
  }

  private route(c: FakeCall): Response {
    if (c.method === "GET" && c.path.startsWith("/users/me/calendarList")) {
      const items = [...this.calendars.entries()].map(([id, cal], i) => ({
        id,
        summary: cal.name,
        primary: i === 0,
        accessRole: cal.accessRole ?? "owner",
      }));
      return json({ items }, 200);
    }
    const m = c.path.match(/^\/calendars\/([^/]+)\/events(?:\/([^/?]+))?/);
    if (!m) return json({ error: { code: 404 } }, 404);
    const cal = this.calendar(decodeURIComponent(m[1]));
    const eventId = m[2] ? decodeURIComponent(m[2]) : undefined;

    if (c.method === "GET" && !eventId) return this.list(cal, c.query);
    if (c.method === "POST" && !eventId) {
      const id = `hh${++this.seq}`;
      cal.events.set(id, { status: "confirmed", ...c.body, id });
      cal.changes.push({ version: ++cal.version, id });
      if (this.failAfterInsert > 0) {
        this.failAfterInsert--;
        return json({ error: { code: 503, errors: [{ reason: "backendError" }] } }, 503);
      }
      return json({ id }, 200);
    }
    if (eventId) {
      const ev = cal.events.get(eventId);
      if (c.method === "DELETE") {
        if (!ev) return json({ error: { code: 410, errors: [{ reason: "deleted" }] } }, 410);
        cal.events.delete(eventId);
        cal.changes.push({ version: ++cal.version, id: eventId });
        return new Response(null, { status: 204 });
      }
      if (c.method === "PATCH") {
        if (!ev) return json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, 404);
        Object.assign(ev, c.body);
        cal.changes.push({ version: ++cal.version, id: eventId });
        return json(ev, 200);
      }
    }
    return json({ error: { code: 405 } }, 405);
  }

  private list(cal: Calendar, q: Record<string, string>): Response {
    const offset = q.pageToken ? Number(q.pageToken) : 0;
    let items: FakeEvent[];
    if (q.privateExtendedProperty) {
      // consulta aparte: Google no admite el filtro junto a un syncToken
      if (q.syncToken) return json({ error: { code: 400, errors: [{ reason: "invalid" }] } }, 400);
      const [k, ...rest] = q.privateExtendedProperty.split("=");
      items = [...cal.events.values()].filter((e) => e.status !== "cancelled" && e.extendedProperties?.private?.[k] === rest.join("="));
    } else if (q.syncToken) {
      // Google no admite ventana de fechas junto al token
      if (q.timeMin || q.timeMax) return json({ error: { code: 400, errors: [{ reason: "invalid" }] } }, 400);
      const since = Number(q.syncToken.replace("st-", ""));
      if (this.expireSyncTokens || Number.isNaN(since)) return json({ error: { code: 410, errors: [{ reason: "fullSyncRequired" }] } }, 410);
      const ids = [...new Set(cal.changes.filter((ch) => ch.version > since).map((ch) => ch.id))];
      items = ids.map((id) => cal.events.get(id) ?? { id, status: "cancelled" });
    } else {
      const min = q.timeMin ? Date.parse(q.timeMin) : -Infinity;
      const max = q.timeMax ? Date.parse(q.timeMax) : Infinity;
      items = [...cal.events.values()].filter((e) => {
        if (e.status === "cancelled") return false;
        const s = Date.parse(e.start?.dateTime ?? e.start?.date ?? "");
        const en = Date.parse(e.end?.dateTime ?? e.end?.date ?? "");
        return en > min && s < max;
      });
    }
    const page = items.slice(offset, offset + this.pageSize);
    const more = offset + this.pageSize < items.length;
    return json(more ? { items: page, nextPageToken: String(offset + this.pageSize) } : { items: page, nextSyncToken: `st-${cal.version}` }, 200);
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
