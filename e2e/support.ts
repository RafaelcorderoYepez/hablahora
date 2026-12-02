import { expect, type Page } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 4319);
export const CONSOLE = process.env.E2E_CONSOLE_URL ?? `http://app.localhost:${port}`;
export const CHAT = process.env.E2E_CHAT_URL ?? `http://chat.localhost:${port}`;

export const USERS = {
  valeria: { email: process.env.E2E_EMAIL ?? "valeria@salon-aurora.test", password: process.env.E2E_PASSWORD ?? "aurora-dev-2026" },
  admin: { email: "admin@hablahora.test", password: "aurora-dev-2026" },
  marco: { email: "marco@trattoria-e2e.test", password: "aurora-dev-2026" }, // dueño de Trattoria E2E (restaurante)
  elena: { email: "elena@hotel-e2e.test", password: "aurora-dev-2026" }, // dueña de Hotel E2E (alojamiento)
  camila: { email: "camila@salon-aurora.test", password: "aurora-dev-2026" },
};

async function fillLogin(page: Page, who: { email: string; password: string }) {
  await page.goto(`${CONSOLE}/ingresar`);
  await page.getByLabel("Correo").fill(who.email);
  await page.getByLabel("Contraseña").fill(who.password);
  await page.getByRole("button", { name: "Ingresar" }).click();
}

/** Ingresa a la consola y espera el inicio. */
export async function signIn(page: Page, who: { email: string; password: string }) {
  await fillLogin(page, who);
  await expect(page.getByRole("heading", { name: /^Hola,/ })).toBeVisible();
}

/** Ingresa como administrador de la plataforma (sin negocio: cae en la consola de la plataforma). */
export async function signInPlatform(page: Page, who: { email: string; password: string }) {
  await fillLogin(page, who);
  await expect(page).toHaveURL(/\/plataforma/);
}

/** El próximo miércoles (YYYY-MM-DD): Valeria atiende de 9 a 19. */
export function nextWednesday(from = new Date()): string {
  const d = new Date(Date.UTC(from.getFullYear(), from.getMonth(), from.getDate()));
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() !== 3);
  return d.toISOString().slice(0, 10);
}

/** La fecha (YYYY-MM-DD) n días después de otra. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Captura de pantalla completa para la revisión visual: solo si E2E_SHOTS (una carpeta) está definida. */
export async function shot(page: Page, name: string) {
  const dir = process.env.E2E_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

/** Integraciones es un acordeón cerrado: abre la sección (si no lo está) cuyo encabezado empieza con ese nombre. */
export async function openIntegration(page: Page, name: string) {
  const header = page.getByRole("button", { name: new RegExp(`^${name}`) }).first();
  await header.waitFor();
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
}
