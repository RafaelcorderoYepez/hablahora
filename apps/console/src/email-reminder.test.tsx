// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, ME_ADMIN, ME_STAFF, mockApi, ONE_SITE, renderAt, sent, setupBrowser, type Handler } from "./test-api.js";

const SITE = ONE_SITE.items[0].id;
const R = "/api/merchant/email-reminders";
const POLICIES = { slotIntervalMin: 15, minLeadTimeMin: 60, maxAdvanceDays: 60, cancelCutoffMin: 240, autoConfirm: true, maxPartySize: null, pacingMaxCovers: null };

let setting: { configured: boolean; enabled: boolean; hoursBefore: number };
let recent: object[];

function api(extra: Record<string, Handler> = {}, me: object = ME_ADMIN) {
  mockApi({
    "GET /api/me": () => me,
    "GET /api/merchant/readiness": () => ({ ready: true, checks: [] }),
    "GET /api/merchant/business": () => ({ businessType: { bookingModel: "staff", hiddenPages: [] } }),
    "GET /api/merchant/policies": () => POLICIES,
    "GET /api/auth/organization/list": () => [],
    [`GET ${R}/${SITE}`]: () => setting,
    [`GET ${R}`]: () => recent,
    ...extra,
  });
}

beforeEach(() => {
  setupBrowser();
  setting = { configured: false, enabled: false, hoursBefore: 24 };
  recent = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("recordatorio por correo (Políticas)", () => {
  it("viene apagado con 24 horas; el administrador lo enciende, cambia las horas y guarda", async () => {
    api({ [`PUT ${R}/${SITE}`]: (b) => ({ configured: true, ...b }) });
    renderAt("/politicas");
    const toggle = await screen.findByRole("switch", { name: "Enviar el recordatorio por correo" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const hours = screen.getByLabelText("Horas antes de la cita") as HTMLInputElement;
    expect(hours.value).toBe("24");
    fireEvent.click(toggle);
    fireEvent.change(hours, { target: { value: "48" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar recordatorio" }));
    await waitFor(() => expect(sent("PUT", `${R}/${SITE}`)).toHaveLength(1));
    expect(sent("PUT", `${R}/${SITE}`)[0].body).toEqual({ enabled: true, hoursBefore: 48 });
  });

  it("no guarda horas fuera de 1 a 168", async () => {
    api({ [`PUT ${R}/${SITE}`]: (b) => b });
    renderAt("/politicas");
    const hours = (await screen.findByLabelText("Horas antes de la cita")) as HTMLInputElement;
    for (const bad of ["0", "169", "1.5", "abc", ""]) {
      fireEvent.change(hours, { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "Guardar recordatorio" }));
      expect(await screen.findByText("Escribe un número entero de 1 a 168.")).toBeTruthy();
    }
    expect(sent("PUT", `${R}/${SITE}`)).toHaveLength(0);
  });

  it("muestra el ajuste guardado y los avisos recientes sin datos del cliente", async () => {
    setting = { configured: true, enabled: true, hoursBefore: 72 };
    recent = [
      { id: "00000000-0000-4000-8000-0000000000b1", locationId: SITE, state: "sent", bookingStart: "2026-10-13T10:00", createdAt: "2026-10-12T16:00:00.000Z", reason: null },
      { id: "00000000-0000-4000-8000-0000000000b2", locationId: SITE, state: "skipped", bookingStart: "2026-10-14T11:30", createdAt: "2026-10-12T17:00:00.000Z", reason: "whatsapp_covers" },
      { id: "00000000-0000-4000-8000-0000000000b3", locationId: SITE, state: "failed", bookingStart: null, createdAt: "2026-10-12T18:00:00.000Z", reason: "clave_desconocida" },
    ];
    api();
    renderAt("/politicas");
    const toggle = await screen.findByRole("switch", { name: "Enviar el recordatorio por correo" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Horas antes de la cita") as HTMLInputElement).value).toBe("72");
    expect(await screen.findByText("Ya se le avisó por WhatsApp")).toBeTruthy();
    expect(screen.getByText("Enviado")).toBeTruthy();
    expect(screen.getByText("No se pudo enviar")).toBeTruthy(); // un motivo desconocido no se muestra tal cual
    expect(screen.queryByText("clave_desconocida")).toBeNull();
  });

  it("el equipo lo ve pero no puede cambiarlo", async () => {
    setting = { configured: true, enabled: true, hoursBefore: 24 };
    api({}, ME_STAFF);
    renderAt("/politicas");
    const toggle = await screen.findByRole("switch", { name: "Enviar el recordatorio por correo" });
    expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true").toBe(true);
    expect((screen.getByLabelText("Horas antes de la cita") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Guardar recordatorio" })).toBeNull();
  });

  it("si la lista de avisos no carga, el formulario sigue disponible", async () => {
    api({ [`GET ${R}`]: () => json({ error: "boom" }, 500) });
    renderAt("/politicas");
    expect(await screen.findByRole("switch", { name: "Enviar el recordatorio por correo" })).toBeTruthy();
    expect(screen.queryByText("Avisos recientes")).toBeNull();
  });

  it("en inglés", async () => {
    api({}, { ...ME_ADMIN, user: { ...ME_ADMIN.user, locale: "en" } });
    renderAt("/politicas");
    expect(await screen.findByRole("switch", { name: "Send the reminder by email" })).toBeTruthy();
    expect(screen.getByLabelText("Hours before the appointment")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save reminder" })).toBeTruthy();
  });
});
