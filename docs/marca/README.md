# Marca HablaHora

Fuente de todo lo que identifica a HablaHora. Si buscas un logo, un color o una fuente, está aquí o en los lugares que indica
la sección "Dónde se usa". Una instalación para un tercero con otra marca se hace por configuración, nunca copiando esto.

## Archivos

| Archivo | Qué es |
|---|---|
| `identidad.html` | Hoja de marca: logotipo, paleta, tipografía, ejemplos del chat y la consola, y la voz. Ábrela en un navegador (carga las fuentes desde Google Fonts). |
| `hablahora-icon.svg` | El ícono en vectorial. Es el origen de todo lo demás: de él salen los PNG y el favicon. |
| `logo/hablahora-icono-fondo.png` | Ícono cuadrado 512×512 sobre fondo Bruma. El que se sube como logo del negocio (consola → Negocio → Logo). |
| `logo/hablahora-icono-transparente.png` | El mismo ícono 512×512 con fondo transparente. |
| `logo/hablahora-logotipo.png` y `@2x.png` | Ícono con la palabra "hablahora", 1100×300 y 2200×600, fondo transparente. Para documentos, firmas y presentaciones; **solo sobre fondos claros** (la palabra va en Tinta). No es para el chat: es muy ancho. |
| `generar-logos.mjs` | Regenera los PNG de `logo/` desde el SVG: `node docs/marca/generar-logos.mjs`. |

No hay logotipo en vectorial: la palabra usa la fuente Bricolage Grotesque y habría que convertir el texto a curvas con un editor de vectores.
La imagen de vista previa para redes (`og.png`) no está aquí: vive en `apps/web/public/` y se regenera con `npm run og -w @hablahora/web`.

## Color

| Nombre | Hex | Uso |
|---|---|---|
| Pacífico | `#0B6B6B` | Color principal: botones, enlaces, "hora" del logotipo (blanco encima 6,3:1) |
| Pacífico profundo | `#085453` | Hover y texto chico de marca sobre claro |
| Mandarina | `#F08A3C` | Solo detalles: el eje del reloj del logo, el foco, avisos nuevos. Nunca texto sobre claro |
| Tinta | `#13282B` | Texto principal; fondo del modo oscuro `#0E1B1D` |
| Bruma | `#F3F6F5` | Fondo del modo claro; superficies `#FAFCFB` |

En modo oscuro, el texto de marca pasa a `#5FC4BE`. Los colores de estado (confirmada, apartada, paso a humano, cancelada) son independientes
de la marca. Los valores exactos y los contrastes están en `packages/ui/src/styles.css`; nunca se escribe un hex suelto en un componente.

## Tipografía

- **Bricolage Grotesque** (700 y 800): títulos y logotipo.
- **Figtree** (400, 500 y 600): todo lo demás.

## Logotipo

Siempre en minúsculas y en una sola palabra: **hablahora**, con "habla" en el color del texto y "hora" en Pacífico. En textos corridos se escribe
**HablaHora**. El ícono es un globo de conversación con las manecillas de un reloj y un punto Mandarina en el eje.

## Dónde se usa

- Colores y fuentes: `packages/ui/src/styles.css`.
- Logo en los componentes: `packages/ui/src/logo.tsx` (`BrandMark`, `BrandWordmark`) y los `favicon.svg` de las apps.
- Nombre y fondos de los correos: `BRAND` en `packages/contracts/src/browser.ts`.
- Sitio público: `apps/web` (el logotipo va en SVG dentro del HTML).
- Logo del negocio HablaHora en el chat: se sube desde su consola (Negocio → Logo): PNG, JPEG o WebP, hasta 256 KB, mejor cuadrado.

## Reglas

- Es la marca del autor: no se agregan marcas de terceros ni logos de clientes a este repositorio.
- Cambiar el logo se hace en `hablahora-icon.svg`, `logo.tsx` y los `favicon.svg`; después se regeneran los PNG y la imagen para redes.
- La hoja `identidad.html` es de noviembre de 2026 y su pie dice "propuesta para aprobar antes de aplicarla al código": ya se aplicó.

## Redes sociales

Las publicaciones de Instagram (@hablahora.cl) están en `redes/`: las piezas (`publicaciones.html`), sus textos y calendario
(`textos.md`) y los PNG (`png/`), que se regeneran con `node docs/marca/redes/generar.mjs`.
