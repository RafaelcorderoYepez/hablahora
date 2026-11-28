import { ChannelDelivery, MemoryEmailSender, WhatsAppAdapter, type WhatsAppSender } from "@hablahora/core";
import { ConversationDetail } from "@hablahora/contracts";
import { AURORA, seedSalonAurora } from "@hablahora/db";
import { DateTime } from "luxon";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth.js";
import { AURORA_USERS, DEV_PASSWORD, seedAuroraUsers } from "../../src/seed-users.js";
import { buildServer } from "../../src/server.js";
import { browser, ORIGIN } from "../../../../test/support/auth.js";
import { ADMIN_URL, APP_URL, AUTH_URL } from "../../../../test/support/global-setup.js";

/** Respuestas del equipo por WhatsApp desde la API de la consola: éxito, ventana vencida y canal caído. */

let admin: pg.Pool;
let app: pg.Pool;
let authDb: pg.Pool;
let auth: ReturnType<typeof createAuth>["auth"];
let server: ReturnType<typeof buildServer>;
let now: Date;
let sent: { phoneNumberId: string; to: string; body: string }[];
let failing = false;

const sender: WhatsAppSender = {
  sendText: async (phoneNumberId, to, body) => {
    if (failing) throw new Error("WhatsApp API 401: token vencido");
    sent.push({ phoneNumberId, to, body });
  },
  markRead: async () => {},
};

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  app = new pg.Pool({ connectionString: APP_URL, max: 10 });
  const created = createAuth({
    databaseUrl: AUTH_URL,
    baseURL: ORIGIN,
    secret: "secreto-de-tests-0123456789-0123456789",
    trustedOrigins: [ORIGIN],
    consoleURL: ORIGIN,
    email: new MemoryEmailSender(),
  });
  auth = created.auth;
  authDb = created.pool;
  const clock = () => now;
  server = buildServer({
    auth: { auth, authDb, db: app, trustedOrigins: [ORIGIN], clock, channels: new ChannelDelivery([new WhatsAppAdapter({ sender })]) },
  });
});

afterAll(async () => {
  await server.app.close();
  await authDb.end();
  await app.end();
  await admin.end();
});

beforeEach(async () => {
  await seedSalonAurora(admin);
  await seedAuroraUsers({ auth, authDb, adminDb: admin, tenantId: AURORA.tenant, slug: AURORA.slug });
  now = DateTime.fromISO("2026-10-12T12:00", { zone: AURORA.timezone }).toJSDate();
  sent = [];
  failing = false;
  await admin.query("UPDATE locations SET wa_phone_number_id = 'wa-aurora' WHERE id = $1", [AURORA.location]);
});

async function whatsappConversation(lastCustomerAt: Date) {
  const { rows } = await admin.query(
    `INSERT INTO conversations (tenant_id, location_id, channel, external_id, handoff, last_customer_message_at)
     VALUES ($1, $2, 'whatsapp', '+56912345678', true, $3) RETURNING id`,
    [AURORA.tenant, AURORA.location, lastCustomerAt],
  );
  return rows[0].id as string;
}

async function camila() {
  const b = browser(server.app);
  expect((await b.signIn(AURORA_USERS.camila.email, DEV_PASSWORD)).statusCode).toBe(200);
  return (id: string, text: string) =>
    server.app.inject({ method: "POST", url: `/api/merchant/conversations/${id}/reply`, payload: { text }, headers: { cookie: b.cookie, origin: ORIGIN } });
}

describe("responder por WhatsApp desde la consola", () => {
  it("dentro de las 24 h: se envía al cliente y queda en la conversación con la firma del equipo", async () => {
    const id = await whatsappConversation(new Date(now.getTime() - 2 * 3_600_000));
    const res = await (await camila())(id, "Hola, te escribe el equipo");
    expect(res.statusCode).toBe(200);
    const detail = ConversationDetail.parse(res.json());
    expect(detail.trace.messages.at(-1)).toMatchObject({ author: "staff", role: "assistant" });
    expect(sent).toEqual([{ phoneNumberId: "wa-aurora", to: "+56912345678", body: "Hola, te escribe el equipo" }]);
  });

  it("pasadas las 24 h: 409 reply_window_expired y no se envía", async () => {
    const id = await whatsappConversation(new Date(now.getTime() - 26 * 3_600_000));
    const res = await (await camila())(id, "Hola");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ reason: "reply_window_expired" });
    expect(sent).toHaveLength(0);
  });

  it("si WhatsApp rechaza el envío: 502 channel_send_failed y nada guardado", async () => {
    const id = await whatsappConversation(new Date(now.getTime() - 3_600_000));
    failing = true;
    const res = await (await camila())(id, "Hola");
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: "bad_gateway", reason: "channel_send_failed" });
    expect(JSON.stringify(res.json())).not.toContain("token vencido");
    expect((await admin.query("SELECT count(*)::int AS n FROM conversation_messages WHERE conversation_id = $1", [id])).rows[0].n).toBe(0);
  });
});
