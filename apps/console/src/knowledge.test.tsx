// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const BRICKELL = "00000000-0000-4000-8000-000000000002";
const CORAL = "00000000-0000-4000-8000-000000000003";
const TWO_SITES = {
  items: [
    { id: BRICKELL, name: "Brickell", address: null, webChatSlug: "salon-aurora", chatEnabled: true },
    { id: CORAL, name: "Coral Gables", address: null, webChatSlug: null, chatEnabled: false },
  ],
  maxLocations: 3,
};

const source = (over: Record<string, unknown> = {}) => ({
  id: "00000000-0000-4000-8000-0000000000a1",
  kind: "note",
  title: "Políticas de cancelación",
  locationId: null,
  status: "ready",
  error: null,
  url: null,
  filename: null,
  mime: null,
  sourceBytes: null,
  charCount: 1200,
  chunkCount: 2,
  autoSync: false,
  lastSyncedAt: "2026-11-20T15:30:00.000Z",
  nextSyncAt: null,
  syncFailures: 0,
  createdAt: "2026-11-20T15:30:00.000Z",
  updatedAt: "2026-11-20T15:30:00.000Z",
  ...over,
});

const NOTE = source();
const LINK = source({ id: "00000000-0000-4000-8000-0000000000a2", kind: "link", title: "Carta en línea", url: "https://ejemplo.cl/carta", autoSync: true, locationId: CORAL });
const FILE = source({ id: "00000000-0000-4000-8000-0000000000a3", kind: "file", title: "Carta.pdf", filename: "Carta.pdf", status: "processing", charCount: 0, chunkCount: 0, lastSyncedAt: null });
const BROKEN = source({ id: "00000000-0000-4000-8000-0000000000a4", kind: "link", title: "Enlace caído", url: "https://ejemplo.cl/caido", status: "failed", error: "No pudimos leer la página.", syncFailures: 1 });
const BROKEN_NEW = source({ id: "00000000-0000-4000-8000-0000000000a5", kind: "file", title: "Roto.pdf", status: "failed", error: "El PDF no tiene texto.", charCount: 0, chunkCount: 0 });

function api(extra: Record<string, Handler> = {}, opts: { me?: object; items?: unknown[]; maxSources?: number | null; sites?: boolean } = {}) {
  mockApi({
    "GET /api/me": () => opts.me ?? ME_ADMIN,
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    ...(opts.sites ? { "GET /api/merchant/locations": () => TWO_SITES } : {}),
    "GET /api/merchant/knowledge": () => ({ items: opts.items ?? [NOTE, LINK], maxSources: opts.maxSources === undefined ? 5 : opts.maxSources }),
    "GET /api/auth/organization/list": () => [],
    ...extra,
  });
}

const listCalls = () => sent("GET", "/api/merchant/knowledge").length;

beforeEach(setupBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("conocimiento: lista", () => {
  it("muestra fuentes con tipo, alcance, estado, conteos y el uso del plan", async () => {
    api({}, { items: [NOTE, LINK, FILE, BROKEN, BROKEN_NEW], sites: true });
    renderAt("/conocimiento");
    expect(await screen.findByRole("heading", { name: "Conocimiento", level: 1 })).toBeTruthy();
    expect(await screen.findByText("Políticas de cancelación")).toBeTruthy();
    expect(screen.getByText("5 de 5 fuentes")).toBeTruthy();
    expect(screen.getByText("Llegaste al límite de fuentes de tu plan. Elimina alguna o escríbenos para cambiar de plan.")).toBeTruthy();
    expect(screen.getAllByText("Coral Gables").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Todos los sitios").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Lista")).toHaveLength(2);
    expect(screen.getByText("Procesando")).toBeTruthy();
    expect(screen.getAllByText("Con error")).toHaveLength(2);
    expect(screen.getAllByText(/1\.?200 caracteres/).length).toBeGreaterThan(0);
    expect(screen.getAllByText("2 fragmentos").length).toBeGreaterThan(0);
    // un enlace con lectura anterior sigue sirviendo; un archivo roto no
    expect(screen.getByText(/No pudimos leer la página\. Sigue usando la última lectura\./)).toBeTruthy();
    expect(screen.getByText(/El PDF no tiene texto\. El agente no la usa\./)).toBeTruthy();
    // al pie del límite, no se puede agregar
    expect((screen.getByRole("button", { name: "Subir archivo" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("sin límite en el plan, lo dice; el filtro por sitio deja las del sitio y las de toda la empresa", async () => {
    api({}, { items: [NOTE, LINK], maxSources: null, sites: true });
    renderAt("/conocimiento");
    expect(await screen.findByText("2 fuentes (sin límite en tu plan)")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Sitio"), { target: { value: BRICKELL } });
    expect(screen.getByText("Políticas de cancelación")).toBeTruthy();
    expect(screen.queryByText("Carta en línea")).toBeNull();
    fireEvent.change(screen.getByLabelText("Sitio"), { target: { value: CORAL } });
    expect(screen.getByText("Carta en línea")).toBeTruthy();
  });

  it("sin fuentes, invita a agregar", async () => {
    api({}, { items: [] });
    renderAt("/conocimiento");
    expect(await screen.findByText(/Todavía no hay fuentes/)).toBeTruthy();
  });

  it("está en el menú, justo después de Agente", async () => {
    api();
    renderAt("/conocimiento");
    const nav = await screen.findByRole("navigation", { name: "Menú" });
    const names = within(nav).getAllByRole("link").map((l) => l.textContent);
    expect(names[names.indexOf("Agente") + 1]).toBe("Conocimiento");
  });

  it("también en inglés", async () => {
    Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
    api({}, { items: [NOTE, FILE] });
    renderAt("/conocimiento");
    expect(await screen.findByRole("heading", { name: "Knowledge", level: 1 })).toBeTruthy();
    expect(await screen.findByText("2 of 5 sources")).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText("Processing")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "File" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upload file" })).toBeTruthy();
  });
});

describe("conocimiento: estado en vivo", () => {
  it("vuelve a pedir la lista cada 2 s mientras algo se procesa y se detiene al terminar", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state = [FILE];
    api({ "GET /api/merchant/knowledge": () => ({ items: state, maxSources: 5 }) });
    renderAt("/conocimiento");
    expect(await screen.findByText("Procesando")).toBeTruthy();
    const before = listCalls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(listCalls()).toBeGreaterThan(before);
    state = [{ ...FILE, status: "ready", charCount: 900, chunkCount: 2 } as typeof FILE];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByText("Lista")).toBeTruthy();
    const after = listCalls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(listCalls()).toBe(after);
  });

  it("si nada se procesa, no consulta de nuevo", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api();
    renderAt("/conocimiento");
    await screen.findByText("Políticas de cancelación");
    const before = listCalls();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(listCalls()).toBe(before);
  });
});

describe("conocimiento: agregar", () => {
  it("texto: valida, cuenta caracteres y lo envía con el sitio elegido", async () => {
    api({ "POST /api/merchant/knowledge/notes": (b) => json(source({ ...b }), 201) }, { sites: true, items: [] });
    renderAt("/conocimiento");
    fireEvent.click(await screen.findByRole("tab", { name: "Texto" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar texto" }));
    expect(await screen.findByText("Escribe el título.")).toBeTruthy();
    expect(screen.getByText("Escribe el texto.")).toBeTruthy();
    expect(sent("POST", "/api/merchant/knowledge/notes")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Título"), { target: { value: "Horarios de feriados" } });
    fireEvent.change(screen.getByLabelText("Texto", { selector: "textarea" }), { target: { value: "Cerramos el 25 de diciembre." } });
    expect(screen.getByText("28 de 400.000 caracteres")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("¿Dónde la usa el agente?"), { target: { value: CORAL } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar texto" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/knowledge/notes")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/knowledge/notes")[0].body).toEqual({ title: "Horarios de feriados", text: "Cerramos el 25 de diciembre.", locationId: CORAL });
    expect(await screen.findByText("Texto agregado.")).toBeTruthy();
    expect((screen.getByLabelText("Título") as HTMLInputElement).value).toBe("");
  });

  it("enlace: valida la dirección y envía la sincronización automática", async () => {
    api({ "POST /api/merchant/knowledge/links": (b) => json(source({ kind: "link", ...b }), 202) });
    renderAt("/conocimiento");
    fireEvent.click(await screen.findByRole("tab", { name: "Enlace" }));
    expect(screen.getByText(/enlaces públicos de Google Docs/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Dirección web"), { target: { value: "ftp://x.cl/a" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar enlace" }));
    expect(await screen.findByText(/Escribe una dirección válida/)).toBeTruthy();
    expect(sent("POST", "/api/merchant/knowledge/links")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Dirección web"), { target: { value: "https://ejemplo.cl/carta" } });
    fireEvent.click(screen.getByRole("switch", { name: "Volver a leerlo cada día" }));
    fireEvent.click(screen.getByRole("button", { name: "Agregar enlace" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/knowledge/links")).toHaveLength(1));
    expect(sent("POST", "/api/merchant/knowledge/links")[0].body).toEqual({ url: "https://ejemplo.cl/carta", autoSync: false });
  });

  it("un enlace bloqueado se explica", async () => {
    api({ "POST /api/merchant/knowledge/links": () => json({ error: "unprocessable", reason: "knowledge_url_blocked", message: "x" }, 422) });
    renderAt("/conocimiento");
    fireEvent.click(await screen.findByRole("tab", { name: "Enlace" }));
    fireEvent.change(screen.getByLabelText("Dirección web"), { target: { value: "https://10.0.0.1/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar enlace" }));
    expect(await screen.findByText("Esa dirección no se puede leer. Usa una página pública.")).toBeTruthy();
  });

  it("archivo: sube el contenido tal cual con su tipo, el nombre y el título", async () => {
    api({ "POST /api/merchant/knowledge/files": () => json(FILE, 202) });
    renderAt("/conocimiento");
    const input = (await screen.findByLabelText("Archivo", { selector: "input" })) as HTMLInputElement;
    const file = new File(["# Carta\nPizza"], "carta.md", { type: "" });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText("Título (opcional)"), { target: { value: "La carta" } });
    fireEvent.click(screen.getByRole("button", { name: "Subir archivo" }));
    await waitFor(() => expect(sent("POST", "/api/merchant/knowledge/files")).toHaveLength(1));
    const call = sent("POST", "/api/merchant/knowledge/files")[0];
    expect(call.url.searchParams.get("filename")).toBe("carta.md");
    expect(call.url.searchParams.get("title")).toBe("La carta");
    expect(call.url.searchParams.has("locationId")).toBe(false);
    expect(call.body).toBeInstanceOf(File);
    expect((call.body as File).type).toBe("text/markdown");
    expect(await screen.findByText("Archivo recibido. Lo estamos leyendo.")).toBeTruthy();
  });

  it("archivo: rechaza en el navegador un formato no admitido o uno de más de 10 MB", async () => {
    api();
    renderAt("/conocimiento");
    const input = (await screen.findByLabelText("Archivo", { selector: "input" })) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["x"], "foto.png", { type: "image/png" })] } });
    expect(await screen.findByText(/Ese formato no se puede leer/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Subir archivo" }));

    const big = new File(["x"], "enorme.pdf", { type: "application/pdf" });
    Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByText("El archivo pesa más de 10 MB.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Subir archivo" }));
    expect(sent("POST", "/api/merchant/knowledge/files")).toHaveLength(0);
  });

  it("al límite del plan, la API responde y la consola lo explica", async () => {
    api({ "POST /api/merchant/knowledge/notes": () => json({ error: "conflict", reason: "plan_limit_knowledge", message: "x" }, 409) });
    renderAt("/conocimiento");
    fireEvent.click(await screen.findByRole("tab", { name: "Texto" }));
    fireEvent.change(screen.getByLabelText("Título"), { target: { value: "A" } });
    fireEvent.change(screen.getByLabelText("Texto", { selector: "textarea" }), { target: { value: "B" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar texto" }));
    expect(await screen.findByText(/Llegaste al límite de fuentes de tu plan/)).toBeTruthy();
  });

  it("el staff solo lee: sin formularios ni acciones de cambio, pero puede ver el texto", async () => {
    api({}, { me: ME_STAFF });
    renderAt("/conocimiento");
    expect(await screen.findByText("Carta en línea")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Archivo" })).toBeNull();
    for (const name of ["Editar", "Eliminar", "Volver a leer"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Ver texto" })).toHaveLength(2);
    expect(sent("GET", `/api/merchant/knowledge/${NOTE.id}/text`)).toHaveLength(0);
    expect(screen.getByText(/Eres staff|You're staff|puedes ver/i)).toBeTruthy();
  });
});

describe("conocimiento: una fuente", () => {
  it("ver el texto extraído, con aviso y paginación", async () => {
    const page = (offset: number, text: string) => ({ ...NOTE, text: { text, offset, total: 25_000 } });
    api({
      "GET /api/merchant/knowledge/:id": () => ({}),
      [`GET /api/merchant/knowledge/${NOTE.id}`]: (_b, url) =>
        Number(url.searchParams.get("offset")) === 0 ? page(0, "A".repeat(20_000)) : page(20_000, "B".repeat(5_000)),
    });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Ver texto" }))[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Esto es lo que lee el agente. Revisa que no incluya instrucciones ajenas.")).toBeTruthy();
    expect(await within(dialog).findByText("Mostrando 20.000 de 25.000 caracteres")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cargar más" }));
    expect(await within(dialog).findByText("Mostrando 25.000 de 25.000 caracteres")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Cargar más" })).toBeNull();
    expect(sent("GET", `/api/merchant/knowledge/${NOTE.id}`).map((c) => c.url.searchParams.get("offset"))).toEqual(["0", "20000"]);
  });

  it("editar título y alcance", async () => {
    api({ [`GET /api/merchant/knowledge/${NOTE.id}/text`]: () => ({ text: "Texto" }), [`PATCH /api/merchant/knowledge/${NOTE.id}`]: (b) => ({ ...NOTE, ...b }) }, { sites: true });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[0]);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect((within(dialog).getByLabelText("Texto") as HTMLTextAreaElement).value).toBe("Texto"));
    fireEvent.change(within(dialog).getByLabelText("Título"), { target: { value: "Cancelaciones" } });
    fireEvent.change(within(dialog).getByLabelText("¿Dónde la usa el agente?"), { target: { value: BRICKELL } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)[0].body).toEqual({ title: "Cancelaciones", locationId: BRICKELL });
    expect(await screen.findByText("Fuente actualizada.")).toBeTruthy();
  });

  it("editar una nota: el texto llega precargado y solo se envía lo que cambió", async () => {
    const TEXT = "Primera línea con ñ y acentos.\n\nSegundo párrafo.";
    api({
      [`GET /api/merchant/knowledge/${NOTE.id}/text`]: () => ({ text: TEXT }),
      [`PATCH /api/merchant/knowledge/${NOTE.id}`]: (b) => ({ ...NOTE, ...b, charCount: 5 }),
    });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[0]);
    const dialog = await screen.findByRole("dialog");
    const box = (await within(dialog).findByLabelText("Texto")) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe(TEXT));
    expect(within(dialog).getByText(`${TEXT.length} de 400.000 caracteres`)).toBeTruthy();
    // sin cambios: no se envía nada
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(0);

    const listBefore = listCalls();
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[0]);
    const d2 = await screen.findByRole("dialog");
    const box2 = (await within(d2).findByLabelText("Texto")) as HTMLTextAreaElement;
    await waitFor(() => expect(box2.value).toBe(TEXT));
    fireEvent.change(box2, { target: { value: "Solo esto" } });
    fireEvent.click(within(d2).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)[0].body).toEqual({ text: "Solo esto" });
    expect(await screen.findByText("Fuente actualizada.")).toBeTruthy();
    await waitFor(() => expect(listCalls()).toBeGreaterThan(listBefore));
  });

  it("editar una nota: texto vacío no se envía; si el texto no carga, avisa", async () => {
    api({ [`GET /api/merchant/knowledge/${NOTE.id}/text`]: () => ({ text: "Algo" }) });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[0]);
    const dialog = await screen.findByRole("dialog");
    const box = (await within(dialog).findByLabelText("Texto")) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("Algo"));
    fireEvent.change(box, { target: { value: "  \n " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe el texto.")).toBeTruthy();
    expect(sent("PATCH", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(0);
    cleanup();

    api({ [`GET /api/merchant/knowledge/${NOTE.id}/text`]: () => json({ error: "x", message: "x" }, 500) });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[0]);
    expect(await screen.findByText("No pudimos cargar el texto. Cierra e inténtalo de nuevo.", {}, { timeout: 4000 })).toBeTruthy();
  });

  it("un enlace o un archivo no tienen campo de texto ni lo piden", async () => {
    api({ [`PATCH /api/merchant/knowledge/${LINK.id}`]: (b) => ({ ...LINK, ...b }) });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Editar" }))[1]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Texto")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Título"), { target: { value: "Carta nueva" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PATCH", `/api/merchant/knowledge/${LINK.id}`)).toHaveLength(1));
    expect(sent("PATCH", `/api/merchant/knowledge/${LINK.id}`)[0].body).toEqual({ title: "Carta nueva" });
    expect(sent("GET", `/api/merchant/knowledge/${LINK.id}/text`)).toHaveLength(0);
  });

  it("editar una nota en inglés", async () => {
    Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
    api({ [`GET /api/merchant/knowledge/${NOTE.id}/text`]: () => ({ text: "Opening hours" }) });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]);
    const dialog = await screen.findByRole("dialog");
    const box = (await within(dialog).findByLabelText("Text")) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("Opening hours"));
    expect(within(dialog).getByText("13 of 400,000 characters")).toBeTruthy();
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.change(box, { target: { value: " " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Write the text.")).toBeTruthy();
  });

  it("volver a leer: solo enlaces, deshabilitado mientras se procesa", async () => {
    const processingLink = { ...LINK, status: "processing" };
    api({ [`POST /api/merchant/knowledge/${LINK.id}/resync`]: () => json({ ...LINK, status: "processing" }, 202) }, { items: [NOTE, LINK, processingLink && { ...processingLink, id: "00000000-0000-4000-8000-0000000000b1", title: "Leyendo" }] });
    renderAt("/conocimiento");
    const buttons = await screen.findAllByRole("button", { name: "Volver a leer" });
    expect(buttons).toHaveLength(2); // la nota no tiene
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(sent("POST", `/api/merchant/knowledge/${LINK.id}/resync`)).toHaveLength(1));
    expect(await screen.findByText("Volviendo a leer el enlace.")).toBeTruthy();
  });

  it("un 409 al volver a leer se explica", async () => {
    api({ [`POST /api/merchant/knowledge/${LINK.id}/resync`]: () => json({ error: "conflict", reason: "knowledge_processing", message: "x" }, 409) });
    renderAt("/conocimiento");
    fireEvent.click(await screen.findByRole("button", { name: "Volver a leer" }));
    expect(await screen.findByText("La fuente se está leyendo. Espera a que termine.")).toBeTruthy();
  });

  it("eliminar pide confirmación", async () => {
    api({ [`DELETE /api/merchant/knowledge/${NOTE.id}`]: () => undefined as unknown as object });
    renderAt("/conocimiento");
    fireEvent.click((await screen.findAllByRole("button", { name: "Eliminar" }))[0]);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText('¿Eliminar "Políticas de cancelación"?')).toBeTruthy();
    expect(sent("DELETE", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Eliminar" }));
    await waitFor(() => expect(sent("DELETE", `/api/merchant/knowledge/${NOTE.id}`)).toHaveLength(1));
    expect(await screen.findByText("Fuente eliminada.")).toBeTruthy();
  });
});

describe("conocimiento: otras páginas", () => {
  it("Agente remite a Conocimiento para los documentos largos", async () => {
    api({
      "GET /api/merchant/business": () => ({ agentTone: "warm", agentInstructions: "", agentInstructionsEn: null, agentHandoff: null, agentHandoffEn: null, name: "Salón Aurora" }),
    });
    renderAt("/agente");
    const note = (await screen.findByText(/Los documentos largos/)) as HTMLElement;
    const link = within(note).getByRole("link", { name: "Conocimiento" });
    expect(link.getAttribute("href")).toBe("/conocimiento");
  });

  it("Planes: el campo de fuentes de conocimiento se lista y se guarda (vacío = sin límite)", async () => {
    mockApi({
      "GET /api/me": () => ({ ...ME_ADMIN, platformAdmin: true, business: null }),
      "GET /api/platform/plans": () => [
        { id: "00000000-0000-4000-8000-0000000000c1", name: "Inicial", maxConversationsPerMonth: 300, maxActiveStaff: 3, maxLocations: 1, maxKnowledgeSources: 5, isDefault: true, businesses: 0 },
      ],
      "PUT /api/platform/plans/00000000-0000-4000-8000-0000000000c1": (b) => ({ id: "x", businesses: 0, ...b }),
      "GET /api/auth/organization/list": () => [],
    });
    renderAt("/plataforma/planes");
    expect(await screen.findByText(/Fuentes de conocimiento:/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Editar" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Fuentes de conocimiento") as HTMLInputElement).value).toBe("5");
    fireEvent.change(within(dialog).getByLabelText("Fuentes de conocimiento"), { target: { value: "abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    expect(await within(dialog).findByText("Escribe un número entero mayor que 0.")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Fuentes de conocimiento"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(sent("PUT", "/api/platform/plans/00000000-0000-4000-8000-0000000000c1")).toHaveLength(1));
    expect(sent("PUT", "/api/platform/plans/00000000-0000-4000-8000-0000000000c1")[0].body).toMatchObject({ maxKnowledgeSources: null, maxLocations: 1 });
  });
});
