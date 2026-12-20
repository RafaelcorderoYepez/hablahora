// Genera los PNG del logo (docs/marca/logo/) a partir del ícono vectorial (hablahora-icon.svg) y de las
// fuentes de la marca. Uso, desde la raíz del repositorio:  node docs/marca/generar-logos.mjs
// Solo usa lo que ya está instalado (Playwright y @fontsource). El logotipo con la palabra depende de la
// fuente Bricolage Grotesque; no hay versión vectorial porque habría que convertir el texto a curvas.
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "../..");
const salida = join(aqui, "logo");
mkdirSync(salida, { recursive: true });

const icono = readFileSync(join(aqui, "hablahora-icon.svg"), "utf8");
const svg = (tam) => icono.replace("<svg ", `<svg width="${tam}" height="${tam}" `);
const fuente = pathToFileURL(join(raiz, "node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2")).href;
const base = `<style>@font-face{font-family:B;src:url("${fuente}") format("woff2");font-weight:200 800}*{margin:0}html,body{background:transparent}</style>`;

const browser = await chromium.launch();
async function captura(html, ancho, alto, archivo, escala = 1, transparente = true) {
  const page = await browser.newPage({ viewport: { width: ancho, height: alto }, deviceScaleFactor: escala });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(salida, archivo), omitBackground: transparente });
  await page.close();
  console.log("logo/" + archivo);
}

// ícono cuadrado: con fondo Bruma (recomendado para subir al chat) y transparente
const centrado = (fondo, tam) =>
  `${base}<body style="width:512px;height:512px;background:${fondo};display:flex;align-items:center;justify-content:center"><div>${svg(tam)}</div></body>`;
await captura(centrado("#f3f6f5", 360), 512, 512, "hablahora-icono-fondo.png", 1, false);
await captura(centrado("transparent", 400), 512, 512, "hablahora-icono-transparente.png");

// logotipo (ícono + palabra), transparente, en dos tamaños
const logotipo = `${base}<body style="width:1100px;height:300px;display:flex;align-items:center;justify-content:center"><div style="display:flex;align-items:center;gap:30px;font-family:B,sans-serif;font-weight:800;font-size:150px;letter-spacing:-0.03em;line-height:1;color:#13282b">${svg(160)}<span>habla<span style="color:#0b6b6b">hora</span></span></div></body>`;
await captura(logotipo, 1100, 300, "hablahora-logotipo.png");
await captura(logotipo, 1100, 300, "hablahora-logotipo@2x.png", 2);
await browser.close();
