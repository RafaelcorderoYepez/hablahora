import { expect, test } from "@playwright/test";
import { CHAT, CONSOLE, nextWednesday, signIn, signInPlatform, USERS } from "./support.js";

// Recorridos completos con datos de prueba y el LLM simulado (solo en local y CI).

test("el equipo crea una reserva desde la agenda y queda en su columna", async ({ page }) => {
  await signIn(page, USERS.valeria);
  const date = nextWednesday();
  await page.goto(`${CONSOLE}/agenda?date=${date}`);
  await page.getByRole("button", { name: "Nueva reserva" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Estilista").selectOption({ label: "Valeria" });
  await panel.getByRole("button", { name: "10:00", exact: true }).click();
  await panel.getByRole("button", { name: "Cliente nuevo" }).click();
  await panel.getByLabel("Nombre").fill("Lucía Prueba");
  await panel.getByLabel("Teléfono").fill("9 5555 0199");
  await panel.getByRole("button", { name: "Guardar reserva" }).click();
  await expect(page.getByText("Reserva creada.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Lucía Prueba/ })).toBeVisible();
});

test("el cliente pide una persona, el equipo responde desde la consola y el cliente lo ve en su chat", async ({ browser }) => {
  const customer = await browser.newPage();
  await customer.goto(`${CHAT}/salon-aurora`);
  await expect(customer.getByRole("heading", { name: "Salón Aurora" })).toBeVisible();
  await customer.getByRole("textbox").fill("Quiero hablar con una persona");
  await customer.getByRole("button", { name: /enviar/i }).click();
  await expect(customer.getByText("Te comunico con una persona del equipo.")).toBeVisible();
  await expect(customer.getByText(/Una persona del equipo seguirá esta conversación/)).toBeVisible();

  const team = await browser.newPage();
  await signIn(team, USERS.camila);
  await team.getByRole("link", { name: /Conversaciones/ }).click();
  await team.getByRole("tab", { name: /Esperan al equipo/ }).click();
  await team.getByRole("link", { name: /Te comunico con una persona del equipo/ }).first().click();
  await team.getByLabel("Tu respuesta").fill("Hola, soy Camila del Salón Aurora.");
  await team.getByRole("button", { name: "Enviar" }).click();
  await expect(team.getByText("Respuesta enviada.")).toBeVisible();

  // el chat consulta cada 5 s mientras el equipo atiende
  await expect(customer.getByText("Hola, soy Camila del Salón Aurora.")).toBeVisible({ timeout: 15_000 });
});

test("el negocio tiñe el fondo de su chat y le pone textura desde la consola", async ({ page, browser }) => {
  await signIn(page, USERS.valeria);
  await page.goto(`${CONSOLE}/chat-web`);
  await page.getByRole("switch", { name: "Fondo teñido" }).click();
  await page.getByRole("radio", { name: "Cuadrícula" }).check();
  await page.getByRole("button", { name: "Guardar" }).last().click();
  await expect(page.getByText("Guardado").first()).toBeVisible();

  // jsdom no aplica estilos: esto comprueba el CSS real, con la CSP de producción
  const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
  await customer.goto(`${CHAT}/salon-aurora`);
  const shell = customer.getByRole("main");
  await expect(shell).toHaveAttribute("data-texture", "grid");
  const style = await shell.evaluate((el) => {
    const s = getComputedStyle(el);
    return { color: s.backgroundColor, image: s.backgroundImage };
  });
  expect(style.color).not.toBe("rgb(243, 246, 245)"); // ya no es el fondo neutro
  expect(style.image).toContain("linear-gradient");
});

test("una persona que atiende en dos sitios no se puede reservar a la misma hora en ambos", async ({ page }) => {
  await signIn(page, USERS.valeria);
  const date = nextWednesday();
  await page.goto(`${CONSOLE}/agenda?date=${date}`);

  // en Aurora Norte, Valeria a las 15:00
  await page.getByRole("button", { name: "Nueva reserva" }).click();
  let panel = page.getByRole("dialog");
  await panel.getByLabel("Sitio").selectOption({ label: "Aurora Norte" });
  await panel.getByLabel("Estilista").selectOption({ label: "Valeria" });
  await panel.getByRole("button", { name: "15:00", exact: true }).click();
  await panel.getByRole("button", { name: "Cliente nuevo" }).click();
  await panel.getByLabel("Nombre").fill("Inés Norte");
  await panel.getByLabel("Teléfono").fill("9 5555 0288");
  await panel.getByRole("button", { name: "Guardar reserva" }).click();
  await expect(page.getByText("Reserva creada.")).toBeVisible();
  // la agenda es de toda la empresa: la reserva aparece con su sitio
  await expect(page.getByRole("button", { name: /Inés Norte/ })).toContainText("Aurora Norte");

  // en Providencia, esa hora de Valeria ya no está libre
  await page.getByRole("button", { name: "Nueva reserva" }).click();
  panel = page.getByRole("dialog");
  await panel.getByLabel("Sitio").selectOption({ label: "Providencia" });
  await panel.getByLabel("Servicio").selectOption({ label: "Corte de mujer · 60 min" });
  await panel.getByLabel("Estilista").selectOption({ label: "Valeria" });
  await expect(panel.getByRole("button", { name: "14:00", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "15:00", exact: true })).toHaveCount(0);
  await page.screenshot({ path: process.env.E2E_SCREENSHOT ?? "test-results/agenda-multisitio.png", fullPage: true });
});

test("la plataforma crea un rubro nuevo y da de alta un negocio con él", async ({ page }) => {
  await signInPlatform(page, USERS.admin);
  await page.goto(`${CONSOLE}/plataforma/rubros`);
  await page.getByRole("button", { name: "Nuevo rubro" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Clave").fill("veterinaria");
  await form.getByLabel("Nombre en español").fill("Veterinaria");
  await form.getByLabel("Nombre en inglés", { exact: true }).first().fill("Veterinary");
  await form.getByLabel("Singular (es)").fill("Veterinario");
  await form.getByLabel("Plural (es)").fill("Veterinarios");
  await form.getByLabel("Singular (en)").fill("Vet");
  await form.getByLabel("Plural (en)").fill("Vets");
  // horario: lunes a viernes de 9 a 18 (los valores por defecto), y un servicio con precio
  await expect(form.getByLabel("Lunes")).toBeChecked();
  await expect(form.getByLabel("Sábado")).not.toBeChecked();
  await form.getByLabel("Abre").fill("09:00");
  await form.getByLabel("Cierra").fill("18:00");
  await form.getByRole("button", { name: "Agregar servicio" }).click();
  await form.getByLabel("Nombre", { exact: true }).fill("Consulta veterinaria");
  await form.getByLabel("Nombre en inglés", { exact: true }).nth(1).fill("Veterinary visit");
  await form.getByLabel("Duración (min)").fill("30");
  await form.getByLabel("Precio en pesos (CLP)").fill("20000");
  await form.getByLabel("Precio en dólares (USD)").fill("25");
  await form.getByRole("button", { name: "Guardar", exact: true }).click();
  await expect(page.getByText("Rubro guardado.")).toBeVisible();
  await expect(page.getByText("Veterinaria", { exact: true }).first()).toBeVisible();

  await page.goto(`${CONSOLE}/plataforma/negocios`);
  await page.getByRole("button", { name: "Nuevo negocio" }).click();
  const create = page.getByRole("dialog");
  await create.getByLabel("Nombre del negocio").fill("Clínica Patitas");
  await create.getByLabel("Rubro").selectOption({ label: "Veterinaria" });
  await create.getByLabel("Nombre del dueño").fill("Dra. Paula Vet");
  await create.getByLabel("Correo del dueño").fill("paula@patitas.test");
  await create.getByRole("button", { name: "Dar de alta" }).click();
  await expect(page.getByText(/Negocio creado/)).toBeVisible();
  const row = page.getByRole("button", { name: /Clínica Patitas/ });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.getByRole("dialog").getByText("Veterinaria", { exact: true })).toBeVisible();
});

test("un restaurante: el dueño ve sus mesas, reserva para 4 desde la agenda y un cliente reserva para 4 por el chat", async ({ page, browser }) => {
  await signIn(page, USERS.marco);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: "Mesas" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Equipo" })).toHaveCount(0);

  await nav.getByRole("link", { name: "Mesas" }).click();
  for (const [mesa, cap] of [["Mesa 1", "1–2 personas"], ["Mesa 3", "2–4 personas"], ["Mesa 5", "4–6 personas"]]) {
    await expect(page.getByRole("listitem").filter({ hasText: mesa }).filter({ hasText: cap })).toBeVisible();
  }

  // desde la agenda: cena para 4 a las 20:00
  const date = nextWednesday();
  await page.goto(`${CONSOLE}/agenda?date=${date}`);
  await page.getByRole("button", { name: "Nueva reserva" }).click();
  const panel = page.getByRole("dialog");
  await panel.getByLabel("Servicio").selectOption({ label: "Mesa cena · 120 min" });
  await panel.getByLabel("Personas").fill("4");
  await panel.getByRole("button", { name: "20:00", exact: true }).click();
  await panel.getByRole("button", { name: "Cliente nuevo" }).click();
  await panel.getByLabel("Nombre").fill("Familia Rojas");
  await panel.getByLabel("Teléfono").fill("9 5555 0166");
  await panel.getByRole("button", { name: "Guardar reserva" }).click();
  await expect(page.getByText("Reserva creada.")).toBeVisible();
  const booking = page.getByRole("button", { name: /Familia Rojas/ });
  await expect(booking).toContainText("4 pers.");
  // la columna es la de una mesa donde caben 4 (Mesa 3, 4 o 5)
  const column = page.locator("[data-drop-staff]").filter({ has: booking });
  await expect(column.locator("xpath=..")).toContainText(/Mesa [345]/);

  // el cliente, por el chat público
  const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
  await customer.goto(`${CHAT}/trattoria-e2e`);
  await expect(customer.getByRole("heading", { name: "Trattoria E2E" })).toBeVisible();
  await customer.getByRole("textbox").fill(`Quiero una mesa para 4 personas el ${date}`);
  await customer.getByRole("button", { name: /enviar/i }).click();
  await expect(customer.getByText("Listo, tu mesa para 4 quedó confirmada.")).toBeVisible({ timeout: 15_000 });

  // y la reserva del cliente aparece en la agenda del restaurante
  await page.reload();
  const chatBooking = page.getByRole("button", { name: /Cliente Mesa/ });
  await expect(chatBooking).toBeVisible();
  await expect(chatBooking).toContainText("4 pers.");
});
