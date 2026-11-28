import type { BookingModel, HideablePage, ModuleKey } from "@hablahora/contracts";
import { useQuery } from "@tanstack/react-query";
import { businessQuery, roomsQuery, staffQuery, tablesQuery } from "./queries.js";

const MODELS = ["staff", "table", "stay"] as const satisfies readonly BookingModel[];

/** Un modelo que la consola conoce; cualquier otro valor es un error, no "profesionales". */
export function asBookingModel(value: unknown): BookingModel {
  if ((MODELS as readonly unknown[]).includes(value)) return value as BookingModel;
  throw new Error(`Modelo de reserva desconocido: ${String(value)}`);
}

/**
 * Cómo reserva este negocio: con profesionales ("staff"), mesas ("table") o habitaciones por noche
 * ("stay"); `undefined` mientras el negocio no carga (lo que la consola decide según el modelo espera).
 */
export function useBookingModelState(enabled = true): BookingModel | undefined {
  const model = useQuery({ ...businessQuery, enabled }).data?.businessType?.bookingModel;
  return model === undefined ? undefined : asBookingModel(model);
}

/** El modelo del negocio; sin cargar todavía, profesionales (el comportamiento de siempre). */
export function useBookingModel(enabled = true): BookingModel {
  return useBookingModelState(enabled) ?? "staff";
}

/** Quien atiende, sin importar si es un profesional, una mesa o una habitación (lo que la agenda y los servicios eligen). */
export interface Resource {
  id: string;
  name: string;
  active: boolean;
  locationIds: string[];
}

/**
 * Los recursos del negocio según su modelo: equipo, mesas o habitaciones. Solo se pide la lista que
 * corresponde (la API de los otros modelos responde 409). Mientras el negocio no carga, se asume
 * el equipo, como siempre.
 */
export function useResources(): Resource[] {
  const model = useBookingModel();
  const staff = useQuery({ ...staffQuery, enabled: model === "staff" }).data;
  const tables = useQuery({ ...tablesQuery, enabled: model === "table" }).data;
  const rooms = useQuery({ ...roomsQuery, enabled: model === "stay" }).data;
  return (model === "stay" ? rooms : model === "table" ? tables : staff) ?? [];
}

/** Las páginas opcionales que el rubro oculta; vacío mientras el negocio no carga (menú completo). */
export function useHiddenPages(enabled = true): readonly HideablePage[] {
  return useQuery({ ...businessQuery, enabled }).data?.businessType?.hiddenPages ?? [];
}

/**
 * Los módulos que tiene el negocio (`business.modules`); vacío mientras el negocio no carga, de modo que
 * las páginas de un módulo opcional (Pedidos, Menú) no aparecen hasta saber que existe.
 */
export function useModules(enabled = true): readonly ModuleKey[] {
  return useQuery({ ...businessQuery, enabled }).data?.modules ?? [];
}
