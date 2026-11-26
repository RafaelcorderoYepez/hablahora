import type { FastifyReply } from "fastify";
import type { z } from "zod";

/** Valida con el contrato; si no cumple, responde 400 con el detalle por campo. */
export function parse<S extends z.ZodType>(schema: S, value: unknown, reply: FastifyReply): z.infer<S> | undefined {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  reply.code(400).send({
    error: "invalid_input",
    message: "Revisa los datos enviados",
    issues: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
  return undefined;
}
