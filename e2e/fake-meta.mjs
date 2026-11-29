// Meta / Instagram falso para el e2e: un servidor HTTP local con lo mínimo que usan el cliente de la cuenta y el adaptador
// (consentimiento OAuth, canje del código, token de larga duración, renovación, /me, suscripción de webhooks y envío de
// mensajes). Una sola base para todo: las rutas no se pisan. No valida versiones ni permisos.
// Además tiene un panel de pruebas (/__test/*): reiniciar, ver lo enviado (con su cabecera Authorization) y entregar a la
// API un webhook de un cliente, firmado con el App Secret (o con una firma mala, para probar el rechazo).
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

export const FAKE_IG_ACCOUNT = { userId: "17841400000000042", username: "trattoria.e2e", accountType: "BUSINESS" };

export async function startFakeMeta({ port, appSecret, webhookUrl }) {
  /** token -> cuenta */
  const tokens = new Map();
  let seq = 0;
  let lastLong = null;
  let sent = [];
  let subscribed = new Set();

  const reset = () => {
    tokens.clear();
    lastLong = null;
    sent = [];
    subscribed = new Set();
  };

  const send = (res, status, body, type = "application/json") => {
    res.writeHead(status, { "content-type": type });
    res.end(status === 204 || body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  };
  const readRaw = async (req) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    return raw;
  };
  const bearer = (req) => (req.headers.authorization ?? "").replace(/^Bearer /, "") || null;
  const sign = (raw, secret) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const path = url.pathname;
      const method = req.method ?? "GET";
      const q = url.searchParams;

      // pantalla de consentimiento: un enlace "Permitir" que vuelve a la API con code y state
      if (path === "/oauth/authorize" && method === "GET") {
        const back = new URL(q.get("redirect_uri"));
        const allow = new URL(back);
        allow.searchParams.set("code", "e2e-ig-code");
        allow.searchParams.set("state", q.get("state") ?? "");
        const deny = new URL(back);
        deny.searchParams.set("error", "access_denied");
        deny.searchParams.set("state", q.get("state") ?? "");
        const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
        return send(
          res,
          200,
          `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Instagram falso</title></head><body><main><h1>Instagram (falso) pide permiso</h1>` +
            `<p>HablaHora quiere leer y responder los mensajes directos de @${FAKE_IG_ACCOUNT.username}.</p>` +
            `<a href="${esc(allow.toString())}">Permitir</a> <a href="${esc(deny.toString())}">Cancelar</a></main></body></html>`,
          "text/html; charset=utf-8",
        );
      }
      if (path === "/oauth/access_token" && method === "POST") {
        const b = Object.fromEntries(new URLSearchParams(await readRaw(req)));
        if (b.code !== "e2e-ig-code" || b.client_secret === undefined) return send(res, 400, { error_type: "OAuthException", code: 400, error_message: "Invalid authorization code" });
        const token = `short-${++seq}`;
        tokens.set(token, FAKE_IG_ACCOUNT);
        return send(res, 200, { access_token: token, user_id: Number(FAKE_IG_ACCOUNT.userId), permissions: "instagram_business_basic,instagram_business_manage_messages" });
      }
      if (path === "/access_token" && method === "GET") {
        if (!tokens.has(q.get("access_token")) || q.get("grant_type") !== "ig_exchange_token") return send(res, 400, { error: { message: "bad", code: 190 } });
        lastLong = `long-${++seq}`;
        tokens.set(lastLong, FAKE_IG_ACCOUNT);
        return send(res, 200, { access_token: lastLong, token_type: "bearer", expires_in: 5_184_000 });
      }
      if (path === "/refresh_access_token" && method === "GET") {
        if (!tokens.has(q.get("access_token")) || q.get("grant_type") !== "ig_refresh_token") return send(res, 400, { error: { message: "bad", code: 190 } });
        lastLong = `long-${++seq}`;
        tokens.set(lastLong, FAKE_IG_ACCOUNT);
        return send(res, 200, { access_token: lastLong, token_type: "bearer", expires_in: 5_184_000 });
      }
      if (method === "GET" && /\/me$/.test(path)) {
        const acc = tokens.get(bearer(req));
        if (!acc) return send(res, 401, { error: { message: "bad", code: 190 } });
        return send(res, 200, { user_id: acc.userId, username: acc.username, account_type: acc.accountType });
      }
      const sub = /\/([^/]+)\/subscribed_apps$/.exec(path);
      if (sub && (method === "POST" || method === "DELETE")) {
        if (!tokens.has(bearer(req))) return send(res, 401, { error: { message: "bad", code: 190 } });
        if (method === "POST") subscribed.add(sub[1]);
        else subscribed.delete(sub[1]);
        return send(res, 200, { success: true });
      }
      // envío de un mensaje directo: se registra con el token con el que se envió
      const msg = /\/([^/]+)\/messages$/.exec(path);
      if (msg && method === "POST") {
        const authorization = req.headers.authorization ?? null;
        const body = JSON.parse((await readRaw(req)) || "{}");
        if (!tokens.has(bearer(req))) return send(res, 401, { error: { message: "token inválido", code: 190 } });
        sent.push({ account: msg[1], recipient: body.recipient?.id, text: body.message?.text, authorization });
        return send(res, 200, { recipient_id: body.recipient?.id, message_id: `m.out.${++seq}` });
      }

      // panel de pruebas
      if (path === "/__test/reset" && method === "POST") {
        reset();
        return send(res, 200, {});
      }
      if (path === "/__test/state" && method === "GET") return send(res, 200, { sent, subscribed: [...subscribed], lastLongToken: lastLong, account: FAKE_IG_ACCOUNT });
      // entrega un webhook a la API: { payload, signature?: "ok" (por defecto) | "bad" | "none" }
      if (path === "/__test/webhook" && method === "POST") {
        const b = JSON.parse((await readRaw(req)) || "{}");
        const raw = JSON.stringify(b.payload);
        const headers = { "content-type": "application/json" };
        if (b.signature === "bad") headers["x-hub-signature-256"] = sign(raw, "otro-secreto");
        else if (b.signature !== "none") headers["x-hub-signature-256"] = sign(raw, appSecret);
        const r = await fetch(webhookUrl, { method: "POST", headers, body: raw });
        return send(res, 200, { status: r.status });
      }
      return send(res, 404, { error: { message: "no existe" } });
    } catch (err) {
      console.error("Meta falso:", err);
      send(res, 500, { error: String(err) });
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { server, port, close: () => new Promise((ok) => server.close(ok)) };
}
