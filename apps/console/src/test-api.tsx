import { createMemoryHistory } from "@tanstack/react-router";
import { configure, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { App } from "./App.js";
import { forgetSite } from "./site.js";

// API simulada para los tests de la consola: responde por "MÉTODO /ruta" y guarda lo recibido.

/**
 * Espera máxima de `findBy*` y `waitFor` en los tests de la consola. El valor por defecto (1 s) se queda corto cuando el
 * equipo está ocupado (la ruta carga perezosa, las consultas y los `getByRole` sobre un DOM grande son lentos): el test
 * fallaba sin que nada estuviera mal. Solo alarga lo que espera; no cambia lo que se comprueba. Va por debajo del
 * `testTimeout` de Vitest (20 s) para que un fallo real se vea como fallo de la comprobación y no como tiempo agotado.
 */
export const ASYNC_TIMEOUT_MS = 10_000;
configure({ asyncUtilTimeout: ASYNC_TIMEOUT_MS });

export type Handler = (body: any, url: URL) => Response | object | Promise<Response | object>;

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export let calls: { method: string; path: string; body: any; url: URL; site: string | null }[] = [];

/** Un negocio con un solo sitio (sin selector ni filtros de sitio), salvo que el test diga otra cosa. */
export const ONE_SITE = {
  items: [{ id: "00000000-0000-4000-8000-000000000002", name: "Brickell", address: null, webChatSlug: "salon-aurora", chatEnabled: true }],
  maxLocations: 1,
};

export function mockApi(routes: Record<string, Handler>) {
  calls = [];
  routes = { "GET /api/merchant/locations": () => ONE_SITE, ...routes };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(req ? req.url : String(input), "http://localhost:3000");
      const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
      const raw = init?.body ?? (req && method !== "GET" ? await req.text() : undefined);
      // JSON, o el archivo tal cual (subir el logo)
      const body = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : undefined;
      // el sitio elegido en la consola (encabezado x-location-id)
      const site = new Headers(init?.headers ?? req?.headers).get("x-location-id");
      calls.push({ method, path: url.pathname, body, url, site });
      const handler = routes[`${method} ${url.pathname}`];
      if (!handler) return json({ error: "not_found" }, 404);
      const out = await handler(body, url);
      return out instanceof Response ? out : out === undefined ? new Response(null, { status: 204 }) : json(out);
    }),
  );
}

export const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

export const renderAt = (path: string) => render(<App history={createMemoryHistory({ initialEntries: [path] })} />);

export const ME_ADMIN = {
  user: { id: "u-valeria", name: "Valeria Ríos", email: "valeria@salon-aurora.test", locale: null },
  platformAdmin: false,
  business: { tenantId: "t1", organizationId: "org1", name: "Salón Aurora", role: "merchant_admin", status: "active" },
};

export const ME_STAFF = {
  ...ME_ADMIN,
  user: { id: "u-camila", name: "Camila", email: "camila@salon-aurora.test", locale: null },
  business: { ...ME_ADMIN.business, role: "merchant_staff" },
};

/** Lo que el navegador simulado necesita en cada test. */
export function setupBrowser() {
  // jsdom no trae ResizeObserver (lo usan los componentes de Radix)
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  localStorage.clear();
  forgetSite();
  Object.defineProperty(navigator, "languages", { value: ["es-MX"], configurable: true });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
}

/** Integraciones es un acordeón cerrado: abre la sección cuyo encabezado empieza con ese nombre (si aparece; si no, no hace nada). */
export async function openSection(name: string) {
  try {
    const header = await screen.findByRole("button", { name: new RegExp(`^${name}`) }, { timeout: 8000 });
    if (header.getAttribute("aria-expanded") !== "true") fireEvent.click(header);
  } catch {
    // sin esa sección (no configurada, o la consulta falló): el test lo comprueba
  }
}
