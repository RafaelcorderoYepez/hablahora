import { expect, test } from "@playwright/test";

// El sitio público (apps/web). Estático: corre solo en local y en CI, no contra staging.
const LANDING = `http://127.0.0.1:${Number(process.env.E2E_LANDING_PORT ?? 4176)}`;

test.beforeEach(async ({ page }) => {
  // el botón del chat viene de chat.hablahora.cl: en las pruebas no hay red hacia afuera
  await page.route("https://chat.hablahora.cl/**", (route) => route.abort());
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

test("las demos y el correo están a la vista aunque el chat no cargue", async ({ page }) => {
  await page.goto(`${LANDING}/`);
  const demo = page.getByRole("link", { name: "Agenda una demo" }).first();
  await expect(demo).toHaveAttribute("href", /^https:\/\/chat\.hablahora\.cl\/[a-z0-9-]+$/);
  await expect(demo).toHaveAttribute("rel", /noopener/);
  const mail = page.getByRole("link", { name: /@hablahora\.cl$/ }).first();
  await expect(mail).toBeVisible();
  await expect(mail).toHaveAttribute("href", /^mailto:[^@]+@hablahora\.cl$/);
});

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

test("no hay scripts ni estilos en línea (la CSP de _headers no los admite)", async ({ page }) => {
  for (const ruta of ["/", "/privacidad/"]) {
    await page.goto(`${LANDING}${ruta}`);
    const inline = await page.evaluate(() => ({
      scripts: [...document.scripts].filter((s) => !s.src).length,
      styles: document.querySelectorAll("style:not([data-vite-dev-id]), [style]").length,
    }));
    expect(inline, ruta).toEqual({ scripts: 0, styles: 0 });
  }
});
