/**
 * La marca de esta instalación, tal como la API la puso en el `index.html` (`<meta name="brand-…">`): se lee
 * una vez, sin pedir nada ni scripts en línea. Sin esas etiquetas (desarrollo con Vite, pruebas) queda HablaHora.
 */
export const DEFAULT_BRAND_NAME = "HablaHora";

function meta(name: string): string | null {
  if (typeof document === "undefined") return null;
  const v = document.querySelector(`meta[name="${name}"]`)?.getAttribute("content")?.trim();
  return v ? v : null;
}

export const brandName = (): string => meta("brand-name") ?? DEFAULT_BRAND_NAME;
/** URL del logo completo (horizontal), si la instalación trae uno propio */
export const brandLogoUrl = (): string | null => meta("brand-logo");
/** URL del ícono solo, si la instalación trae uno propio */
export const brandMarkUrl = (): string | null => meta("brand-mark");
/** ¿La instalación tiene nombre o logos propios? */
export const hasCustomBrand = (): boolean => brandName() !== DEFAULT_BRAND_NAME || !!brandLogoUrl() || !!brandMarkUrl();
