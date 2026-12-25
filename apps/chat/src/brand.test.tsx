// @vitest-environment jsdom
import { BrandMark, BrandWordmark } from "@hablahora/ui";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

/** La marca de la instalación llega en <meta name="brand-…"> (la pone la API). Todo con una marca FICTICIA. */
const setBrand = (tags: Record<string, string>) => {
  for (const [name, content] of Object.entries(tags)) {
    const m = document.createElement("meta");
    m.name = name;
    m.content = content;
    document.head.appendChild(m);
  }
};
afterEach(() => {
  document.head.querySelectorAll('meta[name^="brand-"]').forEach((m) => m.remove());
});

describe("logo y nombre de la marca", () => {
  it("sin etiquetas queda el logo de HablaHora", () => {
    const { container } = render(<BrandWordmark />);
    expect(container.querySelector('[aria-label="HablaHora"]')).not.toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("con logo propio muestra esa imagen y el nombre como texto alternativo, sin el dibujo de HablaHora", () => {
    setBrand({ "brand-name": "Marca de Prueba", "brand-logo": "/api/brand/logo?v=abc", "brand-mark": "/api/brand/mark?v=abc" });
    const { container } = render(
      <>
        <BrandWordmark />
        <BrandMark />
      </>,
    );
    const imgs = [...container.querySelectorAll("img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["/api/brand/logo?v=abc", "/api/brand/mark?v=abc"]);
    expect(imgs[0].getAttribute("alt")).toBe("Marca de Prueba");
    expect(container.querySelector("svg")).toBeNull();
  });

  it("con otro nombre y sin logo muestra solo el nombre, nunca 'habla·hora'", () => {
    setBrand({ "brand-name": "Marca de Prueba" });
    const { container } = render(<BrandWordmark />);
    expect(container.textContent).toBe("Marca de Prueba");
    expect(container.querySelector("svg")).toBeNull();
    expect(container.textContent).not.toMatch(/habla/i);
  });
});
