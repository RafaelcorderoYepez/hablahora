import { expect, type Page, test } from "@playwright/test";

// El sitio público (apps/web). Estático: corre solo en local y en CI, no contra staging.
const LANDING = `http://127.0.0.1:${Number(process.env.E2E_LANDING_PORT ?? 4176)}`;

const CHAT_API = "https://chat.hablahora.cl/api/chat/hablahora";

// el chat responde: es el caso normal
const chatUp = (page: Page) =>
  page.route(CHAT_API, (route) =>
    route.fulfill({ json: { available: true, name: "Hablahora" }, headers: { "access-control-allow-origin": "*" } }),
  );

test.beforeEach(async ({ page }) => {
  // el chat vive en chat.hablahora.cl: en las pruebas no hay red hacia afuera
  await page.route("https://chat.hablahora.cl/**", (route) => route.abort());
  await chatUp(page);
});

test("la landing abre, se lee y las capturas cargan", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${LANDING}/`);
  await expect(page).toHaveTitle(/HablaHora/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Atiende a tus clientes");
  for (const h of ["Qué hace por tu negocio", "Una consola para tu equipo", "Para qué negocios sirve", "Cómo funciona", "Preguntas frecuentes"]) {
    await expect(page.getByRole("heading", { name: h })).toBeVisible();
  }
  // todas las imágenes (con carga diferida incluida) llegan y tienen texto alternativo
  await page.evaluate(() => document.querySelectorAll("img").forEach((i) => (i.loading = "eager")));
  const images = page.locator("img");
  expect(await images.count()).toBeGreaterThanOrEqual(6);
  await expect.poll(() => images.evaluateAll((list) => list.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  expect(await images.evaluateAll((list) => list.every((i) => (i.getAttribute("alt") ?? "").length > 10))).toBe(true);
  expect(errors).toEqual([]);
});

test("con el chat disponible, los botones de demo llevan al chat y el correo está a la vista", async ({ page }) => {
  const answered = page.waitForResponse(CHAT_API);
  await page.goto(`${LANDING}/`);
  await answered;
  const demo = page.getByRole("link", { name: "Agenda una demo" }).first();
  await expect(demo).toHaveAttribute("href", /^https:\/\/chat\.hablahora\.cl\/[a-z0-9-]+$/);
  await expect(demo).toHaveAttribute("rel", /noopener/);
  await expect(page.locator("[data-chat-off]").first()).toBeHidden();
  const mail = page.getByRole("link", { name: /@hablahora\.cl$/ }).first();
  await expect(mail).toBeVisible();
  await expect(mail).toHaveAttribute("href", /^mailto:[^@]+@hablahora\.cl$/);
});

for (const { path, offline, online } of [
  { path: "/", offline: "Pedir una demo", online: "Agenda una demo" },
  { path: "/en/", offline: "Request a demo", online: "Book a demo" },
]) {
  for (const [caso, answer] of [
    ["responde 503 (servidor suspendido)", { status: 503, body: "Service Suspended" }],
    ["está desactivado", { json: { available: false }, headers: { "access-control-allow-origin": "*" } }],
  ] as const) {
    test(`${path}: si el chat ${caso}, la demo se pide por correo`, async ({ page }) => {
      await page.route(CHAT_API, (route) => route.fulfill(answer));
      await page.goto(`${LANDING}${path}`);
      const links = page.locator("a[data-demo]");
      await expect(links).toHaveCount(4);
      for (const link of await links.all()) {
        await expect(link).toHaveText(offline);
        await expect(link).toHaveAttribute("href", /^mailto:hola@hablahora\.cl\?subject=/);
        await expect(link).not.toHaveAttribute("target", "_blank");
      }
      await expect(page.getByRole("link", { name: online })).toHaveCount(0);
      await expect(page.locator('a[href^="https://chat.hablahora.cl/hablahora"]')).toHaveCount(0);
      for (const el of await page.locator("[data-chat-off]").all()) await expect(el).toBeVisible();
      for (const el of await page.locator("[data-chat-on]").all()) await expect(el).toBeHidden();
    });
  }
}

test("los enlaces de ancla llevan a su sección y las preguntas se abren", async ({ page }) => {
  await page.goto(`${LANDING}/`);
  await page.getByRole("navigation", { name: "Principal" }).getByRole("link", { name: "Canales" }).click();
  await expect(page).toHaveURL(/#canales$/);
  await expect(page.locator("#canales")).toBeInViewport();
  const pregunta = page.locator("details").first();
  await expect(pregunta).not.toHaveAttribute("open", "");
  await pregunta.locator("summary").click();
  await expect(pregunta).toHaveAttribute("open", "");
});

test("en el teléfono, el menú se abre, navega y se cierra con Escape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${LANDING}/`);
  const boton = page.getByRole("button", { name: "Menú" });
  const menu = page.getByRole("navigation", { name: "Menú móvil" });
  await expect(menu).toBeHidden();
  await boton.click();
  await expect(menu).toBeVisible();
  await expect(boton).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await boton.click();
  await menu.getByRole("link", { name: "Rubros" }).click();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(/#rubros$/);
});

test("la página de privacidad se abre desde el pie, explica los datos y enlaza al aviso del chat", async ({ page }) => {
  await page.goto(`${LANDING}/`);
  await page.getByRole("contentinfo").getByRole("link", { name: "Privacidad" }).click();
  await expect(page).toHaveURL(/\/privacidad\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacidad de este sitio");
  for (const h of ["Datos técnicos de la visita", "El botón del chat", "Si nos escribes por correo", "Tus derechos"]) {
    await expect(page.getByRole("heading", { name: h })).toBeVisible();
  }
  await expect(page.getByRole("link", { name: "aviso de privacidad del chat" })).toHaveAttribute("href", "https://chat.hablahora.cl/privacidad");
  await expect(page.getByRole("link", { name: "Volver al inicio" })).toBeVisible();
});

test("la versión en inglés abre, se lee y se puede ir y volver del español", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${LANDING}/`);
  await page.getByRole("banner").getByRole("link", { name: "English" }).first().click();
  await expect(page).toHaveURL(/\/en\/$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page).toHaveTitle(/an assistant that answers your customers/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Answer your customers");
  for (const h of ["What it does for your business", "A console for your team", "Which businesses it fits", "How it works", "Frequently asked questions"]) {
    await expect(page.getByRole("heading", { name: h })).toBeVisible();
  }
  // las alternativas de idioma para los buscadores y la imagen propia en inglés
  await expect(page.locator('link[rel="alternate"][hreflang="es"]')).toHaveAttribute("href", "https://hablahora.cl/");
  await expect(page.locator('link[rel="alternate"][hreflang="en"]')).toHaveAttribute("href", "https://hablahora.cl/en/");
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", "https://hablahora.cl/og-en.png");
  // ninguna sección quedó sin traducir: no hay frases del español de la portada
  const texto = await page.locator("body").innerText();
  for (const es of ["Agenda una demo", "Qué hace por tu negocio", "Preguntas frecuentes", "Escríbenos"]) expect(texto).not.toContain(es);
  // imágenes cargadas y con texto alternativo en inglés
  await page.evaluate(() => document.querySelectorAll("img").forEach((i) => (i.loading = "eager")));
  await expect.poll(() => page.locator("img").evaluateAll((l) => l.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0))).toBe(true);
  // los enlaces de ancla y el demo apuntan bien
  await page.getByRole("banner").getByRole("link", { name: "Channels" }).first().click();
  await expect(page).toHaveURL(/#channels$/);
  await expect(page.getByRole("link", { name: "Book a demo" }).first()).toHaveAttribute("href", /^https:\/\/chat\.hablahora\.cl\/[a-z0-9-]+$/);
  await expect(page.getByRole("link", { name: "hola@hablahora.cl" }).first()).toBeVisible();
  // y se vuelve al español
  await page.getByRole("banner").getByRole("link", { name: "Español" }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  expect(errors).toEqual([]);
});

test("la privacidad en inglés se abre desde el pie, enlaza al aviso del chat en inglés y vuelve al español", async ({ page }) => {
  await page.goto(`${LANDING}/en/`);
  await page.getByRole("contentinfo").getByRole("link", { name: "Privacy" }).click();
  await expect(page).toHaveURL(/\/en\/privacy\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacy of this site");
  for (const h of ["Technical data from your visit", "The chat button", "If you email us", "Your rights"]) {
    await expect(page.getByRole("heading", { name: h })).toBeVisible();
  }
  await expect(page.getByRole("link", { name: "chat privacy notice" })).toHaveAttribute("href", "https://chat.hablahora.cl/privacidad?lang=en");
  await page.getByRole("contentinfo").getByRole("link", { name: "Español" }).click();
  await expect(page).toHaveURL(/\/privacidad\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Privacidad de este sitio");
});

test("no hay scripts ni estilos en línea (la CSP de _headers no los admite)", async ({ page }) => {
  for (const ruta of ["/", "/privacidad/", "/en/", "/en/privacy/"]) {
    await page.goto(`${LANDING}${ruta}`);
    const inline = await page.evaluate(() => ({
      scripts: [...document.scripts].filter((s) => !s.src).length,
      styles: document.querySelectorAll("style:not([data-vite-dev-id]), [style]").length,
    }));
    expect(inline, ruta).toEqual({ scripts: 0, styles: 0 });
  }
});
