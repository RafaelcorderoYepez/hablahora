import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyBrandToHtml, brandFile, DEFAULT_BRAND, loadBrand } from "../src/brand.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

/** Marca de la instalación: todo con una marca FICTICIA ("Marca de Prueba"); nunca el nombre ni el logo de un tercero. */

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#123456"/></svg>`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("resto")]);
const HTML = `<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" /><title>HablaHora</title></head><body></body></html>`;

let dir: string;
const folder = (files: Record<string, string | Buffer>) => {
  const d = mkdtempSync(join(dir, "marca-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), body);
  return d;
};
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hablahora-marca-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("loadBrand", () => {
  it("sin variables queda la marca HablaHora de siempre", () => {
    const { brand, problems } = loadBrand({});
    expect(problems).toEqual([]);
    expect(brand).toBe(DEFAULT_BRAND);
    expect(brand.name).toBe("HablaHora");
    expect(brand.css).toBeNull();
  });

  it("un juego parcial vale: solo el nombre", () => {
    const { brand, problems } = loadBrand({ BRAND_NAME: "Marca de Prueba" });
    expect(problems).toEqual([]);
    expect(brand.name).toBe("Marca de Prueba");
    expect(brand.css).toBeNull();
  });

  it("el color genera las variables de marca, con el texto oscuro legible", () => {
    const { brand, problems } = loadBrand({ BRAND_COLOR: "#7a2e8e", BRAND_HIGHLIGHT: "#ffcc00" });
    expect(problems).toEqual([]);
    expect(brand.css).toContain("--ui-brand:#7A2E8E");
    expect(brand.css).toContain("--ui-brand-strong:");
    expect(brand.css).toContain("--ui-highlight:#FFCC00");
    expect(brand.css).toMatch(/\.dark\{--ui-brand-text:#[0-9A-F]{6}\}/);
  });

  it("rechaza colores mal escritos o sin contraste", () => {
    expect(loadBrand({ BRAND_COLOR: "morado" }).problems.join()).toContain("#RRGGBB");
    expect(loadBrand({ BRAND_COLOR: "#ffee88" }).problems.join()).toContain("demasiado claro");
    expect(loadBrand({ BRAND_HIGHLIGHT: "rojo" }).problems.join()).toContain("BRAND_HIGHLIGHT");
  });

  it("rechaza nombres vacíos, largos o con marcas HTML", () => {
    for (const name of ["A", "x".repeat(41), "<b>Marca</b>", "Marca\nde Prueba"]) {
      expect(loadBrand({ BRAND_NAME: name }).problems.join(), name).toContain("BRAND_NAME");
    }
  });

  it("lee logo, ícono y favicon de la carpeta, svg o png", () => {
    const d = folder({ "logo.svg": SVG, "mark.png": PNG });
    const { brand, problems } = loadBrand({ BRAND_DIR: d });
    expect(problems).toEqual([]);
    expect(brandFile(brand, "logo")?.type).toBe("image/svg+xml");
    expect(brandFile(brand, "mark")?.type).toBe("image/png");
    // el favicon cae en el ícono, nunca en el de HablaHora
    expect(brandFile(brand, "favicon")?.type).toBe("image/png");
    expect(brand.version).toMatch(/^[0-9a-f]{8}$/);
  });

  it("rechaza una carpeta que no existe, vacía o con archivos peligrosos", () => {
    expect(loadBrand({ BRAND_DIR: join(dir, "no-existe") }).problems.join()).toContain("no existe");
    expect(loadBrand({ BRAND_DIR: folder({ "notas.txt": "hola" }) }).problems.join()).toContain("no tiene logo");
    const bad: Record<string, string> = {
      "script": `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
      "evento": `<svg xmlns="http://www.w3.org/2000/svg"><rect onload="x()"/></svg>`,
      "externo": `<svg xmlns="http://www.w3.org/2000/svg"><use href="https://malo.test/a.svg#x"/></svg>`,
      "entidad": `<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"/>`,
      "html": `<html><body>no soy un svg</body></html>`,
    };
    for (const [name, body] of Object.entries(bad)) {
      expect(loadBrand({ BRAND_DIR: folder({ "logo.svg": body }) }).problems.join(), name).toContain("BRAND_DIR/logo.svg");
    }
    expect(loadBrand({ BRAND_DIR: folder({ "logo.png": Buffer.from("no es png") }) }).problems.join()).toContain("PNG válido");
    expect(loadBrand({ BRAND_DIR: folder({ "logo.svg": SVG + " ".repeat(70 * 1024) }) }).problems.join()).toContain("pesa demasiado");
  });

  it("loadConfig deja pasar la marca y frena el arranque con una mala", () => {
    const env = { DATABASE_URL: "postgres://app@db/h", AUTH_DATABASE_URL: "postgres://auth@db/h", BETTER_AUTH_SECRET: "s".repeat(32), ANTHROPIC_API_KEY: "sk-ant-prueba" };
    expect(loadConfig(env).brand).toBe(DEFAULT_BRAND);
    expect(loadConfig({ ...env, BRAND_NAME: "Marca de Prueba" }).brand.name).toBe("Marca de Prueba");
    expect(() => loadConfig({ ...env, BRAND_COLOR: "nada" })).toThrow(ConfigError);
  });
});

describe("carpeta de ejemplo del repositorio", () => {
  it("sigue siendo una marca válida", () => {
    const example = join(import.meta.dirname, "../../../docs/marca/ejemplo-marca-externa");
    const { brand, problems } = loadBrand({ BRAND_NAME: "Marca de Prueba", BRAND_COLOR: "#7A2E8E", BRAND_DIR: example });
    expect(problems).toEqual([]);
    expect(Object.keys(brand.files).sort()).toEqual(["logo", "mark"]);
  });
});

describe("applyBrandToHtml", () => {
  it("sin marca propia solo agrega el nombre y no toca el título ni el favicon", () => {
    const out = applyBrandToHtml(HTML, DEFAULT_BRAND);
    expect(out).toContain(`<meta name="brand-name" content="HablaHora" />`);
    expect(out).toContain("<title>HablaHora</title>");
    expect(out).toContain(`href="/favicon.svg"`);
    expect(out).not.toContain("<style");
  });

  it("con marca propia pone nombre, título, colores, logos y favicon (sin scripts)", () => {
    const d = folder({ "logo.svg": SVG, "favicon.png": PNG });
    const { brand } = loadBrand({ BRAND_NAME: 'Marca "de" Prueba', BRAND_COLOR: "#7A2E8E", BRAND_DIR: d });
    const out = applyBrandToHtml(HTML, brand);
    expect(out).toContain("<title>Marca &quot;de&quot; Prueba</title>");
    expect(out).toContain(`<meta name="brand-name" content="Marca &quot;de&quot; Prueba" />`);
    expect(out).toContain(`<meta name="brand-logo" content="/api/brand/logo?v=${brand.version}" />`);
    expect(out).toContain(`<style id="brand-vars">:root,.light{--ui-brand:#7A2E8E`);
    expect(out).toContain(`type="image/png" href="/api/brand/favicon?v=${brand.version}"`);
    expect(out).not.toContain("/favicon.svg");
    expect(out).not.toContain("<script");
  });
});

describe("servidor con marca propia", () => {
  it("sirve /api/brand, los archivos con cabeceras seguras y el index.html con la marca", async () => {
    const root = mkdtempSync(join(dir, "app-"));
    mkdirSync(join(root, "console"));
    writeFileSync(join(root, "console", "index.html"), HTML);
    const { brand } = loadBrand({ BRAND_NAME: "Marca de Prueba", BRAND_DIR: folder({ "logo.svg": SVG, "mark.png": PNG }) });
    const server = buildServer({ brand, web: { hsts: false, connectSrc: [], sites: [{ host: "app.marca.test", root: join(root, "console"), frameable: false }] } });
    const get = (url: string, host = "app.marca.test") => server.app.inject({ url, headers: { host } });

    const info = (await get("/api/brand")).json();
    expect(info.name).toBe("Marca de Prueba");
    expect(info.logo).toBe(`/api/brand/logo?v=${brand.version}`);
    expect(info.mark).toBe(`/api/brand/mark?v=${brand.version}`);

    const logo = await get(`/api/brand/logo?v=${brand.version}`);
    expect(logo.headers["content-type"]).toContain("image/svg+xml");
    expect(logo.headers["content-security-policy"]).toContain("sandbox");
    expect(logo.headers["x-content-type-options"]).toBe("nosniff");
    expect((await get("/api/brand/mark")).headers["content-type"]).toBe("image/png");
    expect((await get("/api/brand/otro")).statusCode).toBe(404);

    for (const url of ["/", "/index.html", "/agenda/hoy"]) {
      const page = await get(url);
      expect(page.statusCode, url).toBe(200);
      expect(page.body, url).toContain(`<meta name="brand-name" content="Marca de Prueba" />`);
    }
    await server.app.close();
  });

  it("sin marca propia no hay archivos y /api/brand dice HablaHora", async () => {
    const server = buildServer({});
    expect((await server.app.inject({ url: "/api/brand" })).json()).toEqual({ name: "HablaHora", logo: null, mark: null, favicon: null });
    expect((await server.app.inject({ url: "/api/brand/logo" })).statusCode).toBe(404);
    await server.app.close();
  });
});
