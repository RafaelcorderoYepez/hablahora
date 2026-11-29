import { describe, expect, it } from "vitest";
import { ChannelApiError, GraphWhatsAppSender, WhatsAppGraphClient, mapTemplateStatus, parseStatuses, parseWebhook, whatsappConsentCommand } from "../src/index.js";

describe("parseStatuses", () => {
  const body = (statuses: unknown[], phone: unknown = "111") => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phone }, statuses } }] }],
  });

  it("lee sent, delivered, read y failed con su código; ignora lo demás sin lanzar", () => {
    expect(
      parseStatuses(body([{ id: "w1", status: "sent" }, { id: "w2", status: "delivered" }, { id: "w3", status: "read" }, { id: "w4", status: "failed", errors: [{ code: 131026, title: "texto" }] }, { id: "w5", status: "deleted" }, { id: "", status: "read" }, { status: "read" }, null, 3])),
    ).toEqual([
      { phoneNumberId: "111", wamid: "w1", status: "sent" },
      { phoneNumberId: "111", wamid: "w2", status: "delivered" },
      { phoneNumberId: "111", wamid: "w3", status: "read" },
      { phoneNumberId: "111", wamid: "w4", status: "failed", errorCode: 131026 },
    ]);
    expect(parseStatuses(body([{ id: "w", status: "read" }], null))).toEqual([]);
    expect(parseStatuses({ object: "otra" })).toEqual([]);
    expect(parseStatuses(null)).toEqual([]);
    expect(parseStatuses({ object: "whatsapp_business_account", entry: "x" })).toEqual([]);
  });

  it("un estado no es un mensaje del cliente", () => {
    expect(parseWebhook(body([{ id: "w1", status: "read" }]))).toEqual([]);
  });
});

describe("whatsappConsentCommand", () => {
  it("solo el mensaje completo, sin mayúsculas, tildes ni signos en los bordes", () => {
    for (const t of ["BAJA", "baja", " Bája ", "¡BAJA!", "stop", "STOP.", "Stop"]) expect(whatsappConsentCommand(t), t).toBe("optout");
    for (const t of ["ALTA", "alta", "Start", "¡START!", "  alta."]) expect(whatsappConsentCommand(t), t).toBe("optin");
    for (const t of ["", "hola", "dar de baja", "baja por favor", "no stop", "bajas", "stoppp", "alta temporada", "b a j a", "x".repeat(100)]) expect(whatsappConsentCommand(t), t).toBeNull();
    expect(whatsappConsentCommand(undefined)).toBeNull();
  });
});

describe("estados de plantilla de Meta", () => {
  it("los traduce", () => {
    expect(["APPROVED", "approved", "PENDING", "IN_APPEAL", "PAUSED", "REJECTED", "DISABLED", "DELETED", "RARO"].map(mapTemplateStatus)).toEqual(["approved", "approved", "pending", "pending", "paused", "rejected", "rejected", "not_found", "error"]);
  });
});

describe("GraphWhatsAppSender.sendTemplate", () => {
  const make = (fetchImpl: typeof fetch) => new GraphWhatsAppSender({ graphVersion: "v23.0", graphBase: "https://graph.test", fetchImpl, accessToken: async () => "global" });

  it("manda la plantilla con el token de la conexión, sin '+', con parámetros del cuerpo y sin seguir redirecciones", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const sender = make(async (url, init) => {
      seen = { url: String(url), init: init! };
      return new Response(JSON.stringify({ messages: [{ id: "wamid.XYZ" }] }), { status: 200 });
    });
    const r = await sender.sendTemplate("555", "+56911112222", { name: "recordatorio_v1", language: "es_CL", bodyParams: ["Ana", "Corte"] }, "tok-conexion");
    expect(r).toEqual({ wamid: "wamid.XYZ" });
    expect(seen!.url).toBe("https://graph.test/v23.0/555/messages");
    expect(seen!.init.redirect).toBe("error");
    expect(seen!.init.signal).toBeTruthy();
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok-conexion");
    expect(JSON.parse(seen!.init.body as string)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "56911112222",
      type: "template",
      template: { name: "recordatorio_v1", language: { code: "es_CL" }, components: [{ type: "body", parameters: [{ type: "text", text: "Ana" }, { type: "text", text: "Corte" }] }] },
    });
  });

  it("sin parámetros no manda components; una respuesta sin id es un error; un rechazo trae solo estado y códigos", async () => {
    const bodies: any[] = [];
    const ok = make(async (_u, init) => (bodies.push(JSON.parse(init!.body as string)), new Response("{}", { status: 200 })));
    await expect(ok.sendTemplate("1", "+1", { name: "x", language: "en", bodyParams: [] }, "t")).rejects.toThrow();
    expect(bodies[0].template.components).toBeUndefined();
    const bad = make(async () => new Response(JSON.stringify({ error: { code: 131026, message: "secreto de Meta" } }), { status: 400 }));
    const err = await bad.sendTemplate("1", "+1", { name: "x", language: "en", bodyParams: [] }, "t").catch((e) => e);
    expect(err).toBeInstanceOf(ChannelApiError);
    expect(err.info).toMatchObject({ httpStatus: 400, code: 131026, transient: false, tokenProblem: false });
    expect(err.message).not.toContain("secreto");
  });
});

describe("WhatsAppGraphClient.templates", () => {
  it("pide el nombre con los campos y descarta lo mal formado", async () => {
    let url = "";
    const client = new WhatsAppGraphClient({
      graphBase: "https://graph.test",
      fetchImpl: async (u) => ((url = String(u)), new Response(JSON.stringify({ data: [{ name: "a", status: "approved", language: "es", category: "UTILITY" }, { name: 1 }, null] }), { status: 200 })),
    });
    expect(await client.templates("900", "a", "tok")).toEqual([{ name: "a", status: "APPROVED", language: "es", category: "UTILITY" }]);
    const u = new URL(url);
    expect(u.pathname).toBe("/v23.0/900/message_templates");
    expect(u.searchParams.get("name")).toBe("a");
    expect(u.searchParams.get("fields")).toBe("name,status,language,category");
  });
});
