/**
 * Cliente mínimo de Google Calendar (API v3) y del OAuth de Google, con `fetch` inyectable.
 *
 * - Solo habla con las URL base de la configuración del constructor (los hosts de Google por defecto):
 *   ninguna URL sale de datos externos, así que no hay SSRF.
 * - Nunca incluye tokens ni secretos en los errores ni en los logs.
 * - Los errores tienen tipo para que el motor decida: reintentar (`GoogleTransientError`), dejar de
 *   reintentar y avisar (`GoogleAuthRevokedError`), resincronizar (`GoogleSyncTokenExpiredError`).
 */

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];

export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** motivo corto de Google (p. ej. "notFound"), sin texto del usuario */
    readonly reason?: string,
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

/** Google dejó de aceptar el token de la cuenta (revocado o caducado): no tiene sentido reintentar. */
export class GoogleAuthRevokedError extends GoogleApiError {
  constructor() {
    super("Google revocó el acceso de la cuenta conectada", 401, "invalid_grant");
    this.name = "GoogleAuthRevokedError";
  }
}

/** El syncToken ya no vale (410): hay que volver a sincronizar todo. */
export class GoogleSyncTokenExpiredError extends GoogleApiError {
  constructor() {
    super("El token de sincronización expiró", 410, "fullSyncRequired");
    this.name = "GoogleSyncTokenExpiredError";
  }
}

/**
 * El calendario tiene más eventos en la ventana de los que se leen (`MAX_PAGES` páginas): una lista parcial
 * dejaría horas sin bloquear, así que no se importa nada. No es pasajera: reintentar da lo mismo.
 */
export class GoogleTooManyEventsError extends GoogleApiError {
  constructor() {
    super("El calendario tiene demasiados eventos en la ventana: elige otro calendario o reduce los eventos", 413, "too_many_events");
    this.name = "GoogleTooManyEventsError";
  }
}

/** Falla pasajera (429, 5xx, red, tiempo agotado): se reintenta con retroceso. */
export class GoogleTransientError extends GoogleApiError {
  constructor(
    message: string,
    status: number,
    readonly retryAfterSec?: number,
    reason?: string,
  ) {
    super(message, status, reason);
    this.name = "GoogleTransientError";
  }
}

export interface GoogleEventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

/** Lo que se lee de un evento: el motor solo usa estado, transparencia, horas y la marca propia. */
export interface GoogleEvent {
  id: string;
  status?: "confirmed" | "tentative" | "cancelled";
  transparency?: "opaque" | "transparent";
  start?: GoogleEventTime;
  end?: GoogleEventTime;
  extendedProperties?: { private?: Record<string, string> };
}

/** Lo que se escribe en un evento propio. */
export interface GoogleEventInput {
  summary?: string;
  description?: string;
  status?: "confirmed" | "tentative";
  start?: GoogleEventTime;
  end?: GoogleEventTime;
  extendedProperties?: { private?: Record<string, string> };
}

export interface GoogleCalendarInfo {
  id: string;
  name: string;
  primary: boolean;
  accessRole: string;
}

export interface GoogleClientOptions {
  clientId: string;
  clientSecret: string;
  /** sin él solo sirve `exchangeCode` */
  refreshToken?: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  tokenUrl?: string;
  revokeUrl?: string;
  timeoutMs?: number;
  /** reloj para el vencimiento del access token */
  now?: () => number;
}

const DEFAULT_API = "https://www.googleapis.com/calendar/v3";
const DEFAULT_TOKEN = "https://oauth2.googleapis.com/token";
const DEFAULT_REVOKE = "https://oauth2.googleapis.com/revoke";
const MAX_PAGES = 50;

type Json = Record<string, any>;

export class GoogleCalendarClient {
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly tokenUrl: string;
  private readonly revokeUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private access: { token: string; expiresAt: number } | null = null;
  private refreshing: Promise<string> | null = null;

  constructor(private readonly opts: GoogleClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.apiBase = (opts.apiBase ?? DEFAULT_API).replace(/\/+$/, "");
    this.tokenUrl = opts.tokenUrl ?? DEFAULT_TOKEN;
    this.revokeUrl = opts.revokeUrl ?? DEFAULT_REVOKE;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.now = opts.now ?? Date.now;
  }

  // --- OAuth ----------------------------------------------------------

  /** Canjea el código del consentimiento. Devuelve el refresh token (solo viene con access_type=offline). */
  async exchangeCode(
    code: string,
    redirectUri: string,
  ): Promise<{ refreshToken: string | null; accessToken: string; expiresIn: number; scope: string }> {
    const body = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
    const accessToken = String(body.access_token ?? "");
    const expiresIn = Number(body.expires_in ?? 3600);
    if (accessToken) this.access = { token: accessToken, expiresAt: this.now() + expiresIn * 1000 };
    return {
      refreshToken: body.refresh_token ? String(body.refresh_token) : null,
      accessToken,
      expiresIn,
      scope: String(body.scope ?? ""),
    };
  }

  /** Access token vigente (en memoria hasta 60 s antes de vencer). `invalid_grant` → GoogleAuthRevokedError. */
  async refreshAccessToken(): Promise<string> {
    const refreshToken = this.opts.refreshToken;
    if (!refreshToken) throw new GoogleApiError("Falta el token de la cuenta", 0, "no_refresh_token");
    if (this.access && this.access.expiresAt - 60_000 > this.now()) return this.access.token;
    // una sola renovación a la vez (varias llamadas en paralelo comparten la misma)
    this.refreshing ??= this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken })
      .then((body) => {
        const token = String(body.access_token ?? "");
        if (!token) throw new GoogleApiError("Google no devolvió un access token", 502, "no_access_token");
        this.access = { token, expiresAt: this.now() + Number(body.expires_in ?? 3600) * 1000 };
        return token;
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** Revoca el token en Google. Un token que Google ya no conoce (400) cuenta como revocado. */
  async revokeToken(token = this.opts.refreshToken): Promise<void> {
    if (!token) return;
    const res = await this.send(this.revokeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
    if (res.ok || res.status === 400) return;
    throw await this.toError(res);
  }

  private async tokenRequest(params: Record<string, string>): Promise<Json> {
    const res = await this.send(this.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        ...params,
      }).toString(),
    });
    if (res.ok) return (await res.json().catch(() => ({}))) as Json;
    const err = (await res.json().catch(() => ({}))) as Json;
    if (res.status === 400 && err.error === "invalid_grant") throw new GoogleAuthRevokedError();
    if (res.status === 429 || res.status >= 500) {
      throw new GoogleTransientError(`Google respondió ${res.status}`, res.status, retryAfter(res, this.now()));
    }
    // p. ej. invalid_client o invalid_request: es un problema de configuración, no pasajero
    throw new GoogleApiError(`Google rechazó la solicitud de token (${res.status})`, res.status, safeReason(err.error));
  }

  // --- Calendarios -----------------------------------------------------

  async listCalendars(): Promise<GoogleCalendarInfo[]> {
    const out: GoogleCalendarInfo[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const q = new URLSearchParams({ maxResults: "250" });
      if (pageToken) q.set("pageToken", pageToken);
      const body = await this.api("GET", `/users/me/calendarList?${q}`);
      for (const c of (body.items ?? []) as Json[]) {
        out.push({
          id: String(c.id),
          name: String(c.summaryOverride ?? c.summary ?? c.id),
          primary: c.primary === true,
          accessRole: String(c.accessRole ?? "reader"),
        });
      }
      pageToken = body.nextPageToken;
      if (!pageToken) return out;
    }
    // quedaban páginas: una lista parcial haría creer que otros calendarios no existen
    throw new GoogleApiError("La cuenta tiene demasiados calendarios", 413, "too_many_calendars");
  }

  // --- Eventos ---------------------------------------------------------

  /**
   * Eventos de un calendario. Sin `syncToken`: ventana [timeMin, timeMax) con eventos recurrentes ya
   * expandidos (`singleEvents`). Con `syncToken`: solo los cambios desde la última vez (Google no admite
   * ventana de fechas junto al token). Devuelve el `nextSyncToken` de la última página.
   */
  async listEvents(a: {
    calendarId: string;
    syncToken?: string | null;
    timeMin?: Date;
    timeMax?: Date;
  }): Promise<{ events: GoogleEvent[]; nextSyncToken: string | null }> {
    const events: GoogleEvent[] = [];
    let pageToken: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const q = new URLSearchParams({ singleEvents: "true", maxResults: "250" });
      if (a.syncToken) {
        q.set("syncToken", a.syncToken);
        q.set("showDeleted", "true");
      } else {
        if (a.timeMin) q.set("timeMin", a.timeMin.toISOString());
        if (a.timeMax) q.set("timeMax", a.timeMax.toISOString());
      }
      if (pageToken) q.set("pageToken", pageToken);
      let body: Json;
      try {
        body = await this.api("GET", `/calendars/${encodeURIComponent(a.calendarId)}/events?${q}`);
      } catch (err) {
        // 410 al listar = el syncToken (o el pageToken) ya no vale
        if (err instanceof GoogleApiError && err.status === 410) throw new GoogleSyncTokenExpiredError();
        throw err;
      }
      events.push(...((body.items ?? []) as GoogleEvent[]));
      pageToken = body.nextPageToken;
      if (!pageToken) return { events, nextSyncToken: body.nextSyncToken ? String(body.nextSyncToken) : null };
    }
    // quedaban páginas: devolver lo leído sería una lista parcial (una importación completa es todo o nada)
    throw new GoogleTooManyEventsError();
  }

  /**
   * El evento de una reserva en un calendario (por la marca privada `hablahoraBooking`), o null. Consulta aparte:
   * Google no admite `privateExtendedProperty` junto a un `syncToken`. Sirve para no duplicar el evento si un
   * intento anterior lo creó pero no llegó a anotarlo.
   */
  async findEventByBooking(calendarId: string, bookingId: string): Promise<{ id: string } | null> {
    const q = new URLSearchParams({ privateExtendedProperty: `hablahoraBooking=${bookingId}`, maxResults: "10" });
    const body = await this.api("GET", `/calendars/${encodeURIComponent(calendarId)}/events?${q}`);
    const found = ((body.items ?? []) as GoogleEvent[]).find((e) => e.id && e.status !== "cancelled");
    return found ? { id: String(found.id) } : null;
  }

  async insertEvent(calendarId: string, event: GoogleEventInput): Promise<{ id: string }> {
    const body = await this.api("POST", `/calendars/${encodeURIComponent(calendarId)}/events`, event);
    return { id: String(body.id) };
  }

  async patchEvent(calendarId: string, eventId: string, event: GoogleEventInput): Promise<void> {
    await this.api("PATCH", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, event);
  }

  /** Borra un evento; si ya no existe (404/410) cuenta como borrado. */
  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    try {
      await this.api("DELETE", `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) return;
      throw err;
    }
  }

  // --- HTTP ------------------------------------------------------------

  private async api(method: string, path: string, payload?: unknown, retriedAuth = false): Promise<Json> {
    const token = await this.refreshAccessToken();
    const res = await this.send(`${this.apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (res.ok) {
      if (res.status === 204) return {};
      return (await res.json().catch(() => ({}))) as Json;
    }
    if (res.status === 401) {
      // el access token pudo caducar antes de lo esperado: se renueva una vez; si sigue fallando, se perdió el acceso
      this.access = null;
      if (!retriedAuth) return this.api(method, path, payload, true);
      throw new GoogleAuthRevokedError();
    }
    throw await this.toError(res);
  }

  /** `fetch` con tiempo máximo; la falla de red o el tiempo agotado son pasajeros. Nunca expone la URL con datos. */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      throw new GoogleTransientError(
        name === "TimeoutError" || name === "AbortError" ? "Google no respondió a tiempo" : "No se pudo conectar con Google",
        0,
      );
    }
  }

  private async toError(res: Response): Promise<GoogleApiError> {
    const body = (await res.json().catch(() => ({}))) as Json;
    const reason = safeReason(body?.error?.errors?.[0]?.reason ?? body?.error?.status);
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|dailyLimitExceeded/i.test(reason ?? ""));
    if (rateLimited || res.status >= 500) {
      return new GoogleTransientError(`Google respondió ${res.status}`, res.status, retryAfter(res, this.now()), reason);
    }
    return new GoogleApiError(`Google respondió ${res.status}${reason ? ` (${reason})` : ""}`, res.status, reason);
  }
}

/** Solo un código corto de Google (letras, números, guion bajo); nunca texto libre. */
function safeReason(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9_]{1,60}$/.test(v) ? v : undefined;
}

/** `Retry-After` en segundos (o fecha HTTP), acotado a una hora. */
function retryAfter(res: Response, nowMs: number): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  const secs = /^\d+$/.test(h.trim()) ? Number(h) : (Date.parse(h) - nowMs) / 1000;
  return Number.isFinite(secs) && secs >= 0 ? Math.min(Math.ceil(secs), 3600) : undefined;
}
