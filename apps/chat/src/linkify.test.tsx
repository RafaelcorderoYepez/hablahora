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

  it("también numera las fotos de Google Drive, Imgur y similares aunque no terminen en archivo", () => {
    const drive = "https://drive.google.com/file/d/1SAY8tTU7aRW09crWu8L_u58rFCqKEL4-/view?usp=sharing";
    const c = html(`Fotos: https://cdn.autos.cl/a.jpg, https://cdn.autos.cl/b.jpg y ${drive} (carpeta: https://drive.google.com/drive/folders/abc)`);
    const links = [...c.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["Foto 1", "Foto 2", "Foto 3", "https://drive.google.com/drive/folders/abc"]);
    expect(links[2]!.getAttribute("href")).toBe(drive);
    expect(html("https://i.imgur.com/xyz123").textContent).toBe("Foto 1");
  });

  it("no enlaza http, javascript, direcciones con usuario ni hosts sin punto", () => {
    const c = html("http://x.cl/a javascript:alert(1) https://user:pw@x.cl/a https://localhost/a");
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toContain("javascript:alert(1)");
  });

  it("deja el resto del texto intacto", () => {
    expect(html("hola https://a.cl/x chao").textContent).toBe("hola https://a.cl/x chao");
  });

  describe("marcas de lista delante de una sola foto", () => {
    const A = "https://cdn.autos.cl/a.jpg";
    const B = "https://cdn.autos.cl/b.jpg";
    it("quita la marca en líneas que son solo la foto (1. 2) - * •) y no cambia la numeración de Foto N", () => {
      const c = html(`Fotos:\n1. ${A}\n2) ${B}\n- ${A}\n* ${B}\n• ${A}`);
      expect(c.textContent).toBe("Fotos:\nFoto 1\nFoto 2\nFoto 3\nFoto 4\nFoto 5");
    });
    it("conserva la marca si la línea tiene otro texto", () => {
      expect(html(`1. Foto frontal ${A}`).textContent).toBe("1. Foto frontal Foto 1");
      expect(html(`1. ${A} frontal`).textContent).toBe("1. Foto 1 frontal");
      expect(html(`1. ${A} ${B}`).textContent).toBe("1. Foto 1 Foto 2");
    });
    it("conserva la marca en enlaces que no son fotos", () => {
      expect(html("1. https://autos.cl/ficha\n- https://autos.cl/otra").textContent).toBe("1. https://autos.cl/ficha\n- https://autos.cl/otra");
    });
    it("usa la etiqueta del idioma (Photo en inglés)", () => {
      const c = render(<p>{linkify(`1. ${A}\n2. ${B}`, "Photo")}</p>).container;
      expect(c.textContent).toBe("Photo 1\nPhoto 2");
    });
  });
});
