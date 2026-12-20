// Genera las imágenes de vista previa del sitio (public/og.png en español y public/og-en.png en inglés, 1200x630) a partir
// de og.html con las fuentes y los colores de la marca y un chat de ejemplo sin datos reales. Uso: npm run og -w @hablahora/web
import { chromium } from "@playwright/test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const aqui = dirname(fileURLToPath(import.meta.url));
const raiz = resolve(aqui, "../../..");
const fuente = (ruta) => pathToFileURL(join(raiz, "node_modules", ruta)).href;

const base = readFileSync(join(aqui, "og.html"), "utf8")
  .replace("{{BRICOLAGE}}", fuente("@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2"))
  .replace("{{FIGTREE500}}", fuente("@fontsource/figtree/files/figtree-latin-500-normal.woff2"))
  .replace("{{FIGTREE600}}", fuente("@fontsource/figtree/files/figtree-latin-600-normal.woff2"));

const textos = {
  "og.png": {
    LANG: "es",
    H1: "Atiende a tus clientes y <em>agenda por ti</em>",
    P: "Un asistente por chat para tu negocio: reserva horas, mesas o habitaciones.",
    WHO: "Chat del negocio",
    M1: "Quiero una hora para mañana en la tarde",
    M2: "Tengo 15:00 y 15:30. ¿Cuál te acomoda?",
    M3: "15:30, por favor",
    M4: "Listo: reserva confirmada",
  },
  "og-en.png": {
    LANG: "en",
    H1: "Answer your customers and <em>book for you</em>",
    P: "A chat assistant for your business: it books appointments, tables or rooms.",
    WHO: "Business chat",
    M1: "I'd like an appointment tomorrow afternoon",
    M2: "I have 3:00 pm and 3:30 pm. Which suits you?",
    M3: "3:30 pm, please",
    M4: "Done: booking confirmed",
  },
};

const dir = mkdtempSync(join(tmpdir(), "og-"));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
for (const [archivo, t] of Object.entries(textos)) {
  let html = base;
  for (const [clave, valor] of Object.entries(t)) html = html.replaceAll(`{{${clave}}}`, valor);
  if (html.includes("{{")) throw new Error(`quedó un marcador sin reemplazar en ${archivo}`);
  const tmp = join(dir, "og.html");
  writeFileSync(tmp, html);
  await page.goto(pathToFileURL(tmp).href);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(aqui, "../public", archivo) });
  console.log(`public/${archivo} generada`);
}
await browser.close();
