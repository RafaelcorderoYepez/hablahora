import { createHmac } from "node:crypto";
import type pg from "pg";
import { ChannelConnectionService, type AgentRunner, type WhatsAppSetup } from "@hablahora/core";
import { createWhatsAppOwn } from "../../apps/api/src/whatsapp-setup.js";
import { buildServer } from "../../apps/api/src/server.js";
import { FakeWhatsAppGraph } from "./fake-whatsapp-graph.js";
import { IDS } from "./fixtures.js";
import { waPayload } from "./wa-payload.js";

/** WhatsApp por sitio: dos negocios, cada uno con SU número y SU App Secret (ver apps/api/src/whatsapp-setup.ts). */
export const WA_OWN = {
  a: { tenant: IDS.tenantA, location: IDS.locA, phone: "111111111111", waba: "900000000000001", secret: "app-secret-negocio-A-0123456789" },
  b: { tenant: IDS.tenantB, location: IDS.locB, phone: "222222222222", waba: "900000000000002", secret: "app-secret-negocio-B-0123456789" },
};

export const hmac = (raw: string | Buffer, secret: string) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");

export const silent = { info() {}, warn() {}, error() {} };

export function makeOwn(o: { app: pg.Pool; runner: AgentRunner; key: string; graph: FakeWhatsAppGraph; clock?: () => Date; rateLimit?: { max: number; windowMs: number }; connectionCap?: { max: number; windowMs: number }; logger?: Parameters<typeof buildServer>[0]["logger"] }) {
  const own = createWhatsAppOwn({
    db: o.app,
    runner: o.runner,
    connections: new ChannelConnectionService(o.app, o.key),
    config: { key: o.key, graphVersion: "v23.0" },
    clock: o.clock,
    log: silent,
    rateLimit: o.rateLimit,
    connectionCap: o.connectionCap,
    fetchImpl: o.graph.fetch,
  });
  const server = buildServer({ whatsappOwn: { connections: own.service, pipeline: own.pipeline, sender: own.sender, reminders: own.reminders }, logger: o.logger });
  return { own, server };
}

/** Conecta el número de cada negocio contra la Graph falsa y devuelve su URL del webhook y su token de verificación. */
export async function connectBoth(own: ReturnType<typeof makeOwn>["own"], graph: FakeWhatsAppGraph): Promise<{ a: WhatsAppSetup; b: WhatsAppSetup }> {
  const out: Record<string, WhatsAppSetup> = {};
  for (const [k, n] of Object.entries(WA_OWN)) {
    const num = graph.numbers.get(n.phone) ?? graph.add(n.phone, { waba: n.waba, name: k === "a" ? "Trattoria Demo" : "Salón Demo" });
    out[k] = await own.service.connect(n.tenant, n.location, { phoneNumberId: n.phone, wabaId: n.waba, accessToken: num.token, appSecret: n.secret });
  }
  return out as { a: WhatsAppSetup; b: WhatsAppSetup };
}

let seq = 0;
export const ownBody = (phone: string, o: { from?: string; id?: string; text?: string; type?: string } = {}) =>
  JSON.stringify(waPayload({ phoneNumberId: phone, from: o.from ?? "13055551234", id: o.id ?? `wamid.own.${++seq}`, text: o.text ?? "hola", type: o.type }));

export const postOwn = (server: ReturnType<typeof buildServer>, path: string, raw: string, signature: string | null) =>
  server.app.inject({ method: "POST", url: path, payload: raw, headers: { "content-type": "application/json", ...(signature ? { "x-hub-signature-256": signature } : {}) } });
