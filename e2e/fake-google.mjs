// Google Calendar falso para el e2e: un servidor HTTP local con lo mínimo que usa el cliente de la API
// (consentimiento OAuth, token, revocar, lista de calendarios y eventos con syncToken). No valida tokens.
// Además tiene un panel de pruebas (/__test/*) para que el e2e agregue eventos "externos" y revise lo copiado.
import { createServer } from "node:http";

export const FAKE_GOOGLE_ACCOUNT = "dueno@e2e.test";
const SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly";

export async function startFakeGoogle(port) {
  /** calendarId -> { name, events: Map, version, changes: [{version, id}] } */
  const calendars = new Map();
  let seq = 0;
  let revoked = 0;
  const calendar = (id, name = id) => {
    if (!calendars.has(id)) calendars.set(id, { name, events: new Map(), version: 1, changes: [] });
    return calendars.get(id);
  };
  const reset = () => {
    calendars.clear();
    revoked = 0;
    calendar(FAKE_GOOGLE_ACCOUNT, "Principal E2E");
    calendar("equipo-e2e", "Equipo E2E");
  };
  reset();
  const touch = (cal, id) => cal.changes.push({ version: ++cal.version, id });

  const send = (res, status, body, type = "application/json") => {
    res.writeHead(status, { "content-type": type });
    res.end(status === 204 || body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  };
  const readBody = async (req) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!raw) return {};
    return (req.headers["content-type"] ?? "").includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
  };

  function listEvents(cal, q) {
    const offset = q.get("pageToken") ? Number(q.get("pageToken")) : 0;
    let items;
    const priv = q.get("privateExtendedProperty");
    if (priv) {
      // consulta aparte: Google no admite el filtro junto a un syncToken
      if (q.get("syncToken")) return [400, { error: { code: 400 } }];
      const [k, ...rest] = priv.split("=");
      items = [...cal.events.values()].filter((e) => e.status !== "cancelled" && e.extendedProperties?.private?.[k] === rest.join("="));
    } else if (q.get("syncToken")) {
      if (q.get("timeMin") || q.get("timeMax")) return [400, { error: { code: 400 } }];
      const since = Number(q.get("syncToken").replace("st-", ""));
      if (Number.isNaN(since)) return [410, { error: { code: 410, errors: [{ reason: "fullSyncRequired" }] } }];
      const ids = [...new Set(cal.changes.filter((c) => c.version > since).map((c) => c.id))];
      items = ids.map((id) => cal.events.get(id) ?? { id, status: "cancelled" });
    } else {
      const min = q.get("timeMin") ? Date.parse(q.get("timeMin")) : -Infinity;
      const max = q.get("timeMax") ? Date.parse(q.get("timeMax")) : Infinity;
      items = [...cal.events.values()].filter((e) => {
        const s = Date.parse(e.start?.dateTime ?? e.start?.date ?? "");
        const en = Date.parse(e.end?.dateTime ?? e.end?.date ?? "");
        return en > min && s < max;
      });
    }
    const page = items.slice(offset, offset + 250);
    const more = offset + 250 < items.length;
    return [200, more ? { items: page, nextPageToken: String(offset + 250) } : { items: page, nextSyncToken: `st-${cal.version}` }];
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const path = url.pathname;
      const method = req.method ?? "GET";

      // pantalla de consentimiento: un enlace "Permitir" que vuelve a la API con code y state
      if (path === "/auth" && method === "GET") {
        const back = new URL(url.searchParams.get("redirect_uri"));
        const allow = new URL(back);
        allow.searchParams.set("code", "e2e-code");
        allow.searchParams.set("state", url.searchParams.get("state") ?? "");
        const deny = new URL(back);
        deny.searchParams.set("error", "access_denied");
        deny.searchParams.set("state", url.searchParams.get("state") ?? "");
        const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
        return send(
          res,
          200,
          `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Google falso</title></head><body><main><h1>Google (falso) pide permiso</h1>` +
            `<p>HablaHora quiere ver tus calendarios y editar sus eventos.</p>` +
            `<a href="${esc(allow.toString())}">Permitir</a> <a href="${esc(deny.toString())}">Cancelar</a></main></body></html>`,
          "text/html; charset=utf-8",
        );
      }
      if (path === "/token" && method === "POST") {
        const b = await readBody(req);
        if (b.grant_type === "authorization_code") {
          if (b.code !== "e2e-code") return send(res, 400, { error: "invalid_grant" });
          return send(res, 200, { access_token: `at-${++seq}`, expires_in: 3600, refresh_token: "e2e-refresh", scope: SCOPES });
        }
        if (b.refresh_token !== "e2e-refresh") return send(res, 400, { error: "invalid_grant" });
        return send(res, 200, { access_token: `at-${++seq}`, expires_in: 3600 });
      }
      if (path === "/revoke" && method === "POST") {
        revoked++;
        return send(res, 200, {});
      }

      // panel de pruebas
      if (path === "/__test/reset" && method === "POST") {
        reset();
        return send(res, 200, {});
      }
      if (path === "/__test/state" && method === "GET") {
        const id = url.searchParams.get("calendarId") ?? FAKE_GOOGLE_ACCOUNT;
        return send(res, 200, { revoked, events: [...calendar(id).events.values()] });
      }
      if (path === "/__test/events" && method === "POST") {
        const b = await readBody(req);
        const cal = calendar(b.calendarId ?? FAKE_GOOGLE_ACCOUNT);
        const id = `ext${++seq}`;
        cal.events.set(id, { status: "confirmed", ...b.event, id });
        touch(cal, id);
        return send(res, 200, { id });
      }

      // API de Google Calendar
      const api = path.startsWith("/calendar/v3") ? path.slice("/calendar/v3".length) : null;
      if (api === null) return send(res, 404, { error: "no existe" });
      if (method === "GET" && api.startsWith("/users/me/calendarList")) {
        const items = [...calendars.entries()].map(([id, c], i) => ({ id, summary: c.name, primary: i === 0, accessRole: "owner" }));
        return send(res, 200, { items });
      }
      const m = api.match(/^\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
      if (!m) return send(res, 404, { error: { code: 404 } });
      const cal = calendar(decodeURIComponent(m[1]));
      const eventId = m[2] ? decodeURIComponent(m[2]) : null;
      if (method === "GET" && !eventId) {
        const [status, body] = listEvents(cal, url.searchParams);
        return send(res, status, body);
      }
      if (method === "POST" && !eventId) {
        const b = await readBody(req);
        const id = `hh${++seq}`;
        cal.events.set(id, { status: "confirmed", ...b, id });
        touch(cal, id);
        return send(res, 200, { id });
      }
      if (eventId) {
        const ev = cal.events.get(eventId);
        if (method === "DELETE") {
          if (!ev) return send(res, 410, { error: { code: 410, errors: [{ reason: "deleted" }] } });
          cal.events.delete(eventId);
          touch(cal, eventId);
          return send(res, 204);
        }
        if (method === "PATCH") {
          if (!ev) return send(res, 404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
          Object.assign(ev, await readBody(req));
          touch(cal, eventId);
          return send(res, 200, ev);
        }
      }
      return send(res, 405, { error: { code: 405 } });
    } catch (err) {
      console.error("Google falso:", err);
      send(res, 500, { error: String(err) });
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { server, port, close: () => new Promise((ok) => server.close(ok)) };
}
