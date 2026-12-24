import { claudeAvailableIn, type CountryCode } from "@hablahora/contracts";

/** Quién presta un modelo, según su nombre. Un nombre que no se reconoce no se adivina. */
export type ModelProvider = "anthropic" | "gemini";

export function modelProvider(model: string): ModelProvider | null {
  if (model.startsWith("claude-")) return "anthropic";
  if (model.startsWith("gemini-")) return "gemini";
  return null;
}

/** El negocio es de un país donde no hay Claude y no hay otro modelo configurado: el agente no responde (nunca cae a Claude). */
export class ProviderUnavailableError extends Error {
  constructor(readonly country: CountryCode) {
    super(`Sin proveedor de IA disponible para el país ${country}: Claude no está disponible ahí y no hay otro modelo configurado`);
    this.name = "ProviderUnavailableError";
  }
}

/**
 * El modelo con el que responde el agente de un negocio. Los países sin Claude (CLAUDE_UNSUPPORTED_COUNTRIES) nunca
 * usan uno de Claude, ni siquiera si el negocio o la plataforma lo eligieron: usan `restrictedModel`. Es una regla del
 * servidor, no una instrucción al modelo. Sin `restrictedModel` lanza: no hay respaldo con Claude.
 */
export function resolveAgentModel(opts: { chosen: string | null | undefined; serverModel: string; country: CountryCode; restrictedModel?: string }): string {
  const model = opts.chosen ?? opts.serverModel;
  if (claudeAvailableIn(opts.country)) return model;
  if (modelProvider(model) !== "anthropic") return model; // ya es de otro proveedor
  if (!opts.restrictedModel || modelProvider(opts.restrictedModel) === "anthropic") throw new ProviderUnavailableError(opts.country);
  return opts.restrictedModel;
}

/** Último candado, en el cliente: una llamada a Claude de un país sin Claude se rechaza aunque algo antes se haya equivocado. */
export function assertProviderAllowed(model: string, country: CountryCode | undefined): void {
  if (country && !claudeAvailableIn(country) && modelProvider(model) !== "gemini") throw new ProviderUnavailableError(country);
}
