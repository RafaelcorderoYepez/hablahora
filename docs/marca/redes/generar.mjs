// Genera los PNG (1080×1350) de las publicaciones de Instagram a partir de publicaciones.html.
// Uso, desde la raíz del repositorio:  node docs/marca/redes/generar.mjs
// Solo usa lo que ya está instalado (Playwright y @fontsource).
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const aqui = dirname(fileURLToPath(import.meta.url));
const salida = join(aqui, "png");
mkdirSync(salida, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
await page.goto(pathToFileURL(join(aqui, "publicaciones.html")).href);
await page.evaluate(async () => {
  await document.fonts.ready;
  await Promise.all([...document.images].map((img) => img.decode()));
});
for (const pieza of await page.locator(".post").all()) {
  const id = await pieza.getAttribute("id");
  // una pieza cuyo contenido no cabe se vería cortada: mejor fallar
  if (await pieza.evaluate((e) => [e, e.querySelector(".body")].some((n) => n.scrollHeight > n.clientHeight + 1))) throw new Error(`${id}: el contenido no cabe`);
  await pieza.screenshot({ path: join(salida, `${id}.png`) });
  console.log(`png/${id}.png`);
}
// portada de la página de Facebook
await page.setViewportSize({ width: 1640, height: 624 });
await page.goto(pathToFileURL(join(aqui, "portada-facebook.html")).href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(salida, "portada-facebook.png") });
console.log("png/portada-facebook.png");
await browser.close();
