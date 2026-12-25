import { BRAND, contrastRatio } from "@hablahora/contracts/browser";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Marca de la instalación (README: "Instalaciones con otra marca"). Se lee UNA vez al arrancar, de variables de
 * entorno y de una carpeta de archivos del operador; sin ellas queda la marca HablaHora de siempre. Nunca viene de
 * un usuario ni de la base: no hay subida de logos de la plataforma. Los problemas impiden arrancar, como el resto
 * de la configuración.
 */

export type BrandFileType = "image/svg+xml" | "image/png";
export interface BrandFile {
  bytes: Buffer;
  type: BrandFileType;
}
export type BrandSlot = "logo" | "mark" | "favicon";

export interface Brand {
  name: string;
  /** hay algo distinto de la marca por defecto */
  custom: boolean;
  /** variables CSS (`--ui-*`) que se agregan a la página; null = las de la hoja de estilos */
  css: string | null;
  files: Partial<Record<BrandSlot, BrandFile>>;
  /** cambia con el contenido de los archivos (la URL lleva `?v=`) */
  version: string;
}

export const DEFAULT_BRAND: Brand = { name: BRAND.name, custom: false, css: null, files: {}, version: "0" };

const MAX_SVG = 64 * 1024;
const MAX_PNG = 256 * 1024;
const HEX = /^#[0-9a-fA-F]{6}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BLACK = "#000000";
const WHITE = "#FFFFFF";

function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t);
  return `#${[16, 8, 0].map((s) => ch(s).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

/** Texto de la marca sobre el fondo oscuro: el color de marca, aclarado hasta llegar a 4,5:1. */
function brandTextOnDark(color: string): string {
  for (let t = 0; t <= 1.0001; t += 0.05) {
    const c = mix(color, WHITE, Math.min(t, 1));
    if (contrastRatio(c, BRAND.background.dark) >= 4.5) return c;
  }
  return WHITE;
}

/** Un SVG propio se carga siempre como imagen (<img>), pero igual se rechaza lo que ejecuta o descarga algo. */
function svgProblem(text: string): string | null {
  const head = text.replace(/^\uFEFF/, "").replace(/<\?xml[^>]*\?>/i, "").replace(/<!--[\s\S]*?-->/g, "").trimStart();
  if (!/^<svg[\s>]/i.test(head)) return "no empieza con <svg>";
  if (/<!doctype|<!entity/i.test(text)) return "trae DOCTYPE o ENTITY";
  if (/<\s*(script|foreignObject|iframe|object|embed|audio|video|image\b[^>]*\bhref)/i.test(text)) return "trae elementos activos o externos";
  if (/\son[a-z]+\s*=/i.test(text)) return "trae manejadores de eventos (on…=)";
  if (/javascript:/i.test(text)) return "trae javascript:";
  // referencias a otro origen (xlink:href="http…", url(http…)); los data: de imágenes tampoco: no hay nada que cargar desde fuera
  if (/(?:href|src)\s*=\s*["']\s*(?:https?:|\/\/|data:)/i.test(text)) return "referencia recursos externos";
  if (/url\(\s*["']?\s*(?:https?:|\/\/|data:)/i.test(text)) return "referencia recursos externos";
  if (/@import/i.test(text)) return "trae @import";
  return null;
}

function readSlot(dir: string, slot: BrandSlot, problems: string[]): BrandFile | undefined {
  for (const ext of ["svg", "png"] as const) {
    const path = join(dir, `${slot}.${ext}`);
    let size: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    const label = `BRAND_DIR/${slot}.${ext}`;
    if (size > (ext === "svg" ? MAX_SVG : MAX_PNG)) {
      problems.push(`${label} pesa demasiado (máximo ${ext === "svg" ? "64" : "256"} KB)`);
      return undefined;
    }
    const bytes = readFileSync(path);
    if (ext === "png") {
      if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
        problems.push(`${label} no es un PNG válido`);
        return undefined;
      }
      return { bytes, type: "image/png" };
    }
    const why = svgProblem(bytes.toString("utf8"));
    if (why) {
      problems.push(`${label} no es seguro: ${why}`);
      return undefined;
    }
    return { bytes, type: "image/svg+xml" };
  }
  return undefined;
}

/** Lee y valida la marca de las variables `BRAND_*`. Sin ninguna, devuelve la marca por defecto. */
export function loadBrand(env: Record<string, string | undefined>): { brand: Brand; problems: string[] } {
  const problems: string[] = [];
  const name = env.BRAND_NAME?.trim();
  const color = env.BRAND_COLOR?.trim();
  const highlight = env.BRAND_HIGHLIGHT?.trim();
  const dir = env.BRAND_DIR?.trim();
  if (!name && !color && !highlight && !dir) return { brand: DEFAULT_BRAND, problems };

  if (name !== undefined && (name.length < 2 || name.length > 40 || /[\u0000-\u001f\u007f<>]/.test(name))) {
    problems.push("BRAND_NAME debe tener de 2 a 40 caracteres, sin saltos de línea ni < >");
  }

  let css: string | null = null;
  const vars: string[] = [];
  const darkVars: string[] = [];
  if (color) {
    if (!HEX.test(color)) problems.push("BRAND_COLOR debe ser un color #RRGGBB");
    else {
      const c = color.toUpperCase();
      if (contrastRatio(c, WHITE) < 4.5) problems.push("BRAND_COLOR es demasiado claro: el texto blanco encima debe llegar a 4,5:1");
      else if (contrastRatio(c, BRAND.background.light) < 4.5) problems.push("BRAND_COLOR es demasiado claro para usarse como texto sobre el fondo claro (4,5:1)");
      else {
        vars.push(`--ui-brand:${c}`, `--ui-brand-strong:${mix(c, BLACK, 0.22)}`);
        darkVars.push(`--ui-brand-text:${brandTextOnDark(c)}`);
      }
    }
  }
  if (highlight) {
    if (!HEX.test(highlight)) problems.push("BRAND_HIGHLIGHT debe ser un color #RRGGBB");
    else vars.push(`--ui-highlight:${highlight.toUpperCase()}`);
  }
  if (vars.length) css = `:root,.light{${vars.join(";")}}${darkVars.length ? `.dark{${darkVars.join(";")}}` : ""}`;

  const files: Brand["files"] = {};
  if (dir) {
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      /* se informa abajo */
    }
    if (!isDir) problems.push("BRAND_DIR no existe o no es una carpeta");
    else {
      for (const slot of ["logo", "mark", "favicon"] as const) {
        const f = readSlot(dir, slot, problems);
        if (f) files[slot] = f;
      }
      if (!files.logo && !files.mark && !files.favicon && !problems.some((p) => p.startsWith("BRAND_DIR/"))) {
        problems.push("BRAND_DIR no tiene logo, mark ni favicon (.svg o .png)");
      }
    }
  }

  const hash = createHash("sha256");
  for (const slot of ["logo", "mark", "favicon"] as const) if (files[slot]) hash.update(slot).update(files[slot]!.bytes);
  const version = Object.keys(files).length ? hash.digest("hex").slice(0, 8) : "0";
  return { brand: { name: name || BRAND.name, custom: true, css, files, version }, problems };
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const slotUrl = (b: Brand, slot: BrandSlot) => `/api/brand/${slot}?v=${b.version}`;

/** Archivo que se usa para cada lugar: `mark` cae en `logo` y `favicon` en `mark` (nunca en el de otra marca). */
export function brandFile(b: Brand, slot: BrandSlot): BrandFile | undefined {
  const f = b.files;
  if (slot === "logo") return f.logo ?? f.mark;
  if (slot === "mark") return f.mark ?? f.logo;
  return f.favicon ?? f.mark ?? f.logo;
}

/** Lo que el navegador necesita de la marca (GET /api/brand): datos públicos. */
export function brandPublic(b: Brand) {
  const url = (slot: BrandSlot) => (brandFile(b, slot) ? slotUrl(b, slot) : null);
  return { name: b.name, logo: url("logo"), mark: url("mark"), favicon: url("favicon") };
}

/**
 * Pone la marca en el `index.html` compilado: nombre y logos como `<meta>` (las apps los leen al cargar, sin pedir
 * nada ni scripts en línea, que la CSP no admite), variables de color en un `<style>` y favicon. Sin marca propia
 * solo se agrega el nombre.
 */
export function applyBrandToHtml(html: string, b: Brand): string {
  const meta = [`<meta name="brand-name" content="${escapeAttr(b.name)}" />`];
  const p = brandPublic(b);
  if (p.logo) meta.push(`<meta name="brand-logo" content="${escapeAttr(p.logo)}" />`);
  if (p.mark) meta.push(`<meta name="brand-mark" content="${escapeAttr(p.mark)}" />`);
  if (b.css) meta.push(`<style id="brand-vars">${b.css}</style>`);
  let out = html;
  if (b.custom) out = out.replace(/<title>HablaHora<\/title>/, `<title>${escapeAttr(b.name)}</title>`);
  const fav = brandFile(b, "favicon");
  if (fav) {
    const link = `<link rel="icon" type="${fav.type}" href="${escapeAttr(slotUrl(b, "favicon"))}" />`;
    out = out.replace(/<link rel="icon"[^>]*>/, link);
  }
  return out.includes("</head>") ? out.replace("</head>", `    ${meta.join("\n    ")}\n  </head>`) : out;
}
