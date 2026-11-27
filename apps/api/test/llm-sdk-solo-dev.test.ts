import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgentSdkMissingError, loadAgentSdk } from "../src/llm/subscription.js";

// El SDK del agente (login de claude.ai) es solo para desarrollo: no debe viajar a producción.
describe("SDK del agente: solo desarrollo", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

  it("es dependencia de desarrollo de la API, no de producción", () => {
    expect(pkg.devDependencies?.["@anthropic-ai/claude-agent-sdk"]).toBeDefined();
    expect(pkg.dependencies?.["@anthropic-ai/claude-agent-sdk"]).toBeUndefined();
    expect(pkg.optionalDependencies?.["@anthropic-ai/claude-agent-sdk"]).toBeUndefined();
  });

  it("si falta, el error explica que es solo desarrollo", async () => {
    const missing = Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
    const err = await loadAgentSdk(() => Promise.reject(missing)).catch((e) => e);
    expect(err).toBeInstanceOf(AgentSdkMissingError);
    expect(err.message).toMatch(/solo para desarrollo/);
    expect(err.message).toMatch(/LLM_PROVEEDOR=api_key/);
  });

  it("otro error al cargarla no se disfraza", async () => {
    const boom = new Error("boom");
    await expect(loadAgentSdk(() => Promise.reject(boom))).rejects.toBe(boom);
  });
});
