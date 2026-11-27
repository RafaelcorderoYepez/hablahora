// Regla del LLM simulado de los e2e para la ficha del sitio y las notas de la empresa (aparte para poder probarla sin
// levantar el servidor). Si el cliente escribe la frase marcada, el "modelo" lee el prompt de sistema y responde
// repitiendo el teléfono y el estacionamiento de la ficha y las notas comunes: prueba que el agente los recibió.

/** frase que activa la regla (en minúsculas) */
export const FICHA_MARK = "ficha e2e";
const NONE = "(sin dato)";

/** el prompt de sistema como un solo texto (el SDK acepta un string o una lista de bloques de texto) */
const systemText = (system) => (Array.isArray(system) ? system.map((b) => b.text ?? "").join("\n\n") : String(system ?? ""));

/**
 * @param {{ system?: string | { text?: string }[] }} params lo que recibe el modelo
 * @param {string} askedText último mensaje de texto del cliente, en minúsculas
 * @returns {{ text: string } | null} null si la regla no aplica
 */
export function fichaRule(params, askedText) {
  if (!askedText.includes(FICHA_MARK)) return null;
  const system = systemText(params.system);
  const phone = system.match(/^- Teléfono: (.+)$/m)?.[1] ?? NONE;
  const parking = system.match(/^- Estacionamiento: (.+)$/m)?.[1] ?? NONE;
  const company = system.match(/^Información de la empresa \(vale para todos sus sitios\):\n([^\n]+)/m)?.[1] ?? NONE;
  return { text: `Ficha: teléfono ${phone}; estacionamiento ${parking}. Empresa: ${company}` };
}
