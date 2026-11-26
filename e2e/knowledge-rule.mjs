// Regla del LLM simulado de los e2e para la base de conocimiento (aparte para poder probarla sin levantar el servidor).
// Si la herramienta search_business_info está disponible y el cliente escribe la frase marcada, el "modelo" la llama con
// el resto del mensaje como pregunta y responde con el primer pasaje que devuelva, citando su fuente por el título.

/** frase que activa la regla (en minúsculas) */
export const KNOWLEDGE_MARK = "conocimiento e2e";
/** lo que responde cuando la búsqueda no trae nada */
export const KNOWLEDGE_NOT_FOUND = "No encontré información sobre eso en las fuentes del negocio.";

/**
 * @param {{ tools?: { name: string }[] }} params lo que recibe el modelo
 * @param {string} askedText último mensaje de texto del cliente, en minúsculas
 * @param {any[]} blocks bloques del último mensaje (para ver si llegó el resultado de la herramienta)
 * @returns {{ tool: { name: string, input: { query: string } } } | { text: string } | null} null si la regla no aplica
 */
export function knowledgeRule(params, askedText, blocks) {
  if (!askedText.includes(KNOWLEDGE_MARK)) return null;
  if (!(params.tools ?? []).some((t) => t.name === "search_business_info")) return null;
  const result = blocks.findLast((b) => b.type === "tool_result");
  if (!result) {
    const query = askedText.replace(KNOWLEDGE_MARK, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300) || "informacion";
    return { tool: { name: "search_business_info", input: { query } } };
  }
  const data = JSON.parse(typeof result.content === "string" ? result.content : result.content[0].text);
  const first = data.passages?.[0];
  return { text: first ? `Según ${first.source}: ${first.text}` : KNOWLEDGE_NOT_FOUND };
}
