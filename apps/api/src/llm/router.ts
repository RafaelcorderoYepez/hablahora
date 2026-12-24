import { assertProviderAllowed, modelProvider, type LlmClient } from "@hablahora/core";

/**
 * Elige el cliente según el modelo de la llamada (`claude-*` → Anthropic, `gemini-*` → Gemini). Es el último candado:
 * aunque algo antes se equivocara, una llamada a Claude de un negocio de un país sin Claude se rechaza aquí, y un
 * modelo sin cliente configurado falla con un error claro. Nunca cae a otro proveedor como respaldo.
 */
export function routeLlm(clients: { anthropic: LlmClient; gemini?: LlmClient }): LlmClient {
  return async (params, opts) => {
    assertProviderAllowed(params.model, opts?.country);
    const provider = modelProvider(params.model);
    if (provider === "anthropic") return clients.anthropic(params, opts);
    if (provider === "gemini" && clients.gemini) return clients.gemini(params, opts);
    throw new Error(provider === "gemini" ? "Gemini no está configurado (falta GEMINI_API_KEY)" : `Modelo sin proveedor conocido: ${params.model}`);
  };
}
