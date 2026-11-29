import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ChannelApiError, GraphWhatsAppSender, normalizeHistory, parseWebhook, splitForWhatsApp, verifySignature } from "../src/index.js";
import { KeyedQueue } from "../src/util/keyed-queue.js";
import { waPayload } from "../../../test/support/wa-payload.js";

const sign = (body: string, secret: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describe("firma del webhook", () => {
  it("acepta la firma correcta y rechaza las demás", () => {
    const body = JSON.stringify({ hola: "mundo" });
    expect(verifySignature(Buffer.from(body), sign(body, "s3cret"), "s3cret")).toBe(true);
    expect(verifySignature(Buffer.from(body), sign(body, "otro"), "s3cret")).toBe(false);
    expect(verifySignature(Buffer.from(body + " "), sign(body, "s3cret"), "s3cret")).toBe(false);
    expect(verifySignature(Buffer.from(body), undefined, "s3cret")).toBe(false);
    expect(verifySignature(Buffer.from(body), "sha256=abc", "s3cret")).toBe(false);
  });
});

describe("parseo", () => {
  it("extrae texto, número del negocio, cliente en E.164 y nombre de perfil", () => {
    const [m] = parseWebhook(waPayload({ phoneNumberId: "wa-111", from: "13055551234", id: "wamid.1", text: " Hola " }));
    expect(m).toMatchObject({
      phoneNumberId: "wa-111",
      from: "+13055551234",
      waMessageId: "wamid.1",
      kind: "text",
      text: "Hola",
      profileName: "Rafa",
    });
  });

  it("marca audio y otros tipos como no soportados", () => {
    const [m] = parseWebhook(waPayload({ phoneNumberId: "x", from: "1", id: "w", type: "audio" }));
    expect(m.kind).toBe("unsupported");
  });

  it("ignora notificaciones de estado", () => {
    const body = {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "x" }, statuses: [{ id: "w", status: "read" }] } }] }],
    };
    expect(parseWebhook(body)).toEqual([]);
  });
});

describe("parseo defensivo", () => {
  it("entry, changes, value o messages nulos o con otra forma no lanzan: se ignoran", () => {
    const wrap = (entry: unknown) => ({ object: "whatsapp_business_account", entry });
    const cases: unknown[] = [
      null,
      undefined,
      "texto",
      42,
      [],
      { object: "whatsapp_business_account" },
      wrap(null),
      wrap("x"),
      wrap({}),
      wrap([null]),
      wrap([{ changes: null }]),
      wrap([{ changes: "x" }]),
      wrap([{ changes: [null] }]),
      wrap([{ changes: [{ field: "messages", value: null }] }]),
      wrap([{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "1" }, messages: null, contacts: 5 } }] }]),
      wrap([{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "1" }, messages: [null, 3, {}, { id: 1, from: 2 }], contacts: [null] } }] }]),
    ];
    for (const body of cases) expect(() => parseWebhook(body), JSON.stringify(body)).not.toThrow();
    for (const body of cases) expect(parseWebhook(body)).toEqual([]);
  });
});

describe("mensajes largos", () => {
  it("corta en trozos de hasta 4096 caracteres respetando párrafos", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Párrafo ${i} `.repeat(30)).join("\n\n");
    const parts = splitForWhatsApp(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 4096)).toBe(true);
    expect(parts.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
  });
});

describe("historial", () => {
  it("descarta un tool_use sin respuesta (crash a mitad de vuelta)", () => {
    const h = normalizeHistory([
      { role: "user", content: [{ type: "text", text: "mesa para 2" }] },
      { role: "assistant", content: [{ type: "text", text: "Busco..." }, { type: "tool_use", id: "t1", name: "x", input: {} }] },
      { role: "user", content: [{ type: "text", text: "¿hola?" }] },
    ] as any);
    expect(JSON.stringify(h)).not.toContain("tool_use");
    expect(h.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it("fusiona mensajes seguidos del cliente y empieza siempre por el cliente", () => {
    const h = normalizeHistory([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "viejo", content: "{}" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "uno" }] },
      { role: "user", content: [{ type: "text", text: "dos" }] },
    ] as any);
    expect(h).toHaveLength(1);
    expect(h[0].content).toHaveLength(2);
  });

  it("conserva pares completos", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "hola" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "x", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "{}" }] },
      { role: "assistant", content: [{ type: "text", text: "listo" }] },
    ];
    expect(normalizeHistory(msgs as any)).toEqual(msgs);
  });
});

describe("cola por conversación", () => {
  it("procesa de a uno por clave y en paralelo entre claves", async () => {
    const q = new KeyedQueue();
    const log: string[] = [];
    let running = 0;
    let maxSameKey = 0;
    const task = (key: string, id: string, ms: number) =>
      q.run(key, async () => {
        if (key === "a") maxSameKey = Math.max(maxSameKey, ++running);
        log.push(`start ${id}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${id}`);
        if (key === "a") running--;
      });
    await Promise.all([task("a", "a1", 30), task("a", "a2", 5), task("b", "b1", 5)]);
    expect(maxSameKey).toBe(1);
    expect(log.indexOf("end a1")).toBeLessThan(log.indexOf("start a2"));
    expect(log.indexOf("end b1")).toBeLessThan(log.indexOf("end a1"));
  });

  it("un error no traba la cola", async () => {
    const q = new KeyedQueue();
    await expect(q.run("k", async () => { throw new Error("x"); })).rejects.toThrow("x");
    await expect(q.run("k", async () => 42)).resolves.toBe(42);
  });
});

describe("envío por la Graph API de WhatsApp", () => {
  it("corta por tiempo si Meta no responde (un Meta colgado no deja el envío esperando para siempre)", async () => {
    const fetchImpl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    const sender = new GraphWhatsAppSender({ graphVersion: "v23.0", accessToken: async () => "tok", fetchImpl, timeoutMs: 30 });
    await expect(sender.sendText("111", "+56911111111", "hola")).rejects.toBeTruthy();
  });

  const capture = (status = 200, body: unknown = {}) => {
    const seen: { url: string; auth: string; body: any }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).Authorization, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  };

  it("con el token que le pasan envía con ese (el de la conexión); sin él, usa el del resolvedor", async () => {
    const { seen, fetchImpl } = capture();
    const sender = new GraphWhatsAppSender({ graphVersion: "v23.0", accessToken: async (id) => `resuelto-${id}`, fetchImpl });
    await sender.sendText("111", "+56911111111", "hola", "token-de-la-conexion");
    await sender.sendText("111", "+56911111111", "hola");
    await sender.markRead("111", "wamid.1", "token-de-la-conexion");
    expect(seen.map((s) => s.auth)).toEqual(["Bearer token-de-la-conexion", "Bearer resuelto-111", "Bearer token-de-la-conexion"]);
    expect(seen[0].url).toBe("https://graph.facebook.com/v23.0/111/messages");
    expect(seen[0].body).toMatchObject({ to: "56911111111", type: "text" });
  });

  it("la base se puede cambiar (solo tests) y no se siguen redirecciones", async () => {
    const { seen, fetchImpl } = capture();
    await new GraphWhatsAppSender({ graphVersion: "v23.0", graphBase: "http://127.0.0.1:4322/", accessToken: async () => "t", fetchImpl }).sendText("111", "+1", "x");
    expect(seen[0].url).toBe("http://127.0.0.1:4322/v23.0/111/messages");
  });

  it("un rechazo de Meta lanza un error clasificado sin el texto de Meta; un token rechazado avisa a quien conecta", async () => {
    const problems: unknown[] = [];
    const { fetchImpl } = capture(401, { error: { code: 190, message: "TEXTO-DE-META access_token=SECRETO" } });
    const sender = new GraphWhatsAppSender({
      graphVersion: "v23.0",
      accessToken: async () => "t",
      fetchImpl,
      onTokenProblem: async (id, status, info) => void problems.push([id, status, info.code]),
    });
    const err = await sender.sendText("111", "+1", "x").catch((e) => e);
    expect(err).toBeInstanceOf(ChannelApiError);
    expect(err.message).toBe("WhatsApp API 401 (190)");
    expect(err.message).not.toContain("SECRETO");
    expect(problems).toEqual([["111", "expired", 190]]);
  });

  it("fuera de la ventana (131047), permisos y límites no tocan la conexión; si el aviso falla, el error original sale igual", async () => {
    const problems: unknown[] = [];
    for (const [status, body] of [
      [400, { error: { code: 131047 } }],
      [400, { error: { code: 10 } }],
      [403, { error: { code: 200 } }],
      [429, { error: { code: 4 } }],
      [500, { error: { code: 2 } }],
    ] as const) {
      const sender = new GraphWhatsAppSender({ graphVersion: "v23.0", accessToken: async () => "t", fetchImpl: capture(status, body).fetchImpl, onTokenProblem: (id) => void problems.push(id) });
      const err = await sender.sendText("111", "+1", "x").catch((e) => e);
      expect(err).toBeInstanceOf(ChannelApiError);
      expect(err.info.outsideWindow).toBe(body.error.code === 131047);
    }
    expect(problems).toEqual([]);
    const boom = new GraphWhatsAppSender({
      graphVersion: "v23.0",
      accessToken: async () => "t",
      fetchImpl: capture(401, { error: { code: 190 } }).fetchImpl,
      onTokenProblem: () => {
        throw new Error("falla al marcar");
      },
    });
    await expect(boom.sendText("111", "+1", "x")).rejects.toMatchObject({ name: "ChannelApiError" });
  });
});
