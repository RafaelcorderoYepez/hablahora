import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { GeminiError, geminiLlm, toGeminiContents, toGeminiSchema } from "../src/llm/gemini.js";

const sse = (...chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("");
function fakeFetch(body: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const params = (over: Partial<Anthropic.MessageCreateParamsNonStreaming> = {}) =>
  ({
    model: "gemini-2.5-flash",
    max_tokens: 4096,
    system: [{ type: "text", text: "Eres el asistente." }],
    messages: [{ role: "user", content: "Hola" }],
    ...over,
  }) as unknown as Anthropic.MessageCreateParamsNonStreaming;

describe("adaptador de Gemini", () => {
  it("texto: arma la petición, entrega los fragmentos y devuelve el formato de Anthropic", async () => {
    const f = fakeFetch(
      sse(
        { candidates: [{ content: { parts: [{ text: "Hola, " }] } }] },
        { candidates: [{ content: { parts: [{ text: "¿en qué te ayudo?" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8, cachedContentTokenCount: 20, thoughtsTokenCount: 5 } },
      ),
    );
    const deltas: string[] = [];
    const llm = geminiLlm({ apiKey: "k-secreta", fetch: f.impl });
    const msg = await llm(params(), { onText: (d) => deltas.push(d), country: "VE" });

    expect(deltas).toEqual(["Hola, ", "¿en qué te ayudo?"]);
    expect(msg.content).toEqual([expect.objectContaining({ type: "text", text: "Hola, ¿en qué te ayudo?" })]);
    expect(msg.stop_reason).toBe("end_turn");
    expect(msg.usage).toMatchObject({ input_tokens: 100, output_tokens: 13, cache_read_input_tokens: 20 });
    // la clave va en la cabecera, nunca en la URL
    expect(f.calls[0].url).toContain("/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    expect(f.calls[0].url).not.toContain("k-secreta");
    expect((f.calls[0].init.headers as Record<string, string>)["x-goog-api-key"]).toBe("k-secreta");
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.systemInstruction.parts[0].text).toBe("Eres el asistente.");
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "Hola" }] }]);
  });

  it("herramienta: devuelve tool_use con id propio y stop_reason tool_use", async () => {
    const f = fakeFetch(sse({ candidates: [{ content: { parts: [{ functionCall: { name: "list_services", args: {} }, thoughtSignature: "sig1" }] }, finishReason: "STOP" }] }));
    const msg = await geminiLlm({ apiKey: "k", fetch: f.impl })(params({ tools: [{ name: "list_services", description: "d", input_schema: { type: "object", properties: {}, additionalProperties: false } }] as never }));
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content[0]).toMatchObject({ type: "tool_use", name: "list_services", input: {}, thought_signature: "sig1" });
    expect((msg.content[0] as { id: string }).id).toMatch(/^toolu_/);
    const body = JSON.parse(f.calls[0].init.body as string);
    expect(body.tools[0].functionDeclarations[0]).toEqual({ name: "list_services", description: "d", parameters: { type: "object", properties: {} } });
  });

  it("errores: solo el estado HTTP, sin el cuerpo de la respuesta", async () => {
    const f = fakeFetch('{"error":{"message":"texto del cliente: Juan Pérez"}}', 429);
    const err = await geminiLlm({ apiKey: "k", fetch: f.impl })(params()).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiError);
    expect(err.status).toBe(429);
    expect(err.message).toBe("Gemini respondió HTTP 429");
    expect(JSON.stringify(err)).not.toContain("Juan");
  });

  it("una respuesta sin candidatos (consulta bloqueada) es un error, no un texto vacío", async () => {
    const f = fakeFetch(sse({ promptFeedback: { blockReason: "SAFETY" } }));
    await expect(geminiLlm({ apiKey: "k", fetch: f.impl })(params())).rejects.toThrow(/bloque/i);
  });
});

describe("conversión del historial", () => {
  it("descarta el pensamiento de Claude, une turnos del mismo rol y empareja resultados con su herramienta", () => {
    const contents = toGeminiContents([
      { role: "user", content: "Quiero hora" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "...", signature: "x" },
          { type: "text", text: "Reviso." },
          { type: "tool_use", id: "toolu_1", name: "check_availability", input: { day: "2026-10-13" }, thought_signature: "sg" },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: JSON.stringify({ slots: ["10:00"] }) }] },
      { role: "user", content: "Gracias" },
    ] as unknown as Anthropic.MessageParam[]);
    expect(contents).toEqual([
      { role: "user", parts: [{ text: "Quiero hora" }] },
      { role: "model", parts: [{ text: "Reviso." }, { functionCall: { name: "check_availability", args: { day: "2026-10-13" } }, thoughtSignature: "sg" }] },
      { role: "user", parts: [{ functionResponse: { name: "check_availability", response: { slots: ["10:00"] } } }, { text: "Gracias" }] },
    ]);
  });

  it("el esquema pierde lo que Gemini no acepta y conserva los nombres de propiedades", () => {
    expect(
      toGeminiSchema({
        type: "object",
        additionalProperties: false,
        properties: { default: { type: ["string", "null"], pattern: "x", description: "d" }, n: { type: "integer", minimum: 1 } },
        required: ["n"],
      }),
    ).toEqual({ type: "object", properties: { default: { type: "string", nullable: true, description: "d" }, n: { type: "integer", minimum: 1 } }, required: ["n"] });
  });
});
