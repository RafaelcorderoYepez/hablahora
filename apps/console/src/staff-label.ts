import { useQuery } from "@tanstack/react-query";
import { useI18n } from "./i18n.js";
import { businessQuery } from "./queries.js";

/**
 * Cómo se llama a quien atiende en este negocio ("Estilista", "Mesa"…), en el idioma de la
 * consola. Mientras el negocio no carga, el texto de siempre ("Profesional"). `custom` indica
 * que viene del rubro: las páginas que ya tienen otro título (p. ej. "Equipo") lo conservan si no.
 */
export function useStaffLabel(): { one: string; other: string; custom: boolean } {
  const { locale } = useI18n();
  const label = useQuery(businessQuery).data?.businessType?.staffLabel?.[locale];
  if (label) return { ...label, custom: true };
  return locale === "en" ? { one: "Professional", other: "Professionals", custom: false } : { one: "Profesional", other: "Profesionales", custom: false };
}
