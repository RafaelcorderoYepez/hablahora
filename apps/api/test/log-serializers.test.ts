import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { requestSerializer, stripQuery } from "../src/log-serializers.js";

describe("registro de peticiones sin la cadena de consulta", () => {
  it("stripQuery quita la consulta y el fragmento", () => {
    expect(stripQuery("/api/webhooks/instagram?hub.verify_token=SECRETO&hub.mode=subscribe")).toBe("/api/webhooks/instagram");
    expect(stripQuery("/cb?code=abc&state=xyz#f")).toBe("/cb");
    expect(stripQuery("/sin/consulta")).toBe("/sin/consulta");
    expect(stripQuery(undefined)).toBeUndefined();
  });

  it("el log de acceso de Fastify no trae code, state ni hub.verify_token", async () => {
    const lines: string[] = [];
    const app = Fastify({
      logger: { level: "info", serializers: { req: requestSerializer }, stream: { write: (s: string) => void lines.push(s) } },
    });
    app.get("/cb", async () => "ok");
    await app.inject({ method: "GET", url: "/cb?code=CODIGO-OAUTH&state=ESTADO&hub.verify_token=TOKEN-WEBHOOK&access_token=AT" });
    await app.close();
    const all = lines.join("");
    expect(all).toContain("/cb");
    for (const secret of ["CODIGO-OAUTH", "ESTADO", "TOKEN-WEBHOOK", "access_token"]) expect(all).not.toContain(secret);
  });
});
