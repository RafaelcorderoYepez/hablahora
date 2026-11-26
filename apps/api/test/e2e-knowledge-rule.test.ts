import { describe, expect, it } from "vitest";

/** La regla del LLM simulado de los e2e para la base de conocimiento (la usa e2e/server.mjs). */
const { knowledgeRule, KNOWLEDGE_MARK, KNOWLEDGE_NOT_FOUND } = (await import(new URL("../../../e2e/knowledge-rule.mjs", import.meta.url).href)) as {
  knowledgeRule: (params: unknown, asked: string, blocks: unknown[]) => { tool?: { name: string; input: { query: string } }; text?: string } | null;
  KNOWLEDGE_MARK: string;
  KNOWLEDGE_NOT_FOUND: string;
};

const withTool = { tools: [{ name: "list_services" }, { name: "search_business_info" }] };
const withoutTool = { tools: [{ name: "list_services" }] };
const asked = `${KNOWLEDGE_MARK} ¿hay estacionamiento?`;

describe("regla de conocimiento del LLM de los e2e", () => {
  it("llama a la herramienta con el resto del mensaje como pregunta", () => {
    expect(knowledgeRule(withTool, asked, [{ type: "text", text: asked }])).toEqual({ tool: { name: "search_business_info", input: { query: "hay estacionamiento" } } });
  });

  it("responde con el primer pasaje citando su fuente, o dice que no encontró", () => {
    const result = (data: unknown) => [{ type: "tool_result", tool_use_id: "t", content: JSON.stringify(data) }];
    expect(knowledgeRule(withTool, asked, result({ passages: [{ source: "Carta e2e", text: "Hay estacionamiento gratis." }] }))).toEqual({
      text: "Según Carta e2e: Hay estacionamiento gratis.",
    });
    expect(knowledgeRule(withTool, asked, result({ passages: [], note: KNOWLEDGE_NOT_FOUND }))).toEqual({ text: KNOWLEDGE_NOT_FOUND });
  });

  it("no aplica sin la herramienta ni sin la frase", () => {
    expect(knowledgeRule(withoutTool, asked, [])).toBeNull();
    expect(knowledgeRule(withTool, "hola", [])).toBeNull();
    expect(knowledgeRule({}, asked, [])).toBeNull();
  });
});
