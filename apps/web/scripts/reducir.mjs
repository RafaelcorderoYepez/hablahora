// Crea la versión chica (-s.webp, la mitad del ancho) de cada captura de public/capturas, para el `srcset`
// de la landing: un móvil de pantalla normal no necesita la imagen de 1410 px. Lee los .webp ya hechos
// (no necesita el chat ni la consola) y no toca los originales. Uso: npm run reducir -w @hablahora/web
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "capturas");
const originales = readdirSync(DIR).filter((f) => f.endsWith(".webp") && !f.endsWith("-s.webp"));

const browser = await chromium.launch();
const page = await browser.newPage();
for (const f of originales) {
  const b64 = await page.evaluate(
    async (data) => {
      const img = new Image();
      img.src = `data:image/webp;base64,${data}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth / 2);
      c.height = Math.round(img.naturalHeight / 2);
      const ctx = c.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL("image/webp", 0.82).split(",")[1];
    },
    readFileSync(join(DIR, f)).toString("base64"),
  );
  const out = Buffer.from(b64, "base64");
  const nombre = f.replace(/\.webp$/, "-s.webp");
  writeFileSync(join(DIR, nombre), out);
  console.log(`${nombre}  ${(out.length / 1024).toFixed(0)} KB`);
}
await browser.close();
