// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { linkify } from "./components/MessageList.js";

const html = (text: string) => render(<p>{linkify(text)}</p>).container;

describe("enlaces en los mensajes", () => {
  it("convierte un https en enlace que abre en otra pestaña, sin la puntuación final", () => {
    const a = html("Ficha: https://cdn.autos.cl/rav4.").querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://cdn.autos.cl/rav4");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toContain("noopener");
  });

  it("muestra las fotos como Foto 1, Foto 2 y deja el enlace completo en el destino", () => {
    const c = html("Fotos: https://cdn.autos.cl/a.jpg, https://cdn.autos.cl/b.PNG?v=2 y https://autos.cl/ficha");
    const links = [...c.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["Foto 1", "Foto 2", "https://autos.cl/ficha"]);
    expect(links[1]!.getAttribute("href")).toBe("https://cdn.autos.cl/b.PNG?v=2");
    expect(links[0]!.getAttribute("target")).toBe("_blank");
  });

  it("no enlaza http, javascript, direcciones con usuario ni hosts sin punto", () => {
    const c = html("http://x.cl/a javascript:alert(1) https://user:pw@x.cl/a https://localhost/a");
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toContain("javascript:alert(1)");
  });

  it("deja el resto del texto intacto", () => {
    expect(html("hola https://a.cl/x chao").textContent).toBe("hola https://a.cl/x chao");
  });
});
