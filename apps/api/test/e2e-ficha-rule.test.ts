import { describe, expect, it } from "vitest";

/** La regla del LLM simulado de los e2e para la ficha del sitio y las notas de empresa (la usa e2e/server.mjs). */
const { fichaRule, FICHA_MARK } = (await import(new URL("../../../e2e/ficha-rule.mjs", import.meta.url).href)) as {
  fichaRule: (params: unknown, asked: string) => { text: string } | null;
  FICHA_MARK: string;
};

const SYSTEM = [
  { type: "text", text: "Eres el asistente del Salón Aurora." },
  {
    type: "text",
    text: `Datos del sitio (Brickell):\nLos escribió el negocio en su idioma.\n- Dirección: 1250 Brickell Ave\n- Teléfono: +1 305 555 0100\n- Estacionamiento: En el edificio\n\nOtros sitios de la empresa:\n- Norte (Teléfono: +1 305 555 0199)\n\nInformación de la empresa (vale para todos sus sitios):\nPagos: tarjeta y efectivo.`,
  },
];
const asked = `${FICHA_MARK} ¿cómo llego?`;

describe("regla de ficha del LLM de los e2e", () => {
  it("repite teléfono, estacionamiento y notas de empresa del prompt (no los de otros sitios)", () => {
    expect(fichaRule({ system: SYSTEM }, asked)).toEqual({
      text: "Ficha: teléfono +1 305 555 0100; estacionamiento En el edificio. Empresa: Pagos: tarjeta y efectivo.",
    });
  });

  it("marca lo que falta y acepta el prompt como texto", () => {
    expect(fichaRule({ system: "Hola" }, asked)).toEqual({ text: "Ficha: teléfono (sin dato); estacionamiento (sin dato). Empresa: (sin dato)" });
  });

  it("no aplica sin la frase", () => {
    expect(fichaRule({ system: SYSTEM }, "hola")).toBeNull();
  });
});
