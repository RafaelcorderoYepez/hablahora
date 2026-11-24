import { useQuery } from "@tanstack/react-query";
import type { BookingModel } from "@hablahora/contracts";
import { businessQuery, staffQuery, tablesQuery } from "./queries.js";

/** Cómo reserva este negocio: con profesionales ("staff") o con mesas ("table"). Sin cargar, profesionales. */
export function useBookingModel(enabled = true): BookingModel {
  return useQuery({ ...businessQuery, enabled }).data?.businessType?.bookingModel ?? "staff";
}

/** Quien atiende, sin importar si es un profesional o una mesa (lo que la agenda y los servicios eligen). */
export interface Resource {
  id: string;
  name: string;
  active: boolean;
  locationIds: string[];
}

/**
 * Los recursos del negocio según su modelo: mesas o equipo. Solo se pide la lista que corresponde
 * (la API de mesas responde 409 en un negocio de profesionales). Mientras el negocio no carga,
 * se asume el equipo, como siempre.
 */
export function useResources(): Resource[] {
  const model = useBookingModel();
  const staff = useQuery({ ...staffQuery, enabled: model === "staff" }).data;
  const tables = useQuery({ ...tablesQuery, enabled: model === "table" }).data;
  return (model === "table" ? tables : staff) ?? [];
}
