import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import type { LlmClient } from "@hablahora/core";

// Adaptador de Gemini (API REST de Google, con fetch: sin librerías nuevas). Mismo contrato que el cliente de
// Anthropic: recibe los parámetros y devuelve el mensaje en el formato de Anthropic, así que AgentRunner no cambia.
// Se usa para los negocios de países donde Claude no está disponible (CLAUDE_UNSUPPORTED_COUNTRIES, contracts).
// Diferencias que absorbe:
// - los bloques de pensamiento de Claude no existen aquí: se descartan del historial;
// - las herramientas se declaran como `functionDeclarations` (JSON Schema reducido al subconjunto que acepta Gemini);
// - Gemini no entrega id de herramienta: se generan (`toolu_...`) y el nombre se recupera del historial para responder;
// - la firma de pensamiento de una llamada a función (`thoughtSignature`) se guarda en el bloque y se devuelve tal cual.

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";

/** Error de la API de Gemini: solo el estado HTTP, nunca el cuerpo (puede traer texto del cliente). */
export class GeminiError extends Error {
  constructor(readonly status: number | undefined, detail: string) {
    super(detail);
    this.name = "GeminiError";
  }
}

type Part = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
};
type Content = { role: "user" | "model"; parts: Part[] };

/** JSON Schema de Anthropic → el subconjunto OpenAPI que acepta Gemini (sin additionalProperties, $schema, default...). */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (["additionalProperties", "$schema", "default", "examples", "title", "pattern"].includes(k)) continue;
    if (k === "type" && Array.isArray(v)) {
      const types = v.filter((t) => t !== "null");
      out.type = types[0] ?? "string";
      if (types.length < v.length) out.nullable = true;
      continue;
    }
    // "properties" es un mapa de nombres: sus claves no son palabras del esquema
    out[k] = k === "properties" && v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([n, s]) => [n, toGeminiSchema(s)])) : toGeminiSchema(v);
  }
  return out;
}

function systemText(system: Anthropic.MessageCreateParams["system"]): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system.map((b) => b.text).join("\n\n");
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { result: v };
  } catch {
    return { result: text };
  }
}

/** Historial en formato Anthropic → `contents` de Gemini (roles alternados; los del mismo rol se unen). */
export function toGeminiContents(messages: Anthropic.MessageParam[]): Content[] {
  const names = new Map<string, string>(); // id de herramienta → nombre
  const contents: Content[] = [];
  const push = (role: Content["role"], parts: Part[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of messages) {
    const blocks: Anthropic.ContentBlockParam[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    const role = m.role === "assistant" ? "model" : "user";
    const parts: Part[] = [];
    for (const b of blocks) {
      if (b.type === "text") {
        if (b.text.trim()) parts.push({ text: b.text });
      } else if (b.type === "tool_use") {
        names.set(b.id, b.name);
        const signature = (b as { thought_signature?: string }).thought_signature;
        parts.push({ functionCall: { name: b.name, args: (b.input ?? {}) as Record<string, unknown> }, ...(signature ? { thoughtSignature: signature } : {}) });
      } else if (b.type === "tool_result") {
        const text = typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
        const body = parseObject(text);
        parts.push({ functionResponse: { name: names.get(b.tool_use_id) ?? "herramienta", response: b.is_error ? { error: body } : body } });
      }
      // thinking / redacted_thinking: son de Claude y no se envían
    }
    push(role, parts);
  }
  return contents;
}

interface Chunk {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number };
  promptFeedback?: { blockReason?: string };
}

export interface GeminiOptions {
  apiKey: string;
  /** p. ej. gemini-2.5-flash; el modelo de cada llamada viene en los parámetros */
  apiBase?: string;
  fetch?: typeof fetch;
}

export function geminiLlm(opts: GeminiOptions): LlmClient {
  const base = (opts.apiBase ?? GEMINI_API_BASE).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  return async (params, callOpts) => {
    const tools = (params.tools ?? []) as Anthropic.Tool[];
    const body = {
      systemInstruction: { parts: [{ text: systemText(params.system) }] },
      contents: toGeminiContents(params.messages),
      ...(tools.length
        ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: toGeminiSchema(t.input_schema) })) }] }
        : {}),
      // el pensamiento de Gemini también cuenta como salida: se deja margen para que no corte la respuesta
      generationConfig: { maxOutputTokens: Math.max(params.max_tokens, 8192) },
    };
    let res: Response;
    try {
      res = await doFetch(`${base}/v1beta/models/${encodeURIComponent(params.model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      throw new GeminiError(undefined, `No se pudo contactar a Gemini (${(err as Error).name})`);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new GeminiError(res.status, `Gemini respondió HTTP ${res.status}`);
    }

    let text = "";
    const content: Anthropic.ContentBlock[] = [];
    let finish: string | undefined;
    let usage: Chunk["usageMetadata"];
    let blocked: string | undefined;
    let sawCandidate = false;
    const flushText = () => {
      if (text) content.push({ type: "text", text, citations: null } as Anthropic.TextBlock);
      text = "";
    };
    const handle = (chunk: Chunk) => {
      usage = chunk.usageMetadata ?? usage;
      blocked = chunk.promptFeedback?.blockReason ?? blocked;
      const cand = chunk.candidates?.[0];
      if (!cand) return;
      sawCandidate = true;
      finish = cand.finishReason ?? finish;
      for (const p of cand.content?.parts ?? []) {
        if (p.thought) continue;
        if (p.functionCall) {
          flushText();
          content.push({
            type: "tool_use",
            id: `toolu_${randomUUID().replace(/-/g, "")}`,
            name: p.functionCall.name,
            input: p.functionCall.args ?? {},
            ...(p.thoughtSignature ? { thought_signature: p.thoughtSignature } : {}),
          } as Anthropic.ToolUseBlock);
        } else if (typeof p.text === "string" && p.text) {
          text += p.text;
          callOpts?.onText?.(p.text);
        }
      }
    };

    // SSE: líneas "data: {json}" separadas por línea en blanco
    const decoder = new TextDecoder();
    let buffer = "";
    const readEvents = (flush: boolean) => {
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = flush ? "" : (events.pop() ?? "");
      for (const ev of events) {
        const data = ev
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("");
        if (!data) continue;
        try {
          handle(JSON.parse(data) as Chunk);
        } catch (err) {
          if (err instanceof SyntaxError) throw new GeminiError(res.status, "Gemini envió un evento ilegible");
          throw err;
        }
      }
    };
    for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(piece, { stream: true });
      readEvents(false);
    }
    buffer += decoder.decode();
    readEvents(true);
    flushText();

    if (!sawCandidate) throw new GeminiError(res.status, blocked ? `Gemini bloqueó la consulta (${String(blocked).slice(0, 40)})` : "Gemini no devolvió respuesta");
    const hasTool = content.some((b) => b.type === "tool_use");
    const cached = usage?.cachedContentTokenCount ?? 0;
    return {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: params.model,
      content,
      stop_reason: hasTool ? "tool_use" : finish === "MAX_TOKENS" ? "max_tokens" : "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: Math.max(0, (usage?.promptTokenCount ?? 0) - cached),
        output_tokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
    } as unknown as Anthropic.Message;
  };
}
