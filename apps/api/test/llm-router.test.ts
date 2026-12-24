import type Anthropic from "@anthropic-ai/sdk";
import { ProviderUnavailableError, resolveAgentModel, type LlmClient } from "@hablahora/core";
import { CLAUDE_UNSUPPORTED_COUNTRIES, claudeAvailableIn } from "@hablahora/contracts";
import { describe, expect, it, vi } from "vitest";
import { routeLlm } from "../src/llm/router.js";

const params = (model: string) => ({ model, max_tokens: 10, messages: [] }) as unknown as Anthropic.MessageCreateParamsNonStreaming;
const ok = { content: [] } as unknown as Anthropic.Message;

describe("países sin Claude", () => {
  it("Venezuela no tiene Claude; Chile y EE.UU. sí", () => {
    expect(CLAUDE_UNSUPPORTED_COUNTRIES).toContain("VE");
    expect(claudeAvailableIn("VE")).toBe(false);
    expect(claudeAvailableIn("CL")).toBe(true);
    expect(claudeAvailableIn("US")).toBe(true);
  });

  it("resolveAgentModel: en un país sin Claude nunca devuelve un modelo de Claude", () => {
    const base = { serverModel: "claude-sonnet-5-5", restrictedModel: "gemini-2.5-flash" } as const;
    expect(resolveAgentModel({ ...base, chosen: null, country: "VE" })).toBe("gemini-2.5-flash");
    expect(resolveAgentModel({ ...base, chosen: "claude-opus-5-5", country: "VE" })).toBe("gemini-2.5-flash");
    expect(resolveAgentModel({ ...base, chosen: "claude-opus-5-5", country: "CL" })).toBe("claude-opus-5-5");
    expect(resolveAgentModel({ ...base, chosen: null, country: "US" })).toBe("claude-sonnet-5-5");
  });

  it("sin modelo alternativo lanza, o si el alternativo fuera de Claude", () => {
    expect(() => resolveAgentModel({ chosen: null, serverModel: "claude-sonnet-5-5", country: "VE" })).toThrow(ProviderUnavailableError);
    expect(() => resolveAgentModel({ chosen: null, serverModel: "claude-sonnet-5-5", country: "VE", restrictedModel: "claude-haiku-5-5" })).toThrow(
      ProviderUnavailableError,
    );
  });
});

describe("enrutador del modelo", () => {
  const anthropic = vi.fn<LlmClient>(async () => ok);
  const gemini = vi.fn<LlmClient>(async () => ok);
  const route = routeLlm({ anthropic, gemini });

  it("elige por el nombre del modelo", async () => {
    anthropic.mockClear();
    gemini.mockClear();
    await route(params("claude-sonnet-5-5"), { country: "CL" });
    await route(params("gemini-2.5-flash"), { country: "VE" });
    expect(anthropic).toHaveBeenCalledTimes(1);
    expect(gemini).toHaveBeenCalledTimes(1);
  });

  it("rechaza Claude desde un país sin Claude, aunque el modelo se haya filtrado hasta aquí", async () => {
    anthropic.mockClear();
    await expect(route(params("claude-sonnet-5-5"), { country: "VE" })).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(anthropic).not.toHaveBeenCalled();
  });

  it("Gemini sin clave o un modelo desconocido fallan con un error claro, sin cambiar de proveedor", async () => {
    anthropic.mockClear();
    const sinGemini = routeLlm({ anthropic });
    await expect(sinGemini(params("gemini-2.5-flash"), { country: "VE" })).rejects.toThrow(/GEMINI_API_KEY/);
    await expect(route(params("gpt-x"), { country: "CL" })).rejects.toThrow(/sin proveedor/i);
    expect(anthropic).not.toHaveBeenCalled();
  });
});
