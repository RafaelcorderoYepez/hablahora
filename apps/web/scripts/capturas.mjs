// Genera las capturas de la landing (public/capturas/*.webp) desde el chat y la consola locales.
//
// IMPORTANTE: crea reservas y conversaciones de mentira. Córrelo SOLO contra una base aislada con el
// Salón Aurora recién sembrado (nunca la base de desarrollo del día a día) y con datos ficticios:
//   1. createdb hablahora_capturas; migrar y sembrar con DATABASE_ADMIN_URL apuntando a ella.
//   2. levantar `npm run dev` con DATABASE_URL, DATABASE_ADMIN_URL y AUTH_DATABASE_URL de esa base.
//   3. npm run capturas -w @hablahora/web -- --confirmo-base-aislada [--solo=chat|consola]
// No toma nada de clientes reales ni de otros negocios: los nombres son inventados, los teléfonos son
// de la serie +56 9 5555 xxxx y los correos son @example.com.
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (!args.includes("--confirmo-base-aislada")) {
  console.error("Este script crea datos de mentira. Lee el encabezado y agrega --confirmo-base-aislada si usas la base aislada.");
  process.exit(1);
}
const solo = args.find((a) => a.startsWith("--solo="))?.slice(7);
const paso = args.find((a) => a.startsWith("--paso="))?.slice(7); // agenda | bandeja | traza (dentro de la consola)

const CHAT = process.env.CAPTURAS_CHAT ?? "http://localhost:5173/salon-aurora";
const CONSOLA = process.env.CAPTURAS_CONSOLA ?? "http://localhost:5174";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "capturas");
const DEBUG = process.env.CAPTURAS_DEBUG; // carpeta para ver cada paso del chat
mkdirSync(OUT, { recursive: true });
if (DEBUG) mkdirSync(DEBUG, { recursive: true });

// Semana de las capturas de la agenda (lunes) y el día que se muestra en la vista por día.
const SEMANA = process.env.CAPTURAS_SEMANA ?? "2027-01-04";
const DIA = "2027-01-08"; // viernes: es el día en que atienden las tres personas del equipo
const SALON = { corte: "a0a0a0a0-0000-4000-8000-000000000201", hombre: "a0a0a0a0-0000-4000-8000-000000000202", color: "a0a0a0a0-0000-4000-8000-000000000203", peinado: "a0a0a0a0-0000-4000-8000-000000000204", manicure: "a0a0a0a0-0000-4000-8000-000000000205" };
const EQUIPO = { valeria: "a0a0a0a0-0000-4000-8000-000000000101", camila: "a0a0a0a0-0000-4000-8000-000000000102", diego: "a0a0a0a0-0000-4000-8000-000000000103" };

const addDays = (d, n) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

// [día de la semana (0 = lunes), hora, servicio, quién atiende, cliente]
const RESERVAS = [
  [1, "10:00", SALON.corte, EQUIPO.valeria, "Camila Rojas"],
  [1, "11:30", SALON.color, EQUIPO.valeria, "Francisca Soto"],
  [1, "16:00", SALON.corte, EQUIPO.valeria, "Javiera Muñoz"],
  [2, "10:00", SALON.corte, EQUIPO.valeria, "Paula Vidal"],
  [2, "12:00", SALON.peinado, EQUIPO.valeria, "Antonia Reyes"],
  [2, "16:30", SALON.corte, EQUIPO.valeria, "Carolina Pizarro"],
  [3, "10:00", SALON.color, EQUIPO.valeria, "Valentina Araya"],
  [3, "15:00", SALON.corte, EQUIPO.valeria, "Constanza Silva"],
  [4, "11:00", SALON.corte, EQUIPO.valeria, "Isidora Bravo"],
  [4, "14:00", SALON.peinado, EQUIPO.valeria, "Fernanda Díaz"],
  [4, "17:00", SALON.corte, EQUIPO.valeria, "Ignacia Parra"],
  [5, "10:00", SALON.corte, EQUIPO.valeria, "Martina Núñez"],
  [5, "11:30", SALON.peinado, EQUIPO.valeria, "Trinidad Rojas"],
  // el viernes de la vista por día: las tres personas del equipo (Camila de 9 a 15, Diego de 12 a 19)
  [4, "10:30", SALON.manicure, EQUIPO.camila, "Sofía Lagos"],
  [4, "12:15", SALON.manicure, EQUIPO.camila, "Emilia Contreras"],
  [4, "13:15", SALON.corte, EQUIPO.camila, "Renata Gómez"],
  [4, "12:30", SALON.hombre, EQUIPO.diego, "Tomás Herrera"],
  [4, "14:00", SALON.hombre, EQUIPO.diego, "Matías Soto"],
  [4, "16:00", SALON.hombre, EQUIPO.diego, "Benjamín Pérez"],
];

async function webp(browser, png, calidad = 0.82) {
  const p = await browser.newPage();
  const b64 = await p.evaluate(
    async ([data, q]) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      return c.toDataURL("image/webp", q).split(",")[1];
    },
    [png.toString("base64"), calidad],
  );
  await p.close();
  return Buffer.from(b64, "base64");
}

async function guardar(browser, page, nombre, opts = {}) {
  const png = await page.screenshot({ type: "png", ...opts });
  const out = await webp(browser, png);
  writeFileSync(join(OUT, `${nombre}.webp`), out);
  console.log(`  ${nombre}.webp  ${(out.length / 1024).toFixed(0)} KB`);
}

// ---------- chat ----------

async function decir(page, texto, paso) {
  const aviso = page.locator("[role=status].rounded-full"); // el indicador de "escribiendo" (hay otro aviso fijo)
  await page.getByRole("textbox", { name: "Escribe tu mensaje" }).fill(texto);
  await page.getByRole("button", { name: "Enviar" }).click();
  await aviso.waitFor({ state: "visible", timeout: 20_000 }).catch(() => {});
  await aviso.waitFor({ state: "hidden", timeout: 240_000 });
  await page.waitForTimeout(600);
  if (DEBUG) await page.screenshot({ path: join(DEBUG, `${paso}.png`) });
}

async function abrirChat(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: "es-CL", timezoneId: "America/Santiago", colorScheme: "light" });
  const page = await ctx.newPage();
  await page.goto(CHAT);
  await page.getByRole("button", { name: "es", exact: true }).click().catch(() => {});
  return { ctx, page };
}

async function chat(browser) {
  console.log("Chat: reserva");
  {
    const { ctx, page } = await abrirChat(browser);
    await decir(page, "Hola, quiero un corte de pelo para el próximo miércoles en la tarde", "c1-1");
    await decir(page, "Corte de mujer, es para mí. ¿Qué horarios tienen?", "c1-2");
    await decir(page, "Me sirve a las 16:00, con quien esté disponible", "c1-3");
    await decir(page, "Me llamo Camila Rojas, mi teléfono es +56 9 5555 0199 y mi correo es camila.rojas@example.com", "c1-4");
    await decir(page, "Sí, confírmala por favor", "c1-5");
    await guardar(browser, page, "chat-reserva");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400);
    await guardar(browser, page, "chat-reserva-oscuro");
    await ctx.close();
  }
  console.log("Chat: paso a una persona");
  {
    const { ctx, page } = await abrirChat(browser);
    await decir(page, "Hola, tengo una duda con un color que me hice la semana pasada, prefiero hablar con una persona por favor", "c2-1");
    await guardar(browser, page, "chat-movil");
    await ctx.close();
  }
}

// ---------- consola ----------

// Recorte del contenido de la consola (sin el menú lateral), siempre en proporción 4:3.
async function guardarConsola(browser, page, nombre, proporcion = 0.75) {
  const box = await page.getByRole("main").boundingBox();
  const width = Math.floor(box.width);
  await guardar(browser, page, nombre, { clip: { x: box.x, y: Math.max(box.y, 64), width, height: Math.round(width * proporcion) } });
}

async function entrar(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 900 }, deviceScaleFactor: 1.5, locale: "es-CL", timezoneId: "America/Santiago", colorScheme: "light" });
  const page = await ctx.newPage();
  await page.goto(`${CONSOLA}/ingresar`);
  await page.locator("input[type=email]").fill("valeria@salon-aurora.test");
  await page.locator("input[type=password]").fill("aurora-dev-2026");
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => !u.pathname.startsWith("/ingresar"), { timeout: 30_000 });
  return { ctx, page };
}

async function reservas(page) {
  console.log("Consola: reservas de mentira");
  await page.goto(`${CONSOLA}/agenda`);
  let ok = 0;
  for (const [n, [dia, hora, serviceId, staffId, nombre]] of RESERVAS.entries()) {
    const res = await page.evaluate(
      async (body) => {
        const r = await fetch("/api/merchant/bookings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { ok: r.ok, status: r.status, text: r.ok ? "" : (await r.text()).slice(0, 160) };
      },
      {
        serviceId,
        date: addDays(SEMANA, dia),
        time: hora,
        staffId,
        outsideHours: false,
        notes: null,
        customer: { name: nombre, phone: `+5695555${String(100 + n).padStart(4, "0")}`, email: `${nombre.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ /g, ".")}@example.com` },
      },
    );
    if (res.ok) ok++;
    else console.log(`  no se pudo (${nombre} ${hora}): ${res.status} ${res.text}`);
  }
  console.log(`  ${ok} de ${RESERVAS.length} creadas`);
}

async function consola(browser) {
  const { ctx, page } = await entrar(browser);
  if (!paso) await reservas(page);

  if (!paso || paso === "agenda") {
  console.log("Consola: agenda");
  await page.goto(`${CONSOLA}/agenda?date=${SEMANA}&view=week`);
  await page.getByRole("tab", { name: "Valeria" }).waitFor();
  await page.waitForTimeout(800);
  await guardarConsola(browser, page, "agenda-semana");

  await page.goto(`${CONSOLA}/agenda?date=${DIA}&view=day`);
  await page.getByText("Diego", { exact: true }).filter({ visible: true }).first().waitFor();
  await page.waitForTimeout(800);
  await guardarConsola(browser, page, "agenda-dia");
  }

  if (!paso || paso === "bandeja") {
  console.log("Consola: conversaciones");
  await page.goto(`${CONSOLA}/conversaciones`);
  await page.getByText("Espera al equipo").first().waitFor({ timeout: 30_000 });
  await page.getByText("Espera al equipo").first().click();
  await page.getByLabel("Tu respuesta").waitFor();
  await page.getByLabel("Tu respuesta").fill("Hola, soy Valeria del Salón Aurora. Cuéntame qué pasó con el color y lo vemos hoy mismo.");
  await page.getByRole("button", { name: "Enviar", exact: true }).click();
  await page.getByText("Respuesta enviada.").waitFor({ timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(6000); // que se vaya el aviso
  await guardarConsola(browser, page, "bandeja");
  }

  if (!paso || paso === "traza") {
  await page.goto(`${CONSOLA}/conversaciones`);
  // la conversación de la reserva: la que no espera al equipo (ojo: el menú también tiene un enlace "Reservas")
  const filas = page.getByRole("main").getByRole("link").filter({ hasNotText: "Espera al equipo" });
  await filas.first().click();
  await page.getByRole("button", { name: "Ver traza" }).click();
  await page.getByText("Herramienta").first().waitFor({ timeout: 15_000 });
  await page.getByText("Herramienta").first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await guardarConsola(browser, page, "traza");
  }
  await ctx.close();
}

const browser = await chromium.launch();
try {
  if (!solo || solo === "chat") await chat(browser);
  if (!solo || solo === "consola") await consola(browser);
} finally {
  await browser.close();
}
console.log("Listo:", OUT);
