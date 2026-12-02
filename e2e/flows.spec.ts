import pg from "pg";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { addDays, CHAT, CONSOLE, nextWednesday, openIntegration, shot, signIn, signInPlatform, USERS } from "./support.js";

// Recorridos completos con datos de prueba y el LLM simulado (solo en local y CI).

test("Integraciones está en el menú: el e2e siempre trae Google Calendar configurado (con un Google falso)", async ({ page }) => {
  await signIn(page, USERS.valeria);
  await page.getByRole("link", { name: "Agenda" }).waitFor();
  const { configured } = await page.evaluate(async () => (await fetch("/api/merchant/integrations/google/status")).json());
  expect(configured).toBe(true);
  await expect(page.getByRole("navigation").getByRole("link", { name: "Integraciones" })).toBeVisible();
  await page.goto(`${CONSOLE}/integraciones`);
  await expect(page.getByRole("heading", { name: "Integraciones", level: 1 })).toBeVisible();
  // el acordeón empieza cerrado, con el estado en el encabezado; al abrirlo ofrece conectar (la página "no configurada" la cubren los tests de la consola)
  await expect(page.getByRole("button", { name: /^Google Calendar · Sin conectar/ })).toHaveAttribute("aria-expanded", "false");
  await openIntegration(page, "Google Calendar");
  await expect(page.getByRole("button", { name: "Conectar con Google" })).toBeVisible();
});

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

test("el rubro oculta Métricas del menú: el dueño no la ve y su dirección lleva al inicio", async ({ page, browser }) => {
  // la plataforma marca "Métricas" como oculta en el rubro Restaurante
  const setHidden = async (hide: boolean) => {
    await page.goto(`${CONSOLE}/plataforma/rubros`);
    await page.getByRole("listitem").filter({ hasText: "restaurante" }).getByRole("button", { name: "Editar" }).click();
    const form = page.getByRole("dialog");
    const metrics = form.getByRole("group", { name: "Páginas que se ocultan en el menú" }).getByLabel("Métricas");
    await (hide ? metrics.check() : metrics.uncheck());
    await form.getByRole("button", { name: "Guardar", exact: true }).click();
    await expect(page.getByText("Rubro guardado.")).toBeVisible();
  };
  await signInPlatform(page, USERS.admin);
  await setHidden(true);
  try {
    // el dueño de un restaurante: el menú no la trae y por la dirección va al inicio; Horario sigue
    const owner = await browser.newPage();
    await signIn(owner, USERS.marco);
    const nav = owner.getByRole("navigation");
    await expect(nav.getByRole("link", { name: "Horario" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Métricas" })).toHaveCount(0);
    await owner.goto(`${CONSOLE}/metricas`);
    await expect(owner.getByRole("heading", { name: /^Hola,/ })).toBeVisible();
    await expect(owner).not.toHaveURL(/\/metricas/);
    // otro rubro no cambia: el salón sigue con su menú completo
    const salon = await browser.newPage();
    await signIn(salon, USERS.valeria);
    await expect(salon.getByRole("navigation").getByRole("link", { name: "Métricas" })).toBeVisible();
  } finally {
    await setHidden(false);
  }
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

test("pedidos: el restaurante ve Pedidos y Menú y arma su carta; el salón no los tiene", async ({ page, browser }) => {
  await signIn(page, USERS.marco);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("link", { name: /^Pedidos/ })).toBeVisible();
  await nav.getByRole("link", { name: "Menú" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Menú" })).toBeVisible();

  await page.getByRole("button", { name: "Nueva categoría" }).click();
  const category = page.getByRole("dialog");
  await category.getByLabel("Nombre", { exact: true }).fill("Postres E2E");
  await category.getByRole("button", { name: "Guardar", exact: true }).click();
  const section = page.getByRole("region", { name: /Postres E2E/ });
  await expect(section).toBeVisible();

  await section.getByRole("button", { name: "Agregar producto" }).click();
  const item = page.getByRole("dialog");
  await item.getByLabel("Nombre", { exact: true }).fill("Tiramisú");
  await item.getByLabel("Precio", { exact: true }).fill("4.500");
  await item.getByRole("button", { name: "Guardar", exact: true }).click();
  await expect(item.getByRole("heading", { name: "Grupos de opciones" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(section.getByText("Tiramisú")).toBeVisible();
  await expect(section.getByText("$4.500")).toBeVisible();

  // el tablero abre vacío
  await nav.getByRole("link", { name: /^Pedidos/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Pedidos" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Recibiendo pedidos" })).toBeVisible();

  // otro rubro no cambia: el salón no trae el módulo
  const salon = await browser.newPage();
  await signIn(salon, USERS.valeria);
  await expect(salon.getByRole("navigation").getByRole("link", { name: /^Pedidos/ })).toHaveCount(0);
});

// Pedidos de punta a punta: el dueño activa los pedidos, un cliente pide por el chat (el LLM simulado cotiza y confirma con
// las herramientas) y el dueño mueve los pedidos por el tablero. Comparten el restaurante sembrado y sus ajustes, así que van en orden.
test.describe.serial("pedidos de punta a punta", () => {
  const PICKUP = "pedido e2e";
  const DINE_IN = "pedido e2e mesa";
  const DELIVERY = "pedido e2e delivery";

  /** El cliente escribe la frase, ve el resumen, responde "sí" y devuelve el número del pedido. */
  async function placeOrder(browser: Browser, phrase: string, total: string): Promise<number> {
    const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
    await customer.goto(`${CHAT}/trattoria-e2e`);
    await expect(customer.getByRole("heading", { name: "Trattoria E2E" })).toBeVisible();
    await customer.getByRole("textbox").fill(`Quiero hacer un ${phrase}`);
    await customer.getByRole("button", { name: /enviar/i }).click();
    await expect(customer.getByText(new RegExp(`Resumen: 1 x Margarita E2E.*Total \\${total}`))).toBeVisible({ timeout: 15_000 });
    await customer.getByRole("textbox").fill("Sí");
    await customer.getByRole("button", { name: /enviar/i }).click();
    const done = customer.getByText(/Listo, tu pedido #\d+ quedó confirmado\./);
    await expect(done).toBeVisible({ timeout: 15_000 });
    const number = Number((await done.innerText()).match(/#(\d+)/)![1]);
    await customer.context().close();
    return number;
  }

  /** Abre el tablero fresco (sin esperar el sondeo). */
  async function openBoard(page: Page) {
    await page.goto(`${CONSOLE}/pedidos`);
    await expect(page.getByRole("heading", { level: 1, name: "Pedidos" })).toBeVisible();
  }
  const column = (page: Page, name: string) => page.getByRole("region", { name: new RegExp(`^${name}`) });
  const card = (page: Page, n: number) => page.getByRole("article", { name: `Pedido #${n}` });

  test("el dueño activa los pedidos para retiro, mesa y delivery con envío y deja la carta con opciones", async ({ page }) => {
    await signIn(page, USERS.marco);
    await openBoard(page);

    // la carta sembrada tiene un producto con grupo de opciones
    await page.getByRole("navigation").getByRole("link", { name: "Menú" }).click();
    const pizzas = page.getByRole("region", { name: /Pizzas E2E/ });
    await expect(pizzas.getByText("Margarita E2E")).toBeVisible();
    await expect(pizzas.getByText("1 grupo de opciones")).toBeVisible();

    await openBoard(page);
    await page.getByRole("tab", { name: "Ajustes" }).click();
    const settings = page.getByRole("tabpanel");
    const enabled = settings.getByRole("switch", { name: "Tomar pedidos en este sitio" });
    await enabled.click();
    await expect(enabled).toBeChecked();
    await settings.getByRole("checkbox", { name: "Mesa" }).check();
    await settings.getByRole("checkbox", { name: "Delivery" }).check();
    await settings.getByLabel("Costo de envío").fill("2.000");
    await settings.getByRole("button", { name: "Guardar ajustes" }).click();
    await expect(page.getByText("Guardado.")).toBeVisible();

    // y abre el día
    const accepting = page.getByRole("switch", { name: "Recibiendo pedidos" });
    await accepting.click();
    await expect(page.getByText("Ahora recibes pedidos.")).toBeVisible();
    await expect(accepting).toBeChecked();
  });

  test("retiro: el cliente pide por el chat y el dueño lo lleva de Nuevo a Completado", async ({ page, browser }) => {
    const number = await placeOrder(browser, PICKUP, "$9.000");
    await signIn(page, USERS.marco);
    await openBoard(page);

    await expect(column(page, "Nuevos").getByRole("article", { name: `Pedido #${number}` })).toBeVisible();
    await expect(card(page, number)).toContainText("Retiro");
    await expect(card(page, number)).toContainText("$9.000");

    await card(page, number).getByRole("button", { name: "Preparar" }).click();
    await expect(column(page, "En preparación").getByRole("article", { name: `Pedido #${number}` })).toBeVisible();
    await card(page, number).getByRole("button", { name: "Marcar listo" }).click();
    await expect(column(page, "Listos").getByRole("article", { name: `Pedido #${number}` })).toBeVisible();
    await card(page, number).getByRole("button", { name: "Completar" }).click();
    await expect(card(page, number)).toHaveCount(0);

    // completado: pasa al historial
    await page.getByRole("tab", { name: "Historial" }).click();
    await expect(page.getByRole("tabpanel")).toContainText(`#${number}`);
  });

  test("mesa: el pedido llega con su mesa y el dueño lo cancela con un motivo; delivery: el total incluye el envío", async ({ page, browser }) => {
    const dineIn = await placeOrder(browser, DINE_IN, "$9.000");
    const delivery = await placeOrder(browser, DELIVERY, "$11.000");
    await signIn(page, USERS.marco);
    await openBoard(page);

    await expect(card(page, dineIn)).toContainText("Mesa 3");
    await expect(card(page, delivery)).toContainText("Delivery");
    await expect(card(page, delivery)).toContainText("Av. Siempre Viva 742");
    await expect(card(page, delivery)).toContainText("$11.000");

    await card(page, dineIn).getByRole("button", { name: "Cancelar pedido" }).click();
    const sheet = page.getByRole("dialog");
    // sin motivo no se cancela
    await sheet.getByRole("button", { name: "Cancelar el pedido" }).click();
    await expect(sheet.getByText("Indica el motivo de la cancelación.")).toBeVisible();
    await sheet.getByLabel("Motivo de la cancelación").fill("Se acabó la masa");
    await sheet.getByRole("button", { name: "Cancelar el pedido" }).click();
    await expect(card(page, dineIn)).toHaveCount(0);
    await expect(card(page, delivery)).toBeVisible();

    await page.getByRole("tab", { name: "Historial" }).click();
    await expect(page.getByRole("tabpanel")).toContainText(`#${dineIn}`);

    // se deja el delivery en curso hasta el final para no dejar pedidos abiertos
    await page.getByRole("tab", { name: "Tablero" }).click();
    await card(page, delivery).getByRole("button", { name: "Preparar" }).click();
    await card(page, delivery).getByRole("button", { name: "Marcar listo" }).click();
    await card(page, delivery).getByRole("button", { name: "Completar" }).click();
    await expect(card(page, delivery)).toHaveCount(0);
  });

  test("con 'Recibiendo pedidos' apagado el agente no toma el pedido", async ({ page, browser }) => {
    await signIn(page, USERS.marco);
    await openBoard(page);
    const accepting = page.getByRole("switch", { name: "Recibiendo pedidos" });
    await accepting.click();
    await expect(page.getByText("Pedidos en pausa.")).toBeVisible();

    try {
      const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
      await customer.goto(`${CHAT}/trattoria-e2e`);
      await customer.getByRole("textbox").fill(`Quiero hacer un ${PICKUP}`);
      await customer.getByRole("button", { name: /enviar/i }).click();
      await expect(customer.getByText("No pude cotizar el pedido: orders_not_accepting.")).toBeVisible({ timeout: 15_000 });
      await expect(customer.getByText(/Resumen:/)).toHaveCount(0);
      await customer.context().close();

      // y no quedó ningún pedido nuevo en el tablero
      await openBoard(page);
      await expect(column(page, "Nuevos").getByRole("article")).toHaveCount(0);
    } finally {
      await page.getByRole("switch", { name: "Recibiendo pedidos" }).click();
      await expect(page.getByText("Ahora recibes pedidos.")).toBeVisible();
    }
  });

  test("el salón no ve Pedidos ni Menú", async ({ page }) => {
    await signIn(page, USERS.valeria);
    const nav = page.getByRole("navigation");
    await expect(nav.getByRole("link", { name: /^Pedidos/ })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Menú" })).toHaveCount(0);
  });
});

// Un hotel (alojamiento): los recorridos comparten el mismo hotel sembrado, así que van en orden.
test.describe.serial("un hotel", () => {
  const checkIn = nextWednesday();
  const checkOut = addDays(checkIn, 2);
  const bars = (page: Page, name: RegExp) => page.getByRole("button", { name: new RegExp(`${name.source}.*2 noches`) });
  /** La barra ocupa 2 columnas del calendario. */
  const spansTwoDays = async (bar: Locator) => expect(await bar.evaluate((el) => (el as HTMLElement).style.gridColumn)).toMatch(/\/ span 2$/);
  /** El nombre de la habitación de la fila donde está la barra. */
  const roomOf = async (page: Page, bar: Locator) =>
    (await page.getByRole("row").filter({ has: bar }).getByRole("rowheader").innerText()).split("\n")[0];

  async function searchDoble(page: Page) {
    await page.goto(`${CONSOLE}/agenda`);
    await page.getByRole("button", { name: "Nueva estadía", exact: true }).click();
    const panel = page.getByRole("dialog");
    await panel.getByLabel("Tipo de habitación").selectOption({ label: "Doble" });
    await panel.getByLabel("Entrada", { exact: true }).fill(checkIn);
    await panel.getByLabel("Salida", { exact: true }).fill(checkOut);
    await panel.getByLabel("Huéspedes").fill("2");
    await panel.getByRole("button", { name: "Buscar disponibilidad" }).click();
    return panel;
  }

  test("la plataforma da de alta un hotel con el rubro Hotel (alojamiento)", async ({ page }) => {
    await signInPlatform(page, USERS.admin);
    await page.goto(`${CONSOLE}/plataforma/negocios`);
    await page.getByRole("button", { name: "Nuevo negocio" }).click();
    const create = page.getByRole("dialog");
    await create.getByLabel("Nombre del negocio").fill("Hotel Costanera");
    await create.getByLabel("Rubro").selectOption({ label: "Hotel (alojamiento)" });
    await create.getByLabel("Nombre del dueño").fill("Sofía Costa");
    await create.getByLabel("Correo del dueño").fill("sofia@costanera.test");
    await create.getByRole("button", { name: "Dar de alta" }).click();
    await expect(page.getByText(/Negocio creado/)).toBeVisible();
    const row = page.getByRole("button", { name: /Hotel Costanera/ });
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByRole("dialog").getByText("Hotel (alojamiento)", { exact: true })).toBeVisible();
  });

  test("el dueño ve habitaciones, tipos, calendario, horario y políticas de su hotel", async ({ page }) => {
    await signIn(page, USERS.elena);
    const nav = page.getByRole("navigation");
    for (const name of ["Habitaciones", "Tipos de habitación", "Calendario"]) await expect(nav.getByRole("link", { name })).toBeVisible();
    for (const name of ["Equipo", "Mesas"]) await expect(nav.getByRole("link", { name })).toHaveCount(0);

    await nav.getByRole("link", { name: "Habitaciones" }).click();
    await expect(page.getByRole("heading", { name: "Habitaciones" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("listitem")).toHaveCount(8);
    await shot(page, "1-habitaciones");

    await nav.getByRole("link", { name: "Tipos de habitación" }).click();
    await expect(page.getByText("Familiar", { exact: true })).toBeVisible();
    await shot(page, "2-tipos-de-habitacion");

    await nav.getByRole("link", { name: "Calendario" }).click();
    await expect(page.getByRole("table", { name: "Calendario de habitaciones" }).getByRole("rowheader")).toHaveCount(8);

    // un hotel no tiene horario por día: solo cierres (de la casa o de una habitación)
    await nav.getByRole("link", { name: "Horario" }).click();
    await expect(page.getByRole("heading", { name: "Cierres y vacaciones" })).toBeVisible();
    await expect(page.getByText("Horario semanal")).toHaveCount(0);
    await expect(page.getByLabel("Quién").locator("option")).toHaveCount(9);
    await shot(page, "4-horario");

    await nav.getByRole("link", { name: "Políticas" }).click();
    await expect(page.getByLabel(/Hora de entrada/)).toHaveValue("15:00");
    await expect(page.getByLabel(/Hora de salida/)).toHaveValue("11:00");
    await shot(page, "3-politicas");
  });

  test("el equipo crea una estadía de 2 noches desde el calendario y aparece como una barra de 2 días", async ({ page }) => {
    await signIn(page, USERS.elena);
    const panel = await searchDoble(page);
    // 2 noches de una Doble a 90 dólares la noche
    await expect(panel.getByText(/2 noches · .*90.* por noche · Total .*180/)).toBeVisible();
    await expect(panel.getByRole("radio")).toHaveCount(5); // "la que corresponda" y las 4 dobles
    await panel.getByRole("button", { name: "Cliente nuevo" }).click();
    await panel.getByLabel("Nombre").fill("Huésped Uno");
    await panel.getByLabel("Email").fill("uno@huesped.test");
    await panel.getByRole("button", { name: "Guardar estadía" }).click();
    await expect(page.getByText("Estadía creada.")).toBeVisible();
    const bar = bars(page, /Huésped Uno/);
    await expect(bar).toBeVisible();
    await spansTwoDays(bar);
  });

  test("un cliente reserva por el chat y su estadía cae en otra habitación doble", async ({ page, browser }) => {
    const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
    await customer.goto(`${CHAT}/hotel-e2e`);
    await expect(customer.getByRole("heading", { name: "Hotel E2E" })).toBeVisible();
    await customer.getByRole("textbox").fill(`Quiero una habitación para 2 del ${checkIn} al ${checkOut}`);
    await customer.getByRole("button", { name: /enviar/i }).click();
    await expect(customer.getByText("Listo, tu habitación doble quedó confirmada.")).toBeVisible({ timeout: 15_000 });

    await signIn(page, USERS.elena);
    await page.goto(`${CONSOLE}/agenda`);
    const mine = bars(page, /Huésped Uno/);
    const chat = bars(page, /Cliente Hotel/);
    await expect(chat).toBeVisible();
    await spansTwoDays(chat);
    expect(await roomOf(page, chat)).toMatch(/^Doble/);
    expect(await roomOf(page, chat)).not.toBe(await roomOf(page, mine));
    await shot(page, "5-calendario");
  });

  test("sin habitaciones dobles libres, la búsqueda explica por qué y ofrece otras fechas; al cancelar, se libera", async ({ page }) => {
    await signIn(page, USERS.elena);
    // las otras dos dobles, por la API con la sesión del dueño (fetch desde la página: app.localhost solo lo resuelve el navegador)
    const statuses = await page.evaluate(
      async ([inDate, outDate]) => {
        const services = (await (await fetch("/api/merchant/services")).json()) as { id: string; name: string }[];
        const doble = services.find((s) => s.name === "Doble")!;
        const out: number[] = [];
        for (const name of ["Huésped Tres", "Huésped Cuatro"]) {
          const res = await fetch("/api/merchant/stays", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ serviceId: doble.id, checkIn: inDate, checkOut: outDate, guests: 2, customer: { name, email: `${name.split(" ")[1].toLowerCase()}@huesped.test` } }),
          });
          out.push(res.status);
        }
        return out;
      },
      [checkIn, checkOut],
    );
    expect(statuses).toEqual([201, 201]);

    const panel = await searchDoble(page);
    await expect(panel.getByText("No hay habitaciones libres en esas fechas.")).toBeVisible();
    const alternative = panel.getByRole("button", { name: /→ .*\(2 noches\)/ }).first();
    await expect(alternative).toBeVisible();
    await alternative.click();
    await expect(panel.getByText("Habitaciones libres")).toBeVisible();
    await page.keyboard.press("Escape");

    // cancelar una libera su habitación
    await page.goto(`${CONSOLE}/agenda`);
    const bar = bars(page, /Huésped Uno/);
    await bar.click();
    const detail = page.getByRole("dialog");
    await detail.getByRole("button", { name: "Cancelar reserva" }).click();
    await detail.getByRole("button", { name: "Cancelar reserva" }).click();
    await expect(page.getByText("Reserva cancelada.")).toBeVisible();
    await expect(bar).toHaveCount(0);

    const again = await searchDoble(page);
    await expect(again.getByText("Habitaciones libres")).toBeVisible();
    await expect(again.getByRole("radio")).toHaveCount(2); // "la que corresponda" y la que se liberó
  });
});

test("el dueño agrega un texto en Conocimiento y lo ve como Lista, con su texto", async ({ page }) => {
  await signIn(page, USERS.valeria);
  await page.getByRole("link", { name: "Conocimiento" }).click();
  await expect(page.getByRole("heading", { name: "Conocimiento", level: 1 })).toBeVisible();
  await page.getByRole("tab", { name: "Texto" }).click();
  await page.getByLabel("Título").fill("Estacionamiento del salón");
  await page.locator("#knowledge-note-text").fill("El estacionamiento es gratis la primera hora.");
  await page.getByRole("button", { name: "Agregar texto" }).click();
  await expect(page.getByText("Texto agregado.")).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: "Estacionamiento del salón" });
  await expect(row.getByText("Lista")).toBeVisible();
  await row.getByRole("button", { name: "Ver texto" }).click();
  await expect(page.getByRole("dialog").getByText("El estacionamiento es gratis la primera hora.")).toBeVisible();
});

test("el dueño carga un texto y un enlace, y el cliente recibe respuestas citando la fuente", async ({ browser, page }) => {
  const fixtureUrl = `http://127.0.0.1:${process.env.E2E_FIXTURE_PORT ?? 4320}/politica`;
  await signIn(page, USERS.valeria);
  await page.getByRole("link", { name: "Conocimiento" }).click();

  await page.getByRole("tab", { name: "Texto" }).click();
  await page.getByLabel("Título").fill("Mascotas en el salón");
  await page.locator("#knowledge-note-text").fill("Aceptamos mascotas pequeñas con correa, siempre que sean tranquilas.");
  await page.getByRole("button", { name: "Agregar texto" }).click();
  await expect(page.getByText("Texto agregado.")).toBeVisible();

  await page.getByRole("tab", { name: "Enlace" }).click();
  await page.locator("#knowledge-url").fill(fixtureUrl);
  await page.getByRole("button", { name: "Agregar enlace" }).click();
  await expect(page.getByText("Enlace agregado. Lo estamos leyendo.")).toBeVisible();

  // las dos fuentes quedan listas (el enlace se lee en segundo plano)
  const note = page.getByRole("listitem").filter({ hasText: "Mascotas en el salón" });
  const link = page.getByRole("listitem").filter({ hasText: "Política de cancelación" });
  await expect(note.getByText("Lista")).toBeVisible();
  await expect(link.getByText("Lista")).toBeVisible({ timeout: 20_000 });

  const ask = async (text: string) => {
    const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
    await customer.goto(`${CHAT}/salon-aurora`);
    await customer.getByRole("textbox").fill(text);
    await customer.getByRole("button", { name: /enviar/i }).click();
    return customer;
  };

  const fromLink = await ask("conocimiento e2e ¿cuál es el recargo por cancelación?");
  await expect(fromLink.getByText(/Según Política de cancelación:.*recargo del treinta por ciento/s)).toBeVisible({ timeout: 20_000 });
  const fromNote = await ask("conocimiento e2e ¿aceptan mascotas?");
  await expect(fromNote.getByText(/Según Mascotas en el salón:.*mascotas pequeñas con correa/)).toBeVisible();
  const none = await ask("conocimiento e2e zzxqv");
  await expect(none.getByText("No encontré información sobre eso en las fuentes del negocio.")).toBeVisible();
});

test("el dueño llena la ficha del sitio y una nota de empresa, y el agente los usa en el chat", async ({ page, browser }) => {
  await signIn(page, USERS.valeria);
  await page.goto(`${CONSOLE}/negocio`);
  await expect(page.getByRole("heading", { name: "Ficha del sitio" })).toBeVisible();
  await page.getByLabel(/^Teléfono/).fill("+1 305 555 0142");
  await page.getByLabel(/^Estacionamiento/).fill("Gratis en el edificio, primer sótano");
  await page.getByLabel(/^Sitio web/).fill("aurora.test");
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByText(/empiece con http/)).toBeVisible();
  await page.getByLabel(/^Sitio web/).fill("https://aurora.test");
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByText("Guardado.")).toBeVisible();

  await page.goto(`${CONSOLE}/agente`);
  await expect(page.getByRole("heading", { name: "Para todos los sitios" })).toBeVisible();
  await page.getByLabel("Para todos los sitios (Español)").fill("Aceptamos tarjeta y efectivo en todas las sucursales.");
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByText("Guardado.")).toBeVisible();

  const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
  await customer.goto(`${CHAT}/salon-aurora`);
  await customer.getByRole("textbox").fill("ficha e2e ¿dónde estacionan y cómo pago?");
  await customer.getByRole("button", { name: /enviar/i }).click();
  await expect(
    customer.getByText("Ficha: teléfono +1 305 555 0142; estacionamiento Gratis en el edificio, primer sótano. Empresa: Aceptamos tarjeta y efectivo en todas las sucursales."),
  ).toBeVisible({ timeout: 20_000 });
});

test("un cliente del chat de Providencia reserva en Aurora Norte y la reserva aparece en la agenda de Norte", async ({ page, browser }) => {
  const date = nextWednesday();
  const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
  await customer.goto(`${CHAT}/salon-aurora`);
  await customer.getByRole("textbox").fill(`reserva norte e2e ${date}`);
  await customer.getByRole("button", { name: /enviar/i }).click();
  await expect(customer.getByText("Listo, quedó confirmada en Aurora Norte.")).toBeVisible({ timeout: 20_000 });

  // la conversación es de Providencia, pero la reserva está en la agenda de la empresa con el sitio de Norte
  await signIn(page, USERS.valeria);
  await page.goto(`${CONSOLE}/agenda?date=${date}`);
  const booking = page.getByRole("button", { name: /Cliente Norte/ });
  await expect(booking).toBeVisible();
  await expect(booking).toContainText("Aurora Norte");
});

// Google Calendar de punta a punta contra un Google falso local (e2e/fake-google.mjs): el trabajo de calendario corre cada
// 2 segundos en el e2e (E2E_CALENDAR_TICK_MS). Se usa el restaurante: el chat reserva mesa con el LLM simulado.
const GOOGLE_FAKE = `http://127.0.0.1:${process.env.E2E_GOOGLE_PORT ?? 4321}`;
const GOOGLE_ACCOUNT = "dueno@e2e.test";
const googleState = async (): Promise<{ revoked: number; events: any[] }> => (await fetch(`${GOOGLE_FAKE}/__test/state?calendarId=${GOOGLE_ACCOUNT}`)).json();

test.describe.serial("Google Calendar", () => {
  test.setTimeout(90_000);
  const booked = addDays(nextWednesday(), 7); // una semana después de la que usa el e2e del restaurante
  const blocked = addDays(booked, 7);

  test.beforeAll(async () => {
    await fetch(`${GOOGLE_FAKE}/__test/reset`, { method: "POST" });
  });
  test.afterAll(async () => {
    await fetch(`${GOOGLE_FAKE}/__test/reset`, { method: "POST" });
  });

  test("el dueño conecta su cuenta de Google y vincula sus mesas con las dos opciones", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.getByRole("navigation").getByRole("link", { name: "Integraciones" }).click();
    await openIntegration(page, "Google Calendar");
    await page.getByRole("button", { name: "Conectar con Google" }).click();

    // la pantalla de consentimiento (falsa) y el regreso a la consola
    await expect(page.getByRole("heading", { name: /Google \(falso\)/ })).toBeVisible();
    await page.getByRole("link", { name: "Permitir" }).click();
    await expect(page).toHaveURL(/\/integraciones/);
    await expect(page.getByText(/Cuenta de Google conectada/)).toBeVisible();
    await expect(page.getByText(GOOGLE_ACCOUNT, { exact: true })).toBeVisible();
    await shot(page, "google-conectado");

    // cada mesa al calendario principal, con copiar reservas y bloquear horas (los dos vienen marcados)
    await page.getByRole("button", { name: "Cargar mis calendarios" }).click();
    const selects = page.locator("select");
    await expect(selects.first()).toBeVisible();
    const n = await selects.count();
    expect(n).toBeGreaterThanOrEqual(5);
    for (let i = 0; i < n; i++) {
      await selects.nth(i).selectOption(GOOGLE_ACCOUNT);
      await expect(page.getByLabel("Copiar las reservas a este calendario")).toHaveCount(i + 1);
    }
    for (const box of await page.getByLabel("Copiar las reservas a este calendario").all()) await expect(box).toBeChecked();
    for (const box of await page.getByLabel("Bloquear en HablaHora las horas ocupadas de este calendario").all()) await expect(box).toBeChecked();
    await shot(page, "google-vinculos");
  });

  test("una reserva del chat aparece en Google con servicio y nombre, sin teléfono ni correo", async ({ browser }) => {
    const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
    await customer.goto(`${CHAT}/trattoria-e2e`);
    await expect(customer.getByRole("heading", { name: "Trattoria E2E" })).toBeVisible();
    await customer.getByRole("textbox").fill(`Quiero una mesa para 4 personas el ${booked}`);
    await customer.getByRole("button", { name: /enviar/i }).click();
    await expect(customer.getByText("Listo, tu mesa para 4 quedó confirmada.")).toBeVisible({ timeout: 15_000 });

    // el trabajo de calendario la copia solo (cada pocos segundos en el e2e)
    // (las reservas que otros tests dejaron en el restaurante también se copian al vincular: se busca la de este cliente)
    const mine = async () => (await googleState()).events.filter((e) => e.extendedProperties?.private?.hablahoraBooking && JSON.stringify(e).includes("Cliente Mesa"));
    await expect.poll(async () => (await mine()).length, { timeout: 30_000 }).toBe(1);
    const event = (await mine())[0];
    const text = JSON.stringify(event);
    expect(text).toContain("Cliente Mesa");
    expect(text).toContain("Mesa cena");
    expect(text).not.toContain("5555");
    expect(text).not.toContain("mesa@cliente.test");
    expect(text).not.toContain("@");
  });

  test("lo que el negocio ocupa en Google deja de ofrecerse en la agenda", async ({ page }) => {
    await signIn(page, USERS.marco);
    const openPanel = async () => {
      await page.goto(`${CONSOLE}/agenda?date=${blocked}`);
      await page.getByRole("button", { name: "Nueva reserva" }).click();
      const panel = page.getByRole("dialog");
      await panel.getByLabel("Servicio").selectOption({ label: "Mesa cena · 120 min" });
      await panel.getByLabel("Personas").fill("4");
      return panel;
    };
    // antes: hay horas
    let panel = await openPanel();
    await expect(panel.getByRole("button", { name: "20:00", exact: true })).toBeVisible();

    // alguien ocupa ese día completo en el calendario (evento de día completo) y se sincroniza a mano
    await fetch(`${GOOGLE_FAKE}/__test/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ calendarId: GOOGLE_ACCOUNT, event: { summary: "Privado", start: { date: blocked }, end: { date: addDays(blocked, 1) } } }),
    });
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Google Calendar");
    await page.getByRole("button", { name: "Sincronizar ahora" }).click();
    await expect(page.getByText(/Sincronizados \d+ vínculos?/)).toBeVisible();

    // después: ya no hay horas ese día
    await expect
      .poll(
        async () => {
          panel = await openPanel();
          await expect(panel.getByLabel("Personas")).toHaveValue("4");
          return panel.getByRole("button", { name: "20:00", exact: true }).count();
        },
        { timeout: 30_000 },
      )
      .toBe(0);
    await expect(panel.getByText(/No hay horas libres ese día/)).toBeVisible();

    // la agenda lo muestra como un bloque gris de solo lectura, sin el título que tiene en Google
    await page.goto(`${CONSOLE}/agenda?date=${blocked}`);
    await expect(page.getByText("Ocupado (Google)").first()).toBeVisible();
    await expect(page.getByText("Privado")).toHaveCount(0);
  });

  test("al desconectar se revoca el acceso y los vínculos desaparecen", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Google Calendar");
    await page.getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByRole("button", { name: "Conectar con Google" })).toBeVisible();
    await expect.poll(async () => (await googleState()).revoked).toBe(1);
    // el bloqueo se fue: de nuevo hay horas ese día
    await page.goto(`${CONSOLE}/agenda?date=${blocked}`);
    await page.getByRole("button", { name: "Nueva reserva" }).click();
    const panel = page.getByRole("dialog");
    await panel.getByLabel("Servicio").selectOption({ label: "Mesa cena · 120 min" });
    await panel.getByLabel("Personas").fill("4");
    await expect(panel.getByRole("button", { name: "20:00", exact: true })).toBeVisible();
  });
});

// Instagram (mensajes directos) de punta a punta contra un Meta falso local (e2e/fake-meta.mjs): el dueño del restaurante
// conecta la cuenta, el falso entrega mensajes de clientes por el webhook firmado y se mira lo que el agente y el equipo
// envían de vuelta (el falso registra cada envío con su cabecera Authorization). El LLM es el simulado por reglas.
const META_FAKE = `http://127.0.0.1:${process.env.E2E_META_PORT ?? 4322}`;
const IG_ACCOUNT = "17841400000000042";
const IG_USER = "trattoria.e2e";
type IgSent = { account: string; recipient: string; text: string; authorization: string | null };
const metaState = async (): Promise<{ sent: IgSent[]; subscribed: string[]; lastLongToken: string | null }> => (await fetch(`${META_FAKE}/__test/state`)).json();
const sentTo = async (igsid: string) => (await metaState()).sent.filter((m) => m.recipient === igsid);
let igMid = 0;
/** Un mensaje de un cliente (por su IGSID) entregado a la API por el webhook, firmado (por defecto) con el App Secret. */
async function igDeliver(igsid: string, message: { text?: string; attachments?: { type: string; payload: { url: string } }[] }, signature?: "bad" | "none"): Promise<number> {
  const payload = {
    object: "instagram",
    entry: [
      {
        id: IG_ACCOUNT,
        time: Date.now(),
        messaging: [{ sender: { id: igsid }, recipient: { id: IG_ACCOUNT }, timestamp: Date.now(), message: { mid: `mid.e2e.${Date.now()}.${++igMid}`, ...message } }],
      },
    ],
  };
  const r = await fetch(`${META_FAKE}/__test/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload, signature }) });
  return (await r.json()).status;
}

test.describe.serial("Instagram", () => {
  test.setTimeout(90_000);
  const run = Date.now();
  const customer = `igsid-e2e-${run}-a`;
  const mediaCustomer = `igsid-e2e-${run}-b`;
  const forged = `igsid-e2e-${run}-c`;
  const control = `igsid-e2e-${run}-d`;
  const afterDisconnect = `igsid-e2e-${run}-e`;

  test.beforeAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
  });
  test.afterAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
  });

  /** La conversación de Instagram en la bandeja (filtrada por canal). */
  async function openInstagramConversation(page: Page) {
    await page.goto(`${CONSOLE}/conversaciones`);
    await page.getByLabel("Canal").selectOption("instagram");
    const link = page.getByRole("link").filter({ hasText: "Instagram" }).first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.getByRole("heading", { name: "Conversación", exact: true })).toBeVisible();
  }

  test("el dueño conecta la cuenta de Instagram de su sitio", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.getByRole("navigation").getByRole("link", { name: "Integraciones" }).click();
    await openIntegration(page, "Instagram");
    await page.getByRole("button", { name: "Conectar Instagram" }).click();

    // la pantalla de consentimiento (falsa, en el host de Facebook del falso) con el config_id de Unified Login y sin scope
    await expect(page.getByRole("heading", { name: /Instagram \(falso\)/ })).toBeVisible();
    await expect(page).toHaveURL(/\/dialog\/oauth\?.*config_id=1234567890/);
    expect(new URL(page.url()).searchParams.has("scope")).toBe(false);
    await page.getByRole("link", { name: "Permitir" }).click();
    await expect(page).toHaveURL(/\/integraciones/);
    await expect(page.getByText(/Instagram conectado\./)).toBeVisible();
    await expect(page.getByText(`@${IG_USER}`)).toBeVisible();
    await expect(page.getByRole("region", { name: /^Instagram/ }).getByText("Conectado", { exact: true })).toBeVisible();
    // sin renovación ni vencimiento; sí el recordatorio de "Permitir acceso a los mensajes"
    await expect(page.getByText(/Permitir acceso a los mensajes/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Renovar ahora" })).toHaveCount(0);
    await expect(page.getByText(/Acceso válido hasta/)).toHaveCount(0);
    await shot(page, "instagram-conectado");
    // Meta quedó suscrito a los mensajes de esa cuenta y hay un token (sin vencimiento)
    const state = await metaState();
    expect(state.subscribed).toContain(IG_ACCOUNT);
    expect(state.lastLongToken).toMatch(/^igtoken-/);
  });

  test("un mensaje de un cliente (webhook firmado): el agente responde por Instagram con el token del sitio y sin datos personales", async () => {
    expect(await igDeliver(customer, { text: "Hola, ¿cómo están?" })).toBe(200);
    await expect.poll(async () => (await sentTo(customer)).length, { timeout: 20_000 }).toBe(1);
    const [out] = await sentTo(customer);
    const { lastLongToken } = await metaState();
    expect(out.account).toBe(IG_ACCOUNT);
    expect(out.authorization).toBe(`Bearer ${lastLongToken}`);
    expect(out.text.length).toBeGreaterThan(0);
    // nada del cliente ni del negocio se cuela en el texto: ni el IGSID, ni teléfono, ni correo
    expect(out.text).not.toContain(customer);
    expect(out.text).not.toContain("@");
    expect(out.text).not.toMatch(/\+?\d{8,}/);
  });

  test("la conversación aparece en la bandeja con la insignia y el filtro de Instagram", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/conversaciones`);
    await page.getByLabel("Canal").selectOption("instagram");
    const row = page.getByRole("link").filter({ hasText: "Instagram" });
    await expect(row.first()).toBeVisible();
    await expect(row).toHaveCount(1);
    // con otro canal no está
    await page.getByLabel("Canal").selectOption("web");
    await expect(page.getByRole("link").filter({ hasText: "Instagram" })).toHaveCount(0);
    await shot(page, "instagram-bandeja");
  });

  test("un mensaje que no es texto recibe la petición amable; una firma mala se rechaza y no envía nada", async () => {
    expect(await igDeliver(mediaCustomer, { attachments: [{ type: "audio", payload: { url: "https://cdn.example/audio" } }] })).toBe(200);
    await expect.poll(async () => (await sentTo(mediaCustomer)).length, { timeout: 20_000 }).toBe(1);
    expect((await sentTo(mediaCustomer))[0].text).toMatch(/solo puedo leer mensajes de texto/);

    // firma inválida y sin firma: 401. Después, un mensaje válido de control: cuando su respuesta sale, lo anterior ya se habría procesado
    expect(await igDeliver(forged, { text: "Hola" }, "bad")).toBe(401);
    expect(await igDeliver(forged, { text: "Hola" }, "none")).toBe(401);
    expect(await igDeliver(control, { text: "Hola" })).toBe(200);
    await expect.poll(async () => (await sentTo(control)).length, { timeout: 20_000 }).toBe(1);
    expect(await sentTo(forged)).toHaveLength(0);
  });

  test("el agente pasa la conversación al equipo y el dueño responde desde la consola por Instagram", async ({ page }) => {
    expect(await igDeliver(customer, { text: "Quiero hablar con una persona" })).toBe(200);
    await expect.poll(async () => (await sentTo(customer)).length, { timeout: 20_000 }).toBe(2);

    await signIn(page, USERS.marco);
    await openInstagramConversation(page);
    await expect(page.getByText("Esta conversación espera al equipo")).toBeVisible();
    // en Instagram solo se responde dentro de las 24 horas
    await expect(page.getByText(/solo se puede responder durante las 24 horas/)).toBeVisible();
    await page.getByLabel("Tu respuesta").fill("Hola, soy Marco: te ayudo yo.");
    await page.getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByText("Respuesta enviada.")).toBeVisible();

    await expect.poll(async () => (await sentTo(customer)).length).toBe(3);
    const out = (await sentTo(customer))[2];
    const { lastLongToken } = await metaState();
    expect(out.text).toBe("Hola, soy Marco: te ayudo yo.");
    expect(out.authorization).toBe(`Bearer ${lastLongToken}`);
  });

  test("pasadas las 24 horas del último mensaje del cliente, la respuesta del equipo se rechaza", async ({ page }) => {
    // se envejece el último mensaje del cliente en la base del e2e (la ventana la mide el servidor)
    const db = new pg.Pool({ connectionString: `postgres://postgres:postgres@localhost:${process.env.E2E_PG_PORT ?? 54339}/hablahora_e2e` });
    try {
      const r = await db.query(`UPDATE conversations SET last_customer_message_at = now() - interval '25 hours' WHERE channel = 'instagram' AND handoff`);
      expect(r.rowCount).toBe(1);
    } finally {
      await db.end();
    }
    const before = (await metaState()).sent.length;
    await signIn(page, USERS.marco);
    await openInstagramConversation(page);
    await page.getByLabel("Tu respuesta").fill("¿Sigues ahí?");
    await page.getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByText(/Pasó el plazo para responder en este canal/)).toBeVisible();
    expect((await metaState()).sent).toHaveLength(before);
    // se devuelve al agente para no dejar la conversación esperando al equipo
    await page.getByRole("button", { name: "Devolver al agente" }).click();
    await expect(page.getByText("El agente vuelve a atender esta conversación.")).toBeVisible();
  });

  test("al desconectar la cuenta, la fila queda sin conectar y sus mensajes ya no se atienden", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Instagram");
    await expect(page.getByText(`@${IG_USER}`)).toBeVisible();
    await page.getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByText("Instagram desconectado.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Conectar Instagram" })).toBeVisible();
    await expect(page.getByText(`@${IG_USER}`)).toHaveCount(0);
    await expect.poll(async () => (await metaState()).subscribed).not.toContain(IG_ACCOUNT);

    // un mensaje a esa cuenta: la API responde 200 (Meta no debe reintentar) pero no atiende ni envía nada
    const before = (await metaState()).sent.length;
    expect(await igDeliver(afterDisconnect, { text: "Hola" })).toBe(200);
    expect(await sentTo(afterDisconnect)).toHaveLength(0);
    expect((await metaState()).sent).toHaveLength(before);
  });

  test("si la persona comparte dos cuentas, elige una; la elegida queda conectada y se suscribe", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Instagram");
    await page.getByRole("button", { name: "Conectar Instagram" }).click();
    await page.getByRole("link", { name: "Compartir dos cuentas" }).click();
    await expect(page).toHaveURL(/instagram=select&selection=/);
    await expect(page.getByRole("heading", { name: /Elige la cuenta de Instagram/ })).toBeVisible();
    await expect(page.getByLabel(`@${IG_USER}`, { exact: true })).toBeVisible();
    // sin elegir no se puede conectar; todavía no hay nada suscrito
    await expect(page.getByRole("button", { name: "Conectar esta cuenta" })).toBeDisabled();
    await page.getByLabel("@trattoria.e2e.norte").check();
    await page.getByRole("button", { name: "Conectar esta cuenta" }).click();
    await expect(page.getByText("Instagram conectado a @trattoria.e2e.norte.")).toBeVisible();
    await expect(page.getByRole("heading", { name: /Elige la cuenta de Instagram/ })).toHaveCount(0);
    await shot(page, "instagram-seleccion");
    await expect.poll(async () => (await metaState()).subscribed).toContain("17841400000000043");
    expect((await metaState()).subscribed).not.toContain(IG_ACCOUNT);
    // se deja el sitio libre para los demás escenarios
    await page.getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByText("Instagram desconectado.")).toBeVisible();
    await expect.poll(async () => (await metaState()).subscribed).not.toContain("17841400000000043");
  });
});

// Messenger (páginas de Facebook) de punta a punta contra el mismo Meta falso: Facebook Login con DOS páginas (hay que
// elegir una), el webhook firmado de objeto "page" y los envíos por página con el token de la página elegida. Corre después
// de Instagram (comparten el Meta falso, que se reinicia) y termina con las dos conectadas al mismo sitio para comprobar que
// no se cruzan.
const FB_PAGES = [
  { id: "100000000000011", name: "Trattoria Centro (página)", token: "e2e-pagetoken-centro" },
  { id: "100000000000012", name: "Trattoria Norte (página)", token: "e2e-pagetoken-norte" },
];
type FakeSent = IgSent & { kind: "instagram" | "messenger" };
const metaFull = async (): Promise<{ sent: FakeSent[]; subscribed: string[]; fbSubscribed: string[] }> => (await fetch(`${META_FAKE}/__test/state`)).json();
const sentToPsid = async (psid: string) => (await metaFull()).sent.filter((m) => m.recipient === psid);
let fbMid = 0;
/** Un mensaje de un cliente (por su PSID) a una página, por el webhook firmado de objeto "page". */
async function fbDeliver(pageId: string, psid: string, message: { text?: string; attachments?: { type: string; payload: { url: string } }[] }, signature?: "bad" | "none"): Promise<number> {
  const payload = {
    object: "page",
    entry: [
      {
        id: pageId,
        time: Date.now(),
        messaging: [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `m_e2e_${Date.now()}_${++fbMid}`, ...message } }],
      },
    ],
  };
  const r = await fetch(`${META_FAKE}/__test/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload, signature, target: "messenger" }) });
  return (await r.json()).status;
}

test.describe.serial("Messenger", () => {
  test.setTimeout(90_000);
  const run = Date.now();
  const [centro, norte] = FB_PAGES;
  const customer = `${run}01`;
  const mediaCustomer = `${run}02`;
  const forged = `${run}03`;
  const control = `${run}04`;
  const norteCustomer = `${run}05`;
  const igCustomer = `igsid-e2e-${run}-m`;
  const afterDisconnect = `${run}06`;

  test.beforeAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
  });
  test.afterAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
  });

  const card = (page: Page, title: string) => page.locator("section").filter({ has: page.getByRole("button", { name: new RegExp(`^${title}`) }) });

  async function openMessengerConversation(page: Page) {
    await page.goto(`${CONSOLE}/conversaciones`);
    await page.getByLabel("Canal").selectOption("messenger");
    const link = page.getByRole("link").filter({ hasText: "Messenger" }).first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.getByRole("heading", { name: "Conversación", exact: true })).toBeVisible();
  }

  /** Facebook Login (falso) hasta la lista de páginas, y elige una. */
  async function connectPage(page: Page, buttonName: string, pageName: string) {
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Messenger");
    await card(page, "Messenger").getByRole("button", { name: buttonName }).click();
    await expect(page.getByRole("heading", { name: /Facebook \(falso\)/ })).toBeVisible();
    await page.getByRole("link", { name: "Permitir" }).click();
    await expect(page).toHaveURL(/messenger=select/);
    // la lista trae las dos páginas (solo nombres: los tokens no salen del servidor)
    const group = page.getByRole("group", { name: "Páginas de Facebook" });
    await expect(group.getByText(FB_PAGES[0].name)).toBeVisible();
    await expect(group.getByText(FB_PAGES[1].name)).toBeVisible();
    await group.getByLabel(pageName).check();
    await page.getByRole("button", { name: "Conectar esta página" }).click();
    await expect(page.getByText(new RegExp(`Messenger conectado a la página ${pageName.replace(/[()]/g, "\\$&")}`))).toBeVisible();
    await expect(card(page, "Messenger").getByText(`Página: ${pageName}`)).toBeVisible();
  }

  test("el dueño conecta Messenger: Facebook ofrece dos páginas y elige una", async ({ page }) => {
    await signIn(page, USERS.marco);
    await connectPage(page, "Conectar con Facebook", centro.name);
    await expect(card(page, "Messenger").getByText("Conectado", { exact: true })).toBeVisible();
    await shot(page, "messenger-conectado");
    const state = await metaFull();
    expect(state.fbSubscribed).toEqual([centro.id]);
    // el panel de selección ya no está
    await expect(page.getByRole("button", { name: "Conectar esta página" })).toHaveCount(0);
  });

  test("un mensaje de un cliente: el agente responde por la página con su token y sin datos personales", async () => {
    expect(await fbDeliver(centro.id, customer, { text: "Hola, ¿cómo están?" })).toBe(200);
    await expect.poll(async () => (await sentToPsid(customer)).length, { timeout: 20_000 }).toBe(1);
    const [out] = await sentToPsid(customer);
    expect(out.kind).toBe("messenger");
    expect(out.account).toBe(centro.id);
    expect(out.authorization).toBe(`Bearer ${centro.token}`);
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.text).not.toContain(customer);
    expect(out.text).not.toContain("@");
    expect(out.text).not.toMatch(/\+?\d{8,}/);
  });

  test("la conversación aparece en la bandeja con la insignia y el filtro de Messenger", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/conversaciones`);
    await page.getByLabel("Canal").selectOption("messenger");
    const row = page.getByRole("link").filter({ hasText: "Messenger" });
    await expect(row.first()).toBeVisible();
    await expect(row).toHaveCount(1);
    await page.getByLabel("Canal").selectOption("web");
    await expect(page.getByRole("link").filter({ hasText: "Messenger" })).toHaveCount(0);
    await shot(page, "messenger-bandeja");
  });

  test("un audio recibe la petición amable; una firma mala o ausente se rechaza y no envía nada", async () => {
    expect(await fbDeliver(centro.id, mediaCustomer, { attachments: [{ type: "audio", payload: { url: "https://cdn.example/audio" } }] })).toBe(200);
    await expect.poll(async () => (await sentToPsid(mediaCustomer)).length, { timeout: 20_000 }).toBe(1);
    expect((await sentToPsid(mediaCustomer))[0].text).toMatch(/solo puedo leer mensajes de texto/);

    expect(await fbDeliver(centro.id, forged, { text: "Hola" }, "bad")).toBe(401);
    expect(await fbDeliver(centro.id, forged, { text: "Hola" }, "none")).toBe(401);
    expect(await fbDeliver(centro.id, control, { text: "Hola" })).toBe(200);
    await expect.poll(async () => (await sentToPsid(control)).length, { timeout: 20_000 }).toBe(1);
    expect(await sentToPsid(forged)).toHaveLength(0);
  });

  test("el agente pasa la conversación al equipo y el dueño responde desde la consola por la página", async ({ page }) => {
    expect(await fbDeliver(centro.id, customer, { text: "Quiero hablar con una persona" })).toBe(200);
    await expect.poll(async () => (await sentToPsid(customer)).length, { timeout: 20_000 }).toBe(2);

    await signIn(page, USERS.marco);
    await openMessengerConversation(page);
    await expect(page.getByText("Esta conversación espera al equipo")).toBeVisible();
    await expect(page.getByText(/solo se puede responder durante las 24 horas/)).toBeVisible();
    await page.getByLabel("Tu respuesta").fill("Hola, soy Marco: te ayudo yo.");
    await page.getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByText("Respuesta enviada.")).toBeVisible();

    await expect.poll(async () => (await sentToPsid(customer)).length).toBe(3);
    const out = (await sentToPsid(customer))[2];
    expect(out.text).toBe("Hola, soy Marco: te ayudo yo.");
    expect(out.authorization).toBe(`Bearer ${centro.token}`);
  });

  test("pasadas las 24 horas del último mensaje del cliente, la respuesta del equipo se rechaza", async ({ page }) => {
    const db = new pg.Pool({ connectionString: `postgres://postgres:postgres@localhost:${process.env.E2E_PG_PORT ?? 54339}/hablahora_e2e` });
    try {
      const r = await db.query(`UPDATE conversations SET last_customer_message_at = now() - interval '25 hours' WHERE channel = 'messenger' AND handoff`);
      expect(r.rowCount).toBe(1);
    } finally {
      await db.end();
    }
    const before = (await metaFull()).sent.length;
    await signIn(page, USERS.marco);
    await openMessengerConversation(page);
    await page.getByLabel("Tu respuesta").fill("¿Sigues ahí?");
    await page.getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByText(/Pasó el plazo para responder en este canal/)).toBeVisible();
    expect((await metaFull()).sent).toHaveLength(before);
    await page.getByRole("button", { name: "Devolver al agente" }).click();
    await expect(page.getByText("El agente vuelve a atender esta conversación.")).toBeVisible();
  });

  test("al reconectar el sitio con la OTRA página, la anterior se da de baja y la nueva responde con su token", async ({ page }) => {
    await signIn(page, USERS.marco);
    await connectPage(page, "Reconectar", norte.name);
    await expect.poll(async () => (await metaFull()).fbSubscribed).toEqual([norte.id]);

    expect(await fbDeliver(norte.id, norteCustomer, { text: "Hola" })).toBe(200);
    await expect.poll(async () => (await sentToPsid(norteCustomer)).length, { timeout: 20_000 }).toBe(1);
    const [out] = await sentToPsid(norteCustomer);
    expect(out.account).toBe(norte.id);
    expect(out.authorization).toBe(`Bearer ${norte.token}`);

    // la página anterior ya no está conectada: sus mensajes no se atienden
    const before = (await metaFull()).sent.length;
    expect(await fbDeliver(centro.id, `${run}07`, { text: "Hola" })).toBe(200);
    expect(await sentToPsid(`${run}07`)).toHaveLength(0);
    expect((await metaFull()).sent).toHaveLength(before);
  });

  test("Instagram y Messenger conviven en el mismo sitio sin cruzarse", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Instagram");
    await openIntegration(page, "Messenger");
    await card(page, "Instagram").getByRole("button", { name: "Conectar Instagram" }).click();
    await page.getByRole("link", { name: "Permitir" }).click();
    await expect(page.getByText(/Instagram conectado\./)).toBeVisible();
    await openIntegration(page, "Messenger");
    await expect(card(page, "Messenger").getByText(`Página: ${norte.name}`)).toBeVisible();

    expect(await igDeliver(igCustomer, { text: "Hola por Instagram" })).toBe(200);
    expect(await fbDeliver(norte.id, norteCustomer, { text: "Hola otra vez" })).toBe(200);
    await expect.poll(async () => (await sentToPsid(igCustomer)).length, { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await sentToPsid(norteCustomer)).length, { timeout: 20_000 }).toBe(2);
    const ig = (await sentToPsid(igCustomer))[0];
    const fb = (await sentToPsid(norteCustomer))[1];
    expect(ig.kind).toBe("instagram");
    expect(ig.account).toBe(IG_ACCOUNT);
    expect(ig.authorization).not.toBe(`Bearer ${norte.token}`);
    expect(fb.kind).toBe("messenger");
    expect(fb.account).toBe(norte.id);
    expect(fb.authorization).toBe(`Bearer ${norte.token}`);
    const state = await metaFull();
    expect(state.subscribed).toContain(IG_ACCOUNT);
    expect(state.fbSubscribed).toEqual([norte.id]);
    await shot(page, "messenger-e-instagram");
  });

  test("al desconectar Messenger se da de baja la página y sus mensajes ya no se atienden", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "Messenger");
    await openIntegration(page, "Instagram");
    await card(page, "Messenger").getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByText("Messenger desconectado.")).toBeVisible();
    await expect(card(page, "Messenger").getByRole("button", { name: "Conectar con Facebook" })).toBeVisible();
    await expect(page.getByText(`Página: ${norte.name}`)).toHaveCount(0);
    await expect.poll(async () => (await metaFull()).fbSubscribed).toEqual([]);

    const before = (await metaFull()).sent.length;
    expect(await fbDeliver(norte.id, afterDisconnect, { text: "Hola" })).toBe(200);
    expect(await sentToPsid(afterDisconnect)).toHaveLength(0);
    expect((await metaFull()).sent).toHaveLength(before);
    // Instagram sigue conectado
    await expect(card(page, "Instagram").getByText(`@${IG_USER}`)).toBeVisible();
    await card(page, "Instagram").getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByText("Instagram desconectado.")).toBeVisible();
  });
});

// WhatsApp por sitio de punta a punta contra el mismo Meta falso, que además hace de WhatsApp Cloud API: el dueño conecta
// el número de su cuenta de Meta (con SU App Secret), el falso entrega mensajes firmados con ese secreto al webhook propio
// de la conexión y se mira lo que el agente envía (con el token de la conexión) y los avisos por plantilla del recordatorio.
// Los recordatorios usan el reloj del Meta falso (/__test/clock): el test fija "ahora" dos horas antes de la reserva, que es
// de noche en el sitio pero de día para el recordatorio, así que el horario de descanso (08:00 a 21:00, hora del sitio) no
// depende de la hora a la que corra el e2e. El reloj solo existe en este servidor de pruebas.
const WA = {
  phoneNumberId: "109999999990001",
  wabaId: "209999999990001",
  displayNumber: "+56 2 2999 0001",
  token: "EAAe2e-wa-system-user-token-0123456789",
  appSecret: "e2e-wa-app-secret-0123456789abcdef",
};
const WA_TEMPLATE = "recordatorio_e2e";
const API = `http://127.0.0.1:${process.env.E2E_PORT ?? 4319}`;
type WaSent = { phoneNumberId: string; to: string; type: string; text?: string; template?: { name: string; language: { code: string }; components?: { type: string; parameters: { type: string; text: string }[] }[] }; authorization: string | null; wamid: string };
const waState = async (): Promise<{ waSent: WaSent[] }> => (await fetch(`${META_FAKE}/__test/state`)).json();
const waTo = async (to: string) => (await waState()).waSent.filter((m) => m.to === to);
const waTemplateSends = async () => (await waState()).waSent.filter((m) => m.type === "template");
let waMid = 0;
const waText = (from: string, text: string, to = WA.phoneNumberId) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: WA.wabaId,
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "56229990001", phone_number_id: to },
            contacts: [{ wa_id: from, profile: { name: "Camila Prueba" } }],
            messages: [{ from, id: `wamid.cliente.${Date.now()}.${++waMid}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
          },
        },
      ],
    },
  ],
});
const waStatus = (wamid: string, status: string) => ({
  object: "whatsapp_business_account",
  entry: [{ id: WA.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "56229990001", phone_number_id: WA.phoneNumberId }, statuses: [{ id: wamid, status, recipient_id: "x" }] } }] }],
});
/** Entrega un webhook de WhatsApp a un camino de la API, firmado (por defecto) con el App Secret de la conexión. */
async function waDeliver(path: string, payload: unknown, o: { signature?: "bad" | "none"; secret?: string } = {}): Promise<number> {
  const r = await fetch(`${META_FAKE}/__test/wa-webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, payload, ...o }) });
  return (await r.json()).status;
}
const waClock = async (now: Date | null) => fetch(`${META_FAKE}/__test/clock`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ now: now?.toISOString() ?? null }) });

test.describe.serial("WhatsApp por sitio", () => {
  test.setTimeout(120_000);
  const run = String(Date.now());
  const digits = run.slice(-7);
  const customerA = `5691${digits}`; // quien escribe y reserva: acepta los avisos al escribir
  const customerB = `5692${digits}`; // se da de baja antes de reservar
  const forged = `5693${digits}`;
  const control = `5694${digits}`;
  const dateA = nextWednesday();
  const dateB = addDays(dateA, 7);
  let hookPath = "";
  let verifyToken = "";

  const admin = () => new pg.Pool({ connectionString: `postgres://postgres:postgres@localhost:${process.env.E2E_PG_PORT ?? 54339}/hablahora_e2e` });
  const card = (page: Page) => page.locator("section").filter({ has: page.getByRole("button", { name: /^WhatsApp/ }) });
  const reply = async (to: string, n: number) => {
    await expect.poll(async () => (await waTo(to)).length, { timeout: 20_000 }).toBe(n);
    return (await waTo(to))[n - 1];
  };
  /** El inicio (instante) de la reserva confirmada de un cliente, leído de la base del e2e. */
  async function bookingStart(phone: string): Promise<Date> {
    const db = admin();
    try {
      const r = await db.query(`SELECT b.starts_at FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE c.phone_e164 = $1 AND b.status = 'confirmed' ORDER BY b.created_at DESC LIMIT 1`, [`+${phone}`]);
      expect(r.rowCount).toBe(1);
      return r.rows[0].starts_at as Date;
    } finally {
      await db.end();
    }
  }
  /** Abre los datos del webhook y devuelve el camino de la URL y el token de verificación. */
  async function readSetup(page: Page) {
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    await card(page).getByRole("button", { name: "Ver datos del webhook" }).click();
    const url = (await card(page).locator('code[aria-label="URL de devolución de llamada"]').textContent())!.trim();
    const token = (await card(page).locator('code[aria-label="Token de verificación"]').textContent())!.trim();
    return { path: new URL(url).pathname, token };
  }

  test.beforeAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
  });
  test.afterAll(async () => {
    await fetch(`${META_FAKE}/__test/reset`, { method: "POST" });
    await waClock(null);
  });

  test("el dueño conecta el número de su cuenta de Meta con su token y su App Secret", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.getByRole("navigation").getByRole("link", { name: "Integraciones" }).click();
    await openIntegration(page, "WhatsApp");
    await expect(card(page).getByText("Sin conectar", { exact: true })).toBeVisible();
    await card(page).getByLabel("Número de teléfono (id)").fill(WA.phoneNumberId);
    await card(page).getByLabel("Cuenta de WhatsApp Business (id)").fill(WA.wabaId);
    await card(page).getByLabel("Token de acceso").fill(WA.token);
    await card(page).getByLabel("App Secret").fill(WA.appSecret);
    await card(page).getByRole("button", { name: "Conectar WhatsApp" }).click();
    await expect(page.getByText(/WhatsApp conectado\./)).toBeVisible();
    await expect(card(page).getByText("Número: +56 2 2999 0001")).toBeVisible();
    await expect(card(page).getByText("Conectado", { exact: true })).toBeVisible();
    // ni el token ni el App Secret se quedan en la pantalla
    await expect(page.getByText(WA.token)).toHaveCount(0);
    await shot(page, "whatsapp-conectado");
  });

  test("'Ver datos del webhook' muestra la URL con su clave y el token de verificación", async ({ page }) => {
    await signIn(page, USERS.marco);
    ({ path: hookPath, token: verifyToken } = await readSetup(page));
    expect(hookPath).toMatch(/^\/api\/webhooks\/whatsapp\/[A-Za-z0-9_-]{20,}$/);
    expect(verifyToken.length).toBeGreaterThanOrEqual(16);
    expect(verifyToken).not.toBe(WA.appSecret);
    await shot(page, "whatsapp-webhook");
  });

  test("la verificación del webhook: con su token responde el desafío; con otro token o clave, 403", async () => {
    const q = (path: string, token: string) => fetch(`${API}${path}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=reto-123`);
    const ok = await q(hookPath, verifyToken);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("reto-123");
    expect((await q(hookPath, `${verifyToken}x`)).status).toBe(403);
    expect((await q(hookPath.slice(0, -1) + (hookPath.endsWith("a") ? "b" : "a"), verifyToken)).status).toBe(403);
    // el token de verificación global (otro canal) tampoco abre este webhook
    expect((await q(hookPath, "e2e-verify-token")).status).toBe(403);
  });

  test("un mensaje del cliente: el agente responde con el token y el número de la conexión, sin datos personales", async () => {
    expect(await waDeliver(hookPath, waText(customerA, "Hola, ¿cómo están?"))).toBe(200);
    const out = await reply(customerA, 1);
    expect(out.phoneNumberId).toBe(WA.phoneNumberId);
    expect(out.authorization).toBe(`Bearer ${WA.token}`);
    expect(out.type).toBe("text");
    expect(out.text!.length).toBeGreaterThan(0);
    expect(out.text).not.toContain(customerA);
    expect(out.text).not.toContain("@");
    expect(out.text).not.toMatch(/\+?\d{8,}/);
  });

  test("firma mala o ausente, clave equivocada y cuerpo de otro número: se rechazan o se ignoran y no envían nada", async () => {
    const wrongKey = hookPath.slice(0, -1) + (hookPath.endsWith("a") ? "b" : "a");
    expect(await waDeliver(hookPath, waText(forged, "Hola"), { signature: "bad" })).toBe(401);
    expect(await waDeliver(hookPath, waText(forged, "Hola"), { signature: "none" })).toBe(401);
    // firmado con otro App Secret (por ejemplo, el de la app global de la plataforma)
    expect(await waDeliver(hookPath, waText(forged, "Hola"), { secret: "e2e-meta-app-secret" })).toBe(401);
    // la firma es la correcta, pero la clave de la URL no existe
    expect(await waDeliver(wrongKey, waText(forged, "Hola"))).toBe(401);
    // el camino global (WA_*) no está activado en el e2e y no puede inyectar en una conexión propia
    expect([401, 404]).toContain(await waDeliver("/webhook", waText(forged, "Hola")));
    // firmado bien, por la clave buena, pero el cuerpo es de OTRO número: Meta recibe 200 y no se atiende
    expect(await waDeliver(hookPath, waText(forged, "Hola", "555000111222"))).toBe(200);
    // control: cuando su respuesta sale, todo lo anterior ya se habría procesado
    expect(await waDeliver(hookPath, waText(control, "Hola"))).toBe(200);
    await reply(control, 1);
    expect(await waTo(forged)).toHaveLength(0);
  });

  test("BAJA: confirmación fija; el cliente da de baja su número y aun así puede reservar", async () => {
    expect(await waDeliver(hookPath, waText(customerB, "baja"))).toBe(200);
    const out = await reply(customerB, 1);
    expect(out.text).toContain("no te enviaremos más avisos por WhatsApp");
    expect(out.authorization).toBe(`Bearer ${WA.token}`);
    expect(await waDeliver(hookPath, waText(customerB, `Quiero una mesa para 4 personas el ${dateB}`))).toBe(200);
    await expect.poll(async () => (await waTo(customerB)).map((m) => m.text).join("|"), { timeout: 30_000 }).toContain("Listo, tu mesa para 4 quedó confirmada.");
  });

  test("el cliente que escribe por WhatsApp reserva una mesa y queda con consentimiento", async () => {
    expect(await waDeliver(hookPath, waText(customerA, `Quiero una mesa para 4 personas el ${dateA}`))).toBe(200);
    await expect.poll(async () => (await waTo(customerA)).map((m) => m.text).join("|"), { timeout: 30_000 }).toContain("Listo, tu mesa para 4 quedó confirmada.");
    const db = admin();
    try {
      const r = await db.query(`SELECT whatsapp_optin_source, whatsapp_optout_at FROM customers WHERE phone_e164 = $1`, [`+${customerA}`]);
      expect(r.rows[0].whatsapp_optin_source).toBe("whatsapp_chat");
      expect(r.rows[0].whatsapp_optout_at).toBeNull();
    } finally {
      await db.end();
    }
  });

  test("el dueño activa el recordatorio con una plantilla y la marca aprobada con 'Verificar plantillas ahora'", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    // el recordatorio es el primer evento de la lista (los otros dos tienen sus propios campos con las mismas etiquetas)
    await expect(card(page).getByText("Sin verificar").first()).toBeVisible();
    const sw = card(page).getByLabel("Activado").first();
    if ((await sw.getAttribute("aria-checked")) !== "true") await sw.click();
    await card(page).getByLabel("Nombre de la plantilla").first().fill(WA_TEMPLATE);
    await card(page).getByLabel("Horas antes").fill("3");
    await card(page).getByRole("button", { name: "Guardar", exact: true }).first().click();
    await expect(page.getByText("Guardado.")).toBeVisible();

    // Meta aprueba la plantilla (el falso la tiene aprobada) y el dueño la verifica
    await fetch(`${META_FAKE}/__test/wa-template`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: WA_TEMPLATE, language: "es", status: "APPROVED" }) });
    await card(page).getByRole("button", { name: "Verificar plantillas ahora" }).click();
    await expect(page.getByText("Plantillas verificadas.")).toBeVisible();
    await expect(card(page).getByText("Aprobada", { exact: true })).toHaveCount(1);
    await shot(page, "whatsapp-plantillas");
  });

  test("dentro del plazo, el cliente con consentimiento recibe la PLANTILLA con sus cinco parámetros y sin teléfono ni correo", async () => {
    const start = await bookingStart(customerA);
    const before = (await waTemplateSends()).length;
    // "ahora" para el recordatorio: dos horas antes de la reserva (dentro de las 3 horas de anticipación, de día en el sitio)
    await waClock(new Date(start.getTime() - 2 * 3600_000));
    await expect.poll(async () => (await waTemplateSends()).length, { timeout: 30_000 }).toBe(before + 1);
    const sends = await waTo(customerA);
    const tpl = sends.find((m) => m.type === "template")!;
    expect(tpl.phoneNumberId).toBe(WA.phoneNumberId);
    expect(tpl.authorization).toBe(`Bearer ${WA.token}`);
    expect(tpl.template!.name).toBe(WA_TEMPLATE);
    expect(tpl.template!.language.code).toBe("es");
    const params = tpl.template!.components![0].parameters.map((p) => p.text);
    expect(tpl.template!.components![0].type).toBe("body");
    expect(params).toHaveLength(5);
    expect(params[0]).toBe("cliente"); // sin nombre guardado (WhatsApp solo trae el teléfono): el texto de respaldo, nunca el teléfono
    expect(params[1]).toBe("Mesa cena");
    expect(params[2]).toMatch(/^\p{L}+ \d{1,2} de \p{L}+$/u); // "miércoles 4 de noviembre"
    expect(params[3]).toMatch(/^\d{2}:\d{2}$/);
    expect(params[4]).toBe("Trattoria E2E");
    for (const p of params) {
      expect(p).not.toContain("@");
      expect(p).not.toContain("+");
      expect(p).not.toContain(customerA);
      expect(p).not.toMatch(/[\n\t]/);
    }
    // solo ese: los demás clientes del restaurante no tienen consentimiento
    expect((await waTemplateSends()).filter((m) => m.to !== customerA)).toHaveLength(0);
    // y no se repite en las pasadas siguientes
    await new Promise((r) => setTimeout(r, 5000));
    expect((await waTemplateSends()).length).toBe(before + 1);
  });

  test("'Avisos recientes' lo muestra y un estado de entrega del webhook lo actualiza (sin retroceder)", async ({ page }) => {
    const tpl = (await waTemplateSends()).find((m) => m.to === customerA)!;
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    const recent = card(page).getByRole("region", { name: "Avisos recientes" });
    await expect(recent.getByText("Enviado", { exact: true })).toHaveCount(1);
    await shot(page, "whatsapp-avisos");

    expect(await waDeliver(hookPath, waStatus(tpl.wamid, "delivered"))).toBe(200);
    await expect.poll(async () => {
      await page.reload();
      await openIntegration(page, "WhatsApp");
      await recent.getByRole("list").waitFor(); // la lista ya cargó (si no, el conteo sería de una lista aún vacía)
      return recent.getByText("Entregado", { exact: true }).count();
    }).toBeGreaterThan(0);
    // un "sent" tardío no lo hace retroceder
    expect(await waDeliver(hookPath, waStatus(tpl.wamid, "sent"))).toBe(200);
    // un estado firmado con otro secreto se rechaza
    expect(await waDeliver(hookPath, waStatus(tpl.wamid, "read"), { signature: "bad" })).toBe(401);
    await page.reload();
    await openIntegration(page, "WhatsApp");
    await expect(recent.getByText("Entregado", { exact: true })).toHaveCount(1);
  });

  test("el cliente que se dio de baja: su aviso se omite, no se le envía ninguna plantilla y 'ALTA' lo vuelve a habilitar", async ({ page }) => {
    const start = await bookingStart(customerB);
    await waClock(new Date(start.getTime() - 2 * 3600_000));
    const db = admin();
    try {
      await expect
        .poll(
          async () => {
            const r = await db.query(
              `SELECT r.state, r.skip_reason FROM booking_reminders r JOIN bookings b ON b.id = r.booking_id JOIN customers c ON c.id = b.customer_id WHERE c.phone_e164 = $1 AND r.event = 'booking_reminder'`,
              [`+${customerB}`],
            );
            return r.rows[0] ? `${r.rows[0].state}:${r.rows[0].skip_reason}` : null;
          },
          { timeout: 30_000 },
        )
        .toBe("skipped:no_consent");
      expect((await waTemplateSends()).filter((m) => m.to === customerB)).toHaveLength(0);

      // ALTA: confirmación fija y consentimiento de nuevo
      const before = (await waTo(customerB)).length;
      expect(await waDeliver(hookPath, waText(customerB, "ALTA"))).toBe(200);
      await expect.poll(async () => (await waTo(customerB)).length, { timeout: 20_000 }).toBe(before + 1);
      expect((await waTo(customerB))[before].text).toContain("volverás a recibir avisos por WhatsApp");
      const c = await db.query(`SELECT whatsapp_optin_at, whatsapp_optout_at FROM customers WHERE phone_e164 = $1`, [`+${customerB}`]);
      expect(c.rows[0].whatsapp_optin_at).not.toBeNull();
      expect(c.rows[0].whatsapp_optout_at).toBeNull();
    } finally {
      await db.end();
    }
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    await expect(card(page).getByRole("region", { name: "Avisos recientes" }).getByText("Omitido", { exact: true }).first()).toBeVisible();
    expect((await waTemplateSends()).filter((m) => m.to === customerB)).toHaveLength(0);
  });

  test("al regenerar la clave, la URL anterior deja de funcionar y la nueva sí", async ({ page }) => {
    await waClock(null);
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    await card(page).getByRole("button", { name: "Regenerar clave del webhook" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Regenerar clave del webhook" }).click();
    await expect(page.getByText("Clave regenerada.")).toBeVisible();
    const fresh = await readSetup(page);
    expect(fresh.path).not.toBe(hookPath);
    expect(fresh.token).not.toBe(verifyToken);

    const before = (await waState()).waSent.length;
    expect(await waDeliver(hookPath, waText(forged, "Hola"))).toBe(401);
    expect((await waState()).waSent).toHaveLength(before);
    expect(await waDeliver(fresh.path, waText(control, "Hola otra vez"))).toBe(200);
    await reply(control, 2);
    hookPath = fresh.path;
  });

  test("al desconectar, la fila queda sin conectar, los avisos se apagan y la URL ya no atiende", async ({ page }) => {
    await signIn(page, USERS.marco);
    await page.goto(`${CONSOLE}/integraciones`);
    await openIntegration(page, "WhatsApp");
    await card(page).getByRole("button", { name: "Desconectar" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Desconectar" }).click();
    await expect(page.getByText("WhatsApp desconectado.")).toBeVisible();
    await expect(card(page).getByText("Sin conectar", { exact: true })).toBeVisible();
    await expect(card(page).getByText("+56 2 2999 0001")).toHaveCount(0);
    const db = admin();
    try {
      const r = await db.query(`SELECT count(*)::int AS n FROM whatsapp_template_settings WHERE enabled`);
      expect(r.rows[0].n).toBe(0);
    } finally {
      await db.end();
    }
    const before = (await waState()).waSent.length;
    expect(await waDeliver(hookPath, waText(`5695${digits}`, "Hola"))).toBe(401);
    expect((await waState()).waSent).toHaveLength(before);
  });
});

// Inventario de vehículos de punta a punta: la dueña del Salón Aurora (con el módulo encendido por el servidor del e2e) importa un CSV
// con una fila inválida, deja ver precios con su aviso, un cliente pregunta por el chat (el LLM simulado llama a search_vehicles y
// repite lo que devolvió), la dueña marca la unidad como vendida y esa pregunta ya no la encuentra. Van en orden: comparten el inventario.
test.describe.serial("inventario de vehículos", () => {
  const MARK = "autos e2e";
  const DISCLAIMER = "Precios referenciales e2e, gastos de transferencia aparte.";
  const CSV = [
    "codigo;marca;modelo;version;ano;condicion;carroceria;combustible;transmision;kilometraje;color;precio;nota_precio;descripcion;sucursal",
    "E2E-1;Toyota;RAV4;LE;2019;usado;suv;bencina;automática;62000;Blanco;14.990.000;precio contado;Único dueño;Providencia",
    "E2E-2;Kia;Sportage;EX;2025;nuevo;suv;híbrido;automática;;Gris;25.000.000;;Garantía de fábrica;Providencia",
    "E2E-3;Toyota;Yaris;XLi;2018;usado;hatchback;bencina;manual;80000;Rojo;8.000.000;;Económico;Aurora Norte",
    "E2E-4;Mazda;CX-5;R;dosmil;usado;suv;bencina;automática;50000;Negro;13.000.000;;Fila con año inválido;Providencia",
  ].join("\r\n");

  async function ask(browser: Browser): Promise<Page> {
    const customer = await (await browser.newContext({ locale: "es-MX" })).newPage();
    await customer.goto(`${CHAT}/salon-aurora`);
    await expect(customer.getByRole("heading", { name: "Salón Aurora" })).toBeVisible();
    await customer.getByRole("textbox").fill(`Busco una SUV usada hasta 15 millones (${MARK})`);
    await customer.getByRole("button", { name: /enviar/i }).click();
    return customer;
  }

  test("la dueña importa un CSV: la vista previa marca la fila con error y se aplican solo las válidas", async ({ page }) => {
    await signIn(page, USERS.valeria);
    await page.getByRole("navigation").getByRole("link", { name: /^Inventario/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Inventario" })).toBeVisible();
    await page.getByRole("tab", { name: "Importar y exportar" }).click();
    await page.getByLabel("Archivo CSV").setInputFiles({ name: "inventario.csv", mimeType: "text/csv", buffer: Buffer.from(CSV, "utf-8") });
    await page.getByRole("radio", { name: /Solo las válidas/ }).check();
    await page.getByRole("button", { name: "Previsualizar" }).click();
    const preview = page.getByRole("region", { name: "Vista previa" });
    await expect(preview).toBeVisible();
    await expect(preview.getByRole("term").filter({ hasText: "Con error" })).toBeVisible();
    const errors = preview.getByRole("table", { name: "Errores de la importación" });
    await expect(errors).toBeVisible();
    await expect(errors.getByRole("row")).toHaveCount(2); // encabezado + la fila inválida
    await expect(errors.getByRole("cell", { name: "5", exact: true })).toBeVisible(); // fila 5 del archivo (encabezado = 1)

    await page.getByRole("button", { name: "Aplicar importación" }).click();
    await expect(page.getByText("Importación lista: 3 creadas y 0 actualizadas.")).toBeVisible();
    await expect(page.getByText("1 filas con error no se importaron.")).toBeVisible();

    await page.getByRole("tab", { name: "Unidades" }).click();
    const table = page.getByRole("table", { name: "Unidades del inventario" });
    for (const code of ["E2E-1", "E2E-2", "E2E-3"]) await expect(table.getByRole("rowheader", { name: code })).toBeVisible();
    await expect(table.getByRole("rowheader", { name: "E2E-4" })).toHaveCount(0);
    await expect(table.getByRole("row", { name: /E2E-1/ })).toContainText("$14.990.000");
  });

  test("ajustes: encender el inventario en el chat, mostrar precios y el aviso de precios", async ({ page }) => {
    await signIn(page, USERS.valeria);
    await page.goto(`${CONSOLE}/inventario`);
    await page.getByRole("tab", { name: "Ajustes" }).click();
    const enabled = page.getByRole("switch", { name: "Ofrecer el inventario en el chat" });
    await enabled.click();
    await expect(enabled).toBeChecked();
    await expect(page.getByRole("switch", { name: "Mostrar precios" })).toBeChecked();
    await page.getByLabel("Aviso de precios (español)").fill(DISCLAIMER);
    await page.getByRole("button", { name: "Guardar ajustes" }).click();
    await expect(page.getByText("Guardado.")).toBeVisible();
    await page.reload();
    await page.getByRole("tab", { name: "Ajustes" }).click();
    await expect(page.getByLabel("Aviso de precios (español)")).toHaveValue(DISCLAIMER);
  });

  test("el cliente pregunta por una SUV usada: el chat muestra la unidad con su precio formateado y el aviso", async ({ browser }) => {
    const customer = await ask(browser);
    const answer = customer.getByText(/Encontré 1 unidad/);
    await expect(answer).toBeVisible({ timeout: 15_000 });
    await expect(answer).toContainText("E2E-1: Toyota RAV4 2019, $14.990.000");
    await expect(answer).toContainText(DISCLAIMER);
    // las que no cumplen (nueva, hatchback, fila inválida) no aparecen
    await expect(answer).not.toContainText("Sportage");
    await expect(answer).not.toContainText("Yaris");
    await expect(answer).not.toContainText("CX-5");
    await customer.context().close();
  });

  test("el equipo ve el inventario y cambia el estado de una unidad, pero no ve Importar y exportar", async ({ page }) => {
    await signIn(page, USERS.camila);
    await page.getByRole("navigation").getByRole("link", { name: /^Inventario/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Inventario" })).toBeVisible();
    await expect(page.getByText("Solo un administrador edita el inventario.")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Importar y exportar" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Nueva unidad" })).toHaveCount(0);
    await page.getByLabel("Estado de E2E-3").selectOption({ label: "Apartado" });
    await expect(page.getByText("Estado actualizado.")).toBeVisible();
    await expect(page.getByRole("row", { name: /E2E-3/ })).toContainText("Apartado");
    // el equipo no llega a la importación ni por la dirección
    const status = await page.evaluate(
      async (csv) =>
        (await fetch("/api/merchant/vehicles/import/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ csv }) })).status,
      CSV,
    );
    expect(status).toBe(403);
  });

  test("la dueña marca la unidad como vendida y el agente deja de ofrecerla", async ({ page, browser }) => {
    await signIn(page, USERS.valeria);
    await page.goto(`${CONSOLE}/inventario`);
    await page.getByLabel("Estado de E2E-1").selectOption({ label: "Vendido" });
    await expect(page.getByText("Estado actualizado.")).toBeVisible();
    await expect(page.getByRole("row", { name: /E2E-1/ })).toContainText("Vendido");

    const customer = await ask(browser);
    await expect(customer.getByText("No tengo unidades disponibles que cumplan eso ahora.")).toBeVisible({ timeout: 15_000 });
    await expect(customer.getByText(/RAV4/)).toHaveCount(0);
    await customer.context().close();
  });

  test("sin el módulo no hay menú Inventario: ni el restaurante ni su ruta", async ({ page }) => {
    await signIn(page, USERS.marco);
    await expect(page.getByRole("navigation").getByRole("link", { name: /^Inventario/ })).toHaveCount(0);
    // la API lo confirma: las escrituras y la vista previa del CSV responden 409 sin el módulo (leer es inofensivo: no hay nada)
    const status = await page.evaluate(
      async () => (await fetch("/api/merchant/vehicles/import/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ csv: "codigo\r\n" }) })).status,
    );
    expect(status).toBe(409);
  });
});
