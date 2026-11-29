import { MODULE_KEYS, type ModuleKey } from "@hablahora/contracts";

/** Los módulos que se encienden o apagan (las reservas siempre están). */
export const OPTIONAL_MODULES = MODULE_KEYS.filter((m): m is Exclude<ModuleKey, "booking"> => m !== "booking");

/** Enciende o apaga un módulo sin tocar los demás; siempre incluye las reservas y sigue el orden de MODULE_KEYS. */
export function toggleModule(current: readonly ModuleKey[], key: ModuleKey, on: boolean): ModuleKey[] {
  const next = new Set<ModuleKey>([...current, "booking"]);
  if (on) next.add(key);
  else next.delete(key);
  return MODULE_KEYS.filter((m) => next.has(m));
}
