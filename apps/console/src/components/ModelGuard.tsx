import { useQuery } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import type { BookingModel, HideablePage, ModuleKey } from "@hablahora/contracts";
import type { ReactNode } from "react";
import { asBookingModel } from "../booking-model.js";

import { businessQuery } from "../queries.js";
import { useI18n } from "../i18n.js";
import { Loaded } from "./common.js";

/** El modelo de un negocio ya cargado; sin rubro, profesionales (como siempre). */
const modelOf = (b: { businessType?: { bookingModel?: unknown } }) => asBookingModel(b.businessType?.bookingModel ?? "staff");

/**
 * Páginas de un solo modelo de reserva (Equipo, Mesas, Habitaciones): en un negocio de otro
 * modelo la API respondería 409, así que la consola lleva al inicio en vez de mostrar un error.
 */
export function ModelOnly({ model, children }: { model: BookingModel; children: ReactNode }) {
  const { t } = useI18n();
  const business = useQuery(businessQuery);
  if (business.isPending) return <p className="text-muted">{t.common.loading}</p>;
  // sin poder leer el negocio la página muestra sus propios errores
  if (business.data && modelOf(business.data) !== model) return <Navigate to="/" replace />;
  return <>{children}</>;
}

/** Una página que según el modelo del negocio muestra una u otra (p. ej. la agenda por horas o el calendario de habitaciones). */
export function ByModel({ stay, other }: { stay: ReactNode; other: ReactNode }) {
  const business = useQuery(businessQuery);
  return <Loaded query={business}>{(b) => (modelOf(b) === "stay" ? <>{stay}</> : <>{other}</>)}</Loaded>;
}

/**
 * Páginas opcionales que el rubro puede ocultar del menú: por la dirección también llevan al inicio.
 * Es de experiencia, no de seguridad: la API no cambia. Mientras el negocio carga se espera; si no
 * se puede leer, la página muestra sus propios errores.
 */
export function PageVisible({ page, children }: { page: HideablePage; children: ReactNode }) {
  const { t } = useI18n();
  const business = useQuery(businessQuery);
  if (business.isPending) return <p className="text-muted">{t.common.loading}</p>;
  if (business.data?.businessType?.hiddenPages?.includes(page)) return <Navigate to="/" replace />;
  return <>{children}</>;
}

/**
 * Páginas de un módulo opcional (Pedidos, Menú): sin el módulo en `business.modules`, la dirección lleva
 * al inicio, igual que ModelOnly. Es de experiencia: la API sigue respondiendo por su cuenta.
 */
export function ModuleOnly({ module, children }: { module: ModuleKey; children: ReactNode }) {
  const { t } = useI18n();
  const business = useQuery(businessQuery);
  if (business.isPending) return <p className="text-muted">{t.common.loading}</p>;
  if (business.data && !business.data.modules?.includes(module)) return <Navigate to="/" replace />;
  return <>{children}</>;
}
