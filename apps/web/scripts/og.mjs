// Genera la imagen de vista previa del sitio (public/og.png, 1200x630) a partir de og.html con las fuentes
// y los colores de la marca. Solo texto de ejemplo, sin datos reales. Uso: npm run og -w @hablahora/web
import { chromium } from "@playwright/test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "../../..");
const fuente = (ruta) => pathToFileURL(join(raiz, "node_modules", ruta)).href;

const html = readFileSync(join(aqui, "og.html"), "utf8")
  .replace("{{BRICOLAGE}}", fuente("@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2"))
  .replace("{{FIGTREE500}}", fuente("@fontsource/figtree/files/figtree-latin-500-normal.woff2"))
  .replace("{{FIGTREE600}}", fuente("@fontsource/figtree/files/figtree-latin-600-normal.woff2"));

const tmp = join(mkdtempSync(join(tmpdir(), "og-")), "og.html");
writeFileSync(tmp, html);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(tmp).href);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: join(aqui, "../public/og.png") });
await browser.close();
console.log("public/og.png generada");
