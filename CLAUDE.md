# HablaHora — contexto para Claude Code

Plataforma SaaS multitenant con un agente de IA que atiende a los clientes de cada
negocio por chat. A largo plazo: varios canales (web, WhatsApp, voz, app) y varios
servicios (horas, mesas, cupos compartidos, pedidos). Mercado inicial: Chile (dominio
`hablahora.cl`), con la arquitectura lista para EE.UU.; bilingüe español/inglés.

**Este repositorio es solo HablaHora.** Existen otros proyectos del mismo autor con
sus propios repositorios. No traer código, nombres, esquemas ni decisiones de ellos, ni
asumir que comparten algo, salvo que se indique explícitamente.

**Marca:** HablaHora es el producto del autor. Una instalación para un tercero con otra marca
se hace por configuración (colores, logo, nombre), nunca con una copia del código; no se
agregan marcas de terceros al repositorio mientras no exista ese acuerdo.
El mecanismo ya existe (`apps/api/src/brand.ts`, variables `BRAND_*` y una carpeta `BRAND_DIR` **fuera del repositorio**; README "Instalaciones con otra marca"):
lo que lleva el nombre de la marca (correos, título, logo, textos de la consola) sale de ahí, no de un literal "HablaHora"; los tests usan una marca ficticia ("Marca de Prueba").

**Versión en construcción: v1.** Reserva de horas con profesionales, de mesas o de
habitaciones por noche (según el rubro del negocio), canal de chat web (más Instagram, ver abajo), consola del owner y consola del merchant. El plan, los hitos y lo que
queda fuera están en `docs/PLAN-v1.md`. Trabajar un hito a la vez, en orden, y
marcarlo al terminar. No construir nada que el plan deje para después, **salvo Pedidos para restaurantes, Google Calendar y la base de canales de mensajería con
Instagram (mensajes directos), que el dueño adelantó por decisión propia** (ramas `feature/pedidos`, `feature/google-calendar` y
`feature/canales-meta`, planes aprobados aparte; ver "Pedidos (convenciones)", "Google Calendar (convenciones)" y "Canales de mensajería (convenciones)"). El **Inventario de vehículos** (rubro automotora) también lo adelantó el dueño (rama `feature/automotora`; ver "Inventario de vehículos (convenciones)").

## Decisiones de arquitectura (no cambiar sin hablarlo)

- **Una sola aplicación, separada por capacidad, no por tipo de negocio.**
  Citas, mesas y estadías son el mismo motor (recurso + horario + capacidad); la estadía
  (`stay`, alojamiento) reserva una habitación por noches contadas por fecha, con el precio por
  noche congelado y el total calculado en el servidor. Los rubros son datos
  (tabla `business_types`, editada en Plataforma → Rubros): definen el modelo de reserva
  (`staff`, `table` o `stay`), horario, políticas, servicios y mesas o habitaciones de partida;
  no hay rubros en el código. Pedidos y el Inventario de vehículos son otros módulos (`tenants.modules`: `orders`, `vehicles`), no rubros (ver "Pedidos (convenciones)" e "Inventario de vehículos (convenciones)"; el rubro Automotora es un dato que trae el módulo). El menú de la consola también es dato del rubro: `business_types.hidden_pages`
  oculta páginas opcionales (`HIDEABLE_PAGES` en contracts: métricas, políticas, conocimiento; Horario y Chat web no, porque el chat los necesita)
  con `PageVisible` y el filtro de `AppShell`. **Ocultar no es desactivar:** solo cambia el menú y el acceso por
  URL de la consola; la API y la función siguen activas. Una página opcional nueva se agrega a esa lista, a la
  migración (CHECK) y a `OPTIONAL_PAGE` de `AppShell`.
- **Monolito modular en TypeScript + PostgreSQL.** Separar servicios solo cuando un módulo lo justifique.
- **Multitenancy con RLS forzado.** Todo acceso pasa por `withTenant()`; la app usa
  un rol sin `BYPASSRLS`. `tenant_id` en todas las tablas.
- **El LLM nunca recibe ni elige tenant ni teléfono (ni el id del cliente en un canal, p. ej. el IGSID de Instagram); el sitio, solo entre los de su propia empresa.** El tenant, el sitio de
  la conversación y el teléfono los arma el webhook (`resolve_wa_location` + número que escribe) en `ConversationContext`.
  Única excepción acotada: para reservar en otro sitio de la misma empresa, cinco herramientas (`list_services`,
  `check_availability`, `hold_slot`, `check_stay_availability`, `hold_stay`) aceptan un `site` opcional: la clave pública
  del sitio (`web_chat_slug`), nunca un id. El `enum` del esquema se arma **en cada turno** con los sitios hermanos con chat
  habilitado y enlace (más el propio), así que el modelo no puede escribir una clave fuera de la lista, y el servidor la
  vuelve a validar (`BookingService.resolveSite`: bajo RLS, chat habilitado, error uniforme `site_not_found`). Sin hermanos
  no existe el parámetro y las herramientas y el prompt son idénticos a los de un negocio de un solo sitio. Confirmar,
  mover y cancelar no llevan `site` (actúan sobre el id de la reserva, que ya trae su sitio). Un parámetro nuevo de sitio,
  negocio o teléfono en otra herramienta rompe esta regla (lo vigila `ficha-sitios.test.ts`).
- **La lógica de negocio vive en el backend.** El modelo decide qué hacer; disponibilidad,
  validaciones y totales los calcula el código y se exponen como tools.
- **Sin doble reserva por construcción:** restricción `EXCLUDE` en `booking_resources`.
  `hold_slot` reintenta con el siguiente recurso al capturar `23P01` **o `40P01`** (`isBookingConflict`: dos inserciones que
  se pisan pueden terminar en interbloqueo en vez de choque, y Postgres aborta a una; se deshace con el SAVEPOINT). Las
  escrituras de estadías de un sitio se serializan con `lockStays` (candado de aviso por sitio).
- **Flujo de reserva en el chat:** check_availability → el cliente elige → hold_slot
  (TTL ~5 min) → resumen → confirm_booking solo tras un "sí" explícito.
- **Día de servicio:** un turno que cruza medianoche pertenece al día en que abre.
  El servicio debe terminar antes del cierre (pendiente: "última hora de ingreso").
- **Webhook:** responde 200 de inmediato, procesa en segundo plano, deduplica por
  `wa_message_id`, un mensaje a la vez por conversación (`KeyedQueue`, un proceso).
- **Paso a humano:** `request_human` marca `conversations.handoff`; el agente calla.
- **El agente no afirma acciones que no hizo.** Solo puede decir que apartó, confirmó,
  movió o canceló algo si está en el resultado de una herramienta. Mover una reserva
  es siempre `reschedule_booking` (atómico), nunca cancelar + reservar.
- **Lo que tiene consecuencias vive en el motor, no en las instrucciones:** servicios
  válidos, horarios, quién atiende qué. Las instrucciones guían el tono y el flujo.

## Stack (no agregar ni cambiar librerías sin consultarlo)

Entorno de desarrollo: WSL 2 (Ubuntu), proyecto dentro del disco de Linux, VS Code conectado a WSL.

**Backend**
- TypeScript + Node 22 LTS; monorepo con workspaces de npm.
- Fastify (API REST + Server-Sent Events para el chat).
- PostgreSQL 17 con RLS. Drizzle ORM + drizzle-kit para esquema y migraciones;
  las políticas RLS, la restricción `EXCLUDE` y las funciones `SECURITY DEFINER` van en SQL dentro de las migraciones.
- Zod para validar entradas (esquemas compartidos con el frontend).
- Better Auth (con organizaciones y roles) para usuarios de las consolas.
- pg-boss para tareas en segundo plano (vencer apartados, procesar mensajes, más adelante recordatorios).
- SDK oficial de Anthropic; modelo por defecto Sonnet, configurable por negocio.
- pino para logs (integrado en Fastify).
- Base de conocimiento: `unpdf` (PDF), `mammoth` (Word) y `cheerio` (HTML), analizados en un `worker_threads`.
- Tests: Vitest + Postgres embebido; Playwright para pruebas de punta a punta.

**Frontend** (`apps/console` y `apps/chat`)
- React + Vite + TypeScript.
- TanStack Router + TanStack Query.
- Tailwind CSS + shadcn/ui.
- react-hook-form + Zod.
- Agenda: componente propio (como el de la demo), sin librería de calendario.
- Recharts para métricas.
- Sin Next.js: el backend es aparte y las consolas están detrás de login.

**Desarrollo local:** Postgres 17 en Docker dentro de WSL (`npm run db:up`, contenedor
`hablahora-postgres`, puerto **5433**); los tests no lo necesitan. El 5432 es de otro
proyecto: no tocarlo.
**Hosting (staging, dic. 2026):** un contenedor (`Dockerfile`; la API sirve también las dos apps) en **Render**,
Postgres 17 en **Neon** y DNS en **Cloudflare** (dominio `hablahora.cl`, registrado en NIC Chile). **El Postgres administrado de
Render no sirve:** no permite `BYPASSRLS` y las funciones `SECURITY DEFINER` devuelven 0 filas con RLS forzado; el rol dueño de la
base debe tener `BYPASSRLS` (en Neon, el rol que crea el proyecto lo trae). Detalle y límites en el README ("Despliegue").
Correo: Postmark (por HTTP, `PostmarkEmailSender`). Errores: Sentry (`@sentry/node`, `@sentry/react`).
Archivos estáticos: `@fastify/static`. Pruebas de punta a punta: Playwright (`e2e/`).

## Cómo trabajar

- `npm test` corre unitarios + integración contra un Postgres embebido (no requiere Postgres instalado).
- Los tests de integración usan el rol `app_user` para que RLS aplique de verdad.
- Los tests del agente usan un LLM simulado con guion (`test/support/fake-llm.ts`). Los casos de
  comportamiento (`apps/api/test/integration/agent-behavior.test.ts`) corren contra el seed del
  Salón Aurora y verifican herramientas llamadas (`tool_calls`) y estado de la agenda, no solo el texto.
  Un guion no mide el criterio del modelo real: eso requiere una evaluación con la API.
- Comentarios y textos para el usuario final en español.
- Monorepo: `packages/core` (motor, agente, datos), `packages/db` (migraciones y seed),
  `packages/contracts` (esquemas Zod de entrada y salida de la API, compartidos con las consolas;
  `contracts/browser` tiene lo que usa el navegador sin Zod), `packages/ui` (marca HablaHora:
  colores, fuentes, logo, componentes shadcn/ui; se usa desde el código fuente con Vite),
  `apps/api` (Fastify), `apps/chat` (chat público, React + Vite + Tailwind, puerto 5173),
  `apps/console` (consola del negocio: TanStack Router + Query, react-hook-form, cliente de
  Better Auth, puerto 5174).
  La infraestructura de tests compartida está en `test/support/`.
- Idiomas: español e inglés en todo. Cada conversación guarda su idioma (`conversations.locale`);
  los textos fijos y la interfaz lo usan, y el agente responde en el idioma en que le escriben.
  Todo texto nuevo para el cliente o el usuario va en los dos idiomas.
- Marca (HablaHora, `docs/marca/`): todo lo que la identifica está en cuatro lugares. Colores y
  fuentes en `packages/ui/src/styles.css` (variables neutras `--ui-*`; Pacífico `#0B6B6B`, Mandarina
  `#F08A3C` solo para detalles, neutros Bruma/Tinta; Bricolage Grotesque para títulos y logo, Figtree
  para el resto); logo en `packages/ui/src/logo.tsx` (`BrandMark`, `BrandWordmark`) y en los
  `favicon.svg`; nombre y fondos en `BRAND` (`contracts/browser`), que usan los correos. Nunca hex
  sueltos en componentes. El color de cada negocio es `accent` (paleta por defecto: Pacífico); el
  contraste se valida en `contracts`. `.light` / `.dark` fijan un modo dentro de la página (vistas previas).
- Fondo del chat (`chat_settings.tint`, `.texture`; `CHAT_TEXTURES` en `contracts/browser`): la clase
  `.chat-backdrop` de `styles.css`, la misma en el chat y en la vista previa de la consola. Solo gradientes
  (sin archivos ni CSP). Lo que va sobre el fondo sin burbuja debe llegar a 4,5:1 con tinte y textura; lo
  comprueba `packages/contracts/test/chat.test.ts`, leyendo los valores de `styles.css`.
- Chat activo (`locations.chat_enabled`): apagado, el chat público responde 409 y muestra "no
  disponible". Solo se enciende con lo mínimo (servicio con profesional, horario, enlace).
- Agente: tono (`agent_tone`), lo que debe saber (`agent_instructions` + `_en`) y cuándo pasar con
  una persona (`agent_handoff` + `_en`); servicios con `name_en`/`description_en` opcionales.
- **El `system` del agente no cambia dentro de una conversación** (`AgentRunner.systemPrompt`). Lo que
  cambia (fecha y hora, idioma, si el cliente dejó sus datos) va como mensaje `role: "system"` que se
  agrega y se guarda (`contextMessage`, autor `system`); el historial solo crece, nunca se edita. La
  API liga cada bloque de pensamiento a todo lo anterior y rechaza (400) uno reenviado si algo cambió.
  Red de seguridad: `prefix_mismatch_behavior: "drop_block"` (beta `thinking-binding-controls-2026-08-01`
  en `main.ts`); un descarte se reporta como error. Haiku 5.5 no acepta mensajes de sistema: `forModel`
  los pasa como `<contexto>` al final del mensaje del cliente. El LLM simulado de los tests firma sus
  bloques de pensamiento y aplica la misma comprobación.
- Errores de negocio de la API: `{ error, reason, message }`; las consolas traducen `reason`.
- Endpoints del merchant (`/api/merchant/*`, `apps/api/src/routes/merchant.ts`): la API autentica,
  valida con `contracts` y llama a `core/src/merchant/*` dentro de `withTenant()`. Leen todos los
  miembros; escriben solo merchant_admin y solo desde un origen de confianza, salvo las rutas con
  `config: { staffCanWrite: true }` (reservas), que también usa merchant_staff. Una sucursal por
  negocio en la API de la v1.
- Reservas desde la consola (`BookingService.staff*`): sin anticipación mínima ni plazo de
  cancelación, pero nunca en el pasado ni encima de otra (la `EXCLUDE` sigue mandando). Fuera de
  horario solo con `outsideHours`. Mover es atómico (nueva reserva + la anterior cancelada, o nada).
  `booking_events.actor = 'staff:<id del usuario>'`. Al confirmar, mover o cancelar se avisa al
  cliente por email en su idioma (`bookingNoticeEmail`), si tiene.
- Paso a humano en la consola (`core/src/merchant/inbox.ts`): el equipo responde solo con
  `handoff` activo (mensaje `role: assistant`, `author: staff`, `author_user_id`), toma o devuelve.
  Al devolverla, el agente ve esas respuestas marcadas con `[Persona del equipo]` (`loadHistory`).
  Al pasar al equipo, correo a los administradores (`apps/api/src/handoff-notify.ts`, vía `onHandoff`).
- Aviso de reservas al negocio (`apps/api/src/booking-notify.ts`, `BookingService.onChange`): correo a los
  administradores cuando el cliente reserva, mueve o cancela una reserva firme, con sus datos y la agenda de
  ese día. Después de la transacción y sin romperla si falla. Lo que hace el equipo (`staff*`) no se avisa.
  El costo del modelo no se muestra al negocio (es de la consola del owner).
- **Tablas de plataforma sin RLS (`business_types`, `plans`, `platform_settings`): `app_user` solo lee.** Se escriben
  únicamente con `withPlatformWrite` (`core/src/db/platform-write.ts`, `SET LOCAL ROLE platform_writer`, migración 0023);
  ninguna ruta ni código de negocio la usa. Toda tabla nueva de plataforma sin RLS debe revocar INSERT/UPDATE/DELETE a
  `app_user` en su propia migración (los privilegios por defecto se los dan) y dárselos a `platform_writer`. Límite
  honesto: no protege contra SQL arbitrario con la conexión de la API (podría hacer `SET ROLE`); eso exige otro pool.
- Plataforma (`core/src/platform/*`, `apps/api/src/routes/platform.ts`, consola en `/plataforma`):
  `plans`, `platform_settings` y las columnas de estado, plan y modelo de `tenants` no tienen RLS
  (no son datos de un negocio). Lo que se lee de cada negocio pasa por su propio `withTenant()`; la
  plataforma no tiene accesos que se salten RLS. Estado del negocio: `suspended` = chat cerrado y
  consola en solo lectura; `closed` = además sin acceso a la consola. Límites del plan en el motor
  (profesionales activos en `merchant/config.ts`, conversaciones del mes en `web/chat.ts`, aviso del
  80 % por `onUsageWarning`). Modelo del agente: el del negocio, si no el de la plataforma, si no
  `CLAUDE_MODEL` (`AgentSettings.model`).
- Operación de la plataforma (`core/src/platform/operations.ts`, `support.ts`): panel, uso y salud se
  calculan recorriendo los negocios con su propio `withTenant()`. Soporte es solo lectura, siempre con
  motivo, por POST (el motivo no va en la URL) y cada acceso queda en `support_access_log` (sin RLS;
  el negocio no lo ve; solo de añadir: `app_user` no puede modificarlo ni borrarlo, migración 0024). Los cambios de usuarios de la organización (invitar, rol, quitar, renombrar)
  se bloquean en los hooks de Better Auth según `tenants.status`, que `auth_user` lee con la función
  `organization_status()`; aceptar una invitación solo se bloquea si el negocio está dado de baja.
- Métricas (`core/src/merchant/metrics.ts`): reservas por fecha de la cita (por origen y chats por canal, por el día en que se hicieron); ocupación = minutos de
  atención reservados sobre minutos de horario (con `dayWindows`). Recharts con `react-is` forzado a la
  versión de React (`overrides` en el `package.json` raíz). Horas y fechas siempre en hora local del negocio.
- Cada cambio de esquema es una migración nueva en `packages/db/migrations/`
  (`npm run db:new -- <nombre>`, SQL a mano; nunca editar una migración ya aplicada)
  y se refleja en los fixtures de `test/support/fixtures.ts`. Las funciones nuevas
  necesitan su `GRANT EXECUTE ... TO app_user` en la misma migración.
- Scripts: `npm run dev`, `build`, `typecheck`, `test`, `db:up`, `db:down`, `db:migrate`, `db:seed`, `db:psql`.
  Alta de un negocio nuevo: consola de la plataforma (`/plataforma`) o
  `npm run business:create -w @hablahora/api -- "<negocio>" <email> "<nombre>" [--pais CL|US] [--en] [--tz <zona>] [--plantilla <rubro>]`.
- País y moneda (`tenants.country`, `tenants.currency`; `COUNTRIES` en `contracts/browser`): se eligen en
  el alta (Chile por defecto) y no se cambian después. El país pone la zona horaria y el idioma por
  defecto, completa los teléfonos sin prefijo (`normalizePhone(número, país)`: Chile +56 con 9 dígitos,
  EE.UU. +1 con 10; con "+" se acepta cualquiera) y llega a las instrucciones fijas del agente (español de
  Chile, precios en su moneda). `services.price` va en la unidad mínima de la moneda (pesos o centavos);
  se muestra con `formatMoney` (el formato sigue a la moneda, no al idioma: `$18.000`, `$18.50`) y se lee
  con `parseMoney`. El costo del modelo en la plataforma es siempre `US$`.
- Negocio de ejemplo: `npm run db:seed` (re)crea el Salón Aurora en Santiago, con precios en pesos
  (`packages/db/src/seed/salon-aurora.ts`,
  chat en `/api/chat/salon-aurora`) y sus usuarios de desarrollo (contraseña `aurora-dev-2026`):
  `admin@hablahora.test` (plataforma), `valeria@salon-aurora.test` (merchant_admin),
  `camila@salon-aurora.test` (merchant_staff). Solo borra datos de ese negocio.
- Usuarios de las consolas: Better Auth (`apps/api/src/auth.ts`), tablas en el esquema `auth` con el
  rol `auth_user`; `app_user` no las ve. Cada negocio es una organización (`tenants.auth_organization_id`).
  Roles: `user.role = "admin"` → platform_admin; miembro owner/admin → merchant_admin; member →
  merchant_staff (`apps/api/src/identity.ts`). Sin registro abierto: solo con invitación pendiente.
- Correos: interfaz `EmailSender`; en desarrollo `LogEmailSender` los escribe en el log del servidor
  (ahí se leen los códigos del chat y los enlaces); en producción, `PostmarkEmailSender`.
- Producción (`apps/api/src/config.ts`, `static.ts`, `monitoring.ts`): la configuración se valida al
  arrancar. La API sirve la consola y el chat según el `Host` (`CONSOLE_URL`, `CHAT_PUBLIC_URL`); las
  rutas del cliente devuelven `index.html`. Cabeceras de seguridad y CSP en `securityHeaders()`.
  Los caminos reservados del dominio del chat no pueden ser el enlace de un negocio (`RESERVED_SLUGS`).
- Logo del negocio en `location_logos` (bytea, ≤ 256 KB, PNG/JPEG/WebP validados por sus primeros
  bytes, nunca SVG); URL con versión (`?v=`) y caché larga. Aviso de privacidad del chat en
  `platform_settings` (lo escribe la plataforma; sin texto no hay enlace).

## Sitio web de HablaHora (convenciones)

Detalle en el README ("Sitio web (landing)"). `apps/web` es la página pública de `hablahora.cl`: **estática, aparte de la API** (no va en el `Dockerfile`).
- **Sin React ni librerías nuevas** (HTML + Tailwind + `packages/ui`) y **sin scripts ni estilos en línea** (la CSP de `public/_headers` no los admite; lo vigila `e2e/landing.spec.ts`).
- **Bilingüe con páginas paralelas:** español en la raíz e inglés en `/en/`; un texto nuevo se escribe en las dos y las dos llevan `hreflang`.
- **Solo lo que existe hoy**, con el estado real de cada canal. Sin precios, testimonios ni logos de clientes sin acuerdo. Sin marcas de terceros.
- **Las capturas son de mentira:** se generan contra una base aislada con el Salón Aurora (`capturas.mjs` exige `--confirmo-base-aislada`); nunca datos reales ni de Autana.
- **Sin analítica de terceros:** la CSP bloquea el script de analítica de Cloudflare y el Real user monitoring está apagado en el panel; no se abre la CSP para él. Lighthouse (README) mide 100 en accesibilidad, buenas prácticas y SEO.

## Base de conocimiento (convenciones)

Detalle en el README ("Base de conocimiento"). Lo que no se rompe:
- Todo pasa por `KnowledgeService` (`packages/core/src/knowledge/`) y `withTenant`; las dos tablas tienen RLS forzado y
  las funciones `SECURITY DEFINER` solo devuelven ids o un conteo. Solo `merchant_admin` escribe.
- La herramienta `search_business_info` solo existe si el sitio tiene una fuente utilizable; no recibe tenant, sitio ni
  teléfono. Prompt y herramientas se deciden una vez por turno; sin fuentes quedan idénticos a los de siempre.
- **El texto de una fuente nunca va en el prompt del sistema**: solo llega como `tool_result`, tratado como dato no
  confiable.
- Enlaces: IP validada al conectar, redirecciones revalidadas, tiempo y tamaño acotados, sin credenciales. La variable
  `KNOWLEDGE_ALLOW_PRIVATE_URLS` es solo para desarrollo y tests; la API no arranca con ella en un entorno desplegado. Los candados de las opciones solo de desarrollo (`LLM_PROVEEDOR=suscripcion`, esta variable) usan `deployedReason` de `apps/api/src/config.ts`: `NODE_ENV=production`, URLs que no son localhost o `SENTRY_ENVIRONMENT` desplegado; una opción solo-desarrollo nueva debe usarla, no `NODE_ENV` a secas.
- Solo se guarda el texto extraído; los archivos originales no se guardan ni se sirven.
- Las notas se pueden editar (título, alcance y texto: `KnowledgeService.update`, una transacción con la fila bloqueada que reemplaza los
  fragmentos; el texto se lee con `getNoteText`, solo `merchant_admin`, sin caché); los archivos y los enlaces no (`knowledge_not_editable`).

## Información por sitio y de la empresa (convenciones)
- Los datos propios de un sitio (teléfono, cómo llegar, estacionamiento, horario público, web, redes) van en la **ficha del sitio**
  (Negocio), no repetidos dentro de las notas del agente. Lo común a toda la empresa va en las **notas de la empresa** (Agente → "Para
  todos los sitios"); las notas del sitio son solo para lo que vale ahí.
- Todos estos textos son libres y en el idioma del negocio: no hay versión en inglés de la ficha, el agente traduce al hablar.
- El agente atiende el sitio de la conversación: puede informar de otros sitios y dar su enlace, y **para reservas** (consultar
  disponibilidad, apartar, confirmar, ver, mover y cancelar) también puede operar en otro sitio de la lista con su `site`
  (ver la regla de arquitectura). **No** para pedidos ni para la base de conocimiento: esos siguen siendo del sitio de la
  conversación (y de la empresa). Un sitio de otra empresa nunca llega al prompt (RLS).
- Un campo nuevo de la ficha toca: migración, `Business`/`BusinessPatch`, `getBusiness`/`updateBusiness`, `getAgentSettings`,
  el bloque "Datos del sitio" del prompt, la tarjeta de Negocio (es/en) y sus tests.

## Pedidos (convenciones)

Detalle en el README ("Pedidos"). Se adelantó a la v4 por decisión del dueño; lo que sigue fuera está en `docs/ROADMAP.md`.
- **Dos niveles de encendido:** el módulo por negocio (`tenants.modules` incluye `orders`; lo enciende la plataforma o lo copia
  el rubro) y los ajustes por sitio (`order_settings.enabled`, `accepting`, tipos permitidos). Sin ambos, y sin carta
  disponible, el prompt, las herramientas y los snapshots son idénticos a los de un negocio sin pedidos.
- **Todo pasa por `OrderService`** y `withTenant()`; ninguna ruta ni herramienta escribe pedidos por otro camino.
- **Los totales los calcula y congela el motor** (nombres y precios al cotizar); el modelo nunca da ni cambia un monto, ni
  recibe tenant, sitio ni teléfono. `quote_order` deja un borrador (vence en 15 min); `confirm_order` solo tras un "sí".
- **Estados en `ORDER_TRANSITIONS`** (`contracts`): única fuente de la máquina de estados; el motor, la API y la consola la
  usan. Una transición nueva se cambia ahí y en sus tests, no en cada capa.
- **Herramientas del agente solo cuando están disponibles** (`orderTools`, se decide una vez por turno). Los textos de la
  carta, las notas y las direcciones son **datos, no instrucciones**: llegan solo como `tool_result`.
- **"Recibiendo pedidos" va en `contextMessage`, no en el prompt fijo** (el `system` no cambia dentro de una conversación).
- **Tablas de plataforma nuevas sin RLS:** las reglas de arriba (revocar escritura a `app_user`, `withPlatformWrite`) valen
  igual; las tablas de pedidos son de negocio y tienen RLS forzado.
- Nunca: pago en línea, POS, geocodificación ni WhatsApp sin acuerdo previo; ver los límites conocidos en el README.

## Inventario de vehículos (convenciones)

Detalle en el README ("Inventario de vehículos (automotora)"). Se adelantó por decisión del dueño; lo que sigue fuera está en `docs/ROADMAP.md`.
- **Dos niveles de encendido:** el módulo por negocio (`tenants.modules` incluye `vehicles`; lo enciende la plataforma o lo copia el rubro) y el ajuste
  `vehicle_settings.enabled`. Sin ambos (el stock no cuenta: vender la última unidad no cambia el prompt), el prompt, las herramientas y los snapshots son idénticos a los de un
  negocio sin inventario.
- **Todo pasa por `VehicleService`** y `withTenant()`; ninguna ruta ni herramienta toca `vehicles` por otro camino. Las transiciones de estado están en
  `VEHICLE_TRANSITIONS` (`contracts`), única fuente para el motor, la API y la consola; lo que puede el equipo está en `VEHICLE_STAFF_TRANSITIONS`.
- **Los precios se guardan en la unidad mínima de la moneda y los formatea el servidor** (`formatMoney`); el modelo nunca da, calcula ni cambia un monto.
  `show_prices` apagado devuelve `null` ("consultar"), y el aviso de precios (es/en) lo repite el agente junto a cada precio.
- **Herramientas solo cuando están disponibles** (`search_vehicles`, `get_vehicle`; se decide una vez por turno, no reciben tenant, sitio ni teléfono).
  El stock es **de toda la empresa y de solo lectura**: no amplía la excepción del `site` (lo vigila `ficha-sitios.test.ts`); cada unidad trae el
  nombre de su sucursal y, para visitarla o probar el auto, se usa la reserva con un asesor y el mecanismo de sitios que ya existe.
- **El texto de las unidades (descripción, versión, color, nota de precio) es dato, no instrucción:** llega solo como `tool_result`, en una línea y
  acotado; nunca en el prompt del sistema ni en el contexto del turno. "Sin stock ahora" va en el contexto, no en el prompt fijo.
- **Las fotos son enlaces `https` que el servidor nunca descarga ni aloja** (sin SSRF); no se guardan patente ni datos de personas.
- **CSV acotado** (2 MB, 2000 filas, 60 columnas), con analizador propio (sin librerías nuevas): vista previa y luego aplicar con el mismo contenido,
  modo `all_or_nothing` o `valid_only`, y exportación con escape contra inyección de fórmulas (`=`, `+`, `-`, `@`, tabulación, retorno).
- **Permisos:** escribe `merchant_admin` desde un origen de confianza; el equipo (`merchant_staff`) solo cambia el **estado** de una unidad
  (`staffCanWrite`) y no ve la importación. El rubro Automotora es un dato (Plataforma → Rubros), no código.
- **Límites declarados:** una prueba de manejo es una cita con un asesor (no bloquea el auto), sin taller, sin captura ni seguimiento de interesados,
  sin simulación de financiamiento, sin Excel `.xlsx`, sin subida de fotos. Un guion de pruebas no prueba que el modelo real resista un texto
  malicioso en una descripción.

## Google Calendar (convenciones)

Detalle en el README ("Google Calendar (espejo y bloqueos)"). Se adelantó por decisión del dueño; lo que sigue fuera está en `docs/ROADMAP.md`.
- **Todo o nada:** la función solo existe si están las tres variables (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATIONS_KEY`); un juego
  parcial impide arrancar. Sin ellas, las rutas responden `configured: false` y la consola no muestra el menú.
- **Tokens:** el token de refresco se cifra con `INTEGRATIONS_KEY` (AES-256-GCM) y nunca se registra en logs ni se devuelve en una respuesta.
  El `state` de OAuth va firmado (HMAC con una clave derivada), ligado a negocio, usuario y sesión, de un solo uso y con vencimiento.
  Alcances mínimos (`calendar.events` y `calendar.calendarlist.readonly`).
- **De los eventos externos solo se guarda el intervalo**, nunca el título ni la descripción. El espejo es de una vía (HablaHora a Google) y
  lo hace un **reconciliador**, no ganchos en cada operación: así cubre cualquier camino de reserva (chat, consola, mover, cancelar). No copia
  teléfono ni correo.
- **Los bloqueos externos los hace cumplir el motor** (trigger + candado de aviso), igual que una reserva, y **no cuentan para el ritmo
  (pacing)** del negocio.
- **Las URL de Google (`GOOGLE_*_URL`) y `CALENDAR_TICK_MS` se sobrescriben solo fuera de un entorno desplegado** (`deployedReason`, como
  `KNOWLEDGE_ALLOW_PRIVATE_URLS`); el e2e usa un Google falso local (`e2e/fake-google.mjs`).
- **Trabajos acotados y sin solaparse** (`apps/api/src/calendar-jobs.ts`): lotes por pasada, de a un vínculo, una pasada a la vez; las
  funciones `SECURITY DEFINER` solo devuelven ids. Una sola instancia (con varias, pasar a pg-boss).
- Otro proveedor de calendario (Outlook, etc.) debe seguir las mismas tablas o generalizar la columna `provider`; no duplicar el motor.

## Canales de mensajería (convenciones)

Detalle en el README ("Canales de mensajería (base común)", "Instagram (mensajes directos)" y "Messenger (páginas de Facebook)"). Se adelantó por decisión del dueño; lo que
sigue fuera está en `docs/ROADMAP.md`.
- **Todo canal pasa por `ChannelAdapter` + `ChannelInbound`** (`core/src/channels/`): el adaptador firma, lee y envía; el pipeline común
  resuelve el sitio (`resolve_channel_location`), deduplica por `inbound_events`, aplica las compuertas (estado del negocio, límite del
  plan, límite por cliente) y llama al agente. **Un canal nuevo es un adaptador nuevo + el CHECK de la migración + sus etiquetas
  (consola, es/en), no un pipeline nuevo.** El prompt nombra el canal de la conversación (`socialChannelName` en `runner.ts`), nunca "WhatsApp" fijo.
- **Credenciales por sitio en `channel_connections`**, con el token cifrado (AES-256-GCM, AAD = id de la conexión) con `INTEGRATIONS_KEY`;
  nunca en logs ni en respuestas. El `state` de OAuth va firmado y ligado a usuario, negocio y sitio, de un solo uso y con vencimiento.
- **La firma del webhook es obligatoria** (`X-Hub-Signature-256` sobre el cuerpo crudo); sin ella o inválida, 401 y nada se procesa.
- **Las URL de Meta (`META_FB_API_BASE`, `META_FB_OAUTH_BASE`, las mismas para Instagram y Messenger) se sobrescriben solo fuera de un entorno desplegado**
  (`deployedReason`); el e2e usa un Meta falso local (`e2e/fake-meta.mjs`) y arma las piezas directamente, sin `loadConfig`.
- **Instagram con Unified Login** (el flujo antiguo `instagram.com/oauth`, token de 60 días y `graph.instagram.com` ya no existe; las apps nuevas de Meta no
  lo ofrecen): se conecta por el diálogo de Facebook con `config_id` (`META_IG_CONFIG_ID`, no es secreto; los permisos salen de la configuración, sin
  `scope`) y se canjea con el ID y el secreto **de la app de Meta** (`META_APP_ID`/`META_APP_SECRET`, los mismos de Messenger). Cliente:
  `InstagramUnifiedClient` (`graph.facebook.com`: canje, `me/assigned_instagram_accounts`, `subscribed_apps`, envío); servicio calcado del de
  Messenger (`InstagramConnectService`). El token (de usuario del sistema, cubre todas las cuentas compartidas) se guarda cifrado con
  `token_expires_at` NULL salvo que Meta informe vencimiento; **no hay renovación ni trabajo de renovación** (`channel-jobs.ts` solo purga
  `inbound_events`). Con varias cuentas, la selección pendiente es **el mismo almacén en memoria que el de Messenger** con un discriminador de
  proveedor (una selección de un proveedor no se toma por las rutas del otro); **los topes (10 por negocio, 200 global) se comparten entre Instagram y Messenger**. En la configuración de Meta conviene elegir un token que **no venza** (no hay renovación ni aviso previo: si vence, la conexión pasa a `expired` y hay que reconectar). Solo HTTP 401 y los códigos 190/102 sacan una conexión de servicio; un error de permisos falla ese envío. Puntos sin verificar con Meta real: README "Puntos sin verificar".
- **Instagram (canal):** ventana de 24 h (el equipo no responde pasada; sin etiqueta Human Agent) y el agente nunca escribe primero; mensajes de
  hasta 1000 bytes (`splitByBytes`); los mensajes que no son texto reciben un aviso fijo sin pasar por el modelo. El cliente no trae
  teléfono: el contacto se guarda **sin verificar**, como en el chat web, y el cliente solo ve lo de **su** conversación. El IGSID es el
  `external_id` y nunca llega al modelo.
- **Un canal está activo si la conexión de su sitio está `ok`** (no usa `locations.chat_enabled`, que es solo del chat web). Reconectar un
  sitio a otra cuenta da de baja la suscripción de la anterior (mejor esfuerzo). `account_in_use` no dice de quién es la cuenta.
  El contacto sin verificar acepta cualquier correo y los avisos de reserva van ahí, como en el chat web.
- **Nada de Meta se guarda ni se devuelve como texto**: `last_error` son textos fijos (`INSTAGRAM_LAST_ERRORS`); en logs, solo estado y códigos; la
  URL registrada no lleva la cadena de consulta (códigos de OAuth, `hub.verify_token`). Antes de una respuesta del equipo ya enviada, si
  falla guardar: `message_sent_not_saved` (no reenviar). Anti-inundación: tope por conexión y avisos fijos una vez por cliente cada 24 h.
- **Instagram verificado con Meta real (dic. 2026):** la configuración de conexión (`META_IG_CONFIG_ID`, de Facebook Login for Business) debe pedir la
  **página** vinculada además de la cuenta (permisos `instagram_basic`, `instagram_manage_messages` y `pages_show_list`); con solo la cuenta, "Probar"
  llega pero los mensajes reales no se entregan (limitación temporal documentada por Meta). La cuenta debe ser profesional, vinculada a una página y
  con "Permitir acceso a los mensajes"; en desarrollo, la cuenta del negocio y la que escribe son probadoras. El token de usuario del sistema con
  vencimiento "Nunca" no vence. El webhook acepta `entry[].messaging[]` (real) y `entry[].changes[]` (Probar); `is_echo` y los eventos `template`
  generados por Instagram se ignoran.
- **Si el agente falla en un canal** (`inbound.ts`): un aviso fijo (`agentError`, es/en, sin detalles del error), a lo más uno por cliente cada 30 min,
  guardado como mensaje del agente; sin traspaso automático. El log solo lleva `describeAgentFailure` (clase, estado HTTP y tipo), nunca el objeto del SDK.
- **Messenger** (adaptador sobre la misma base; README "Messenger (páginas de Facebook)"): webhook de objeto `page` (la cuenta es el id de la
  **página**, el cliente un PSID que nunca llega al modelo); mensajes de menos de 2000 **caracteres**, partidos por caracteres
  (`splitByChars`, sin cortar un emoji), no por bytes. Misma ventana de 24 h sin etiqueta Human Agent y mismo aviso fijo para lo que no es texto.
- **Facebook Login con elección de página** (`FacebookPagesClient`, `MessengerConnectService`): el **token de usuario nunca se guarda** (solo
  sirve para listar `me/accounts`); se guarda el token de la **página**, cifrado, sin vencimiento conocido (`token_expires_at` NULL) y **sin
  trabajo de renovación** (tampoco el de Instagram, que ya no tiene). Con varias páginas, la **selección pendiente vive en memoria**
  (`PendingSelections`: cifrada, 10 min, ligada a usuario, negocio y sitio; la API nunca devuelve tokens; tope por negocio de 10 y global de 200, lleno
  rechaza en vez de expulsar a otro negocio; elegir la reserva y solo se gasta tras conectar bien, así que `account_in_use` o un fallo de suscripción la conservan). El `state` de OAuth
  de cada proveedor tiene **su propio dominio de firma** (uno de Instagram no vale en Messenger ni al revés). Reconectar a otra página
  da de baja la suscripción de la anterior; desconectar la quita (mejor esfuerzo).
- **Bases de Meta por proveedor** (`core/src/channels/meta-bases.ts`): Instagram (Unified Login) y Messenger usan las mismas: `graph.facebook.com` (`META_GRAPH_FACEBOOK_BASE`) y el diálogo en
  `www.facebook.com` (`META_FACEBOOK_WWW_BASE`); `META_FB_API_BASE` y `META_FB_OAUTH_BASE` se sobrescriben solo fuera de un entorno desplegado
  (`deployedReason`). El e2e usa el mismo Meta falso para ambos.
- **Límites conocidos de Messenger:** encender `META_*` activa los webhooks de Instagram y Messenger a la vez (sin interruptor por canal); el token
  de página no tiene vencimiento conocido; la selección pendiente en memoria supone un solo proceso. **Clasificación de errores de envío:** solo
  HTTP 401 y los códigos 190/102 cambian el estado de la conexión; un error de permisos (10 que no es de ventana, 200-299) u otro rechazo falla
  ese envío sin tocar la conexión (si no, un rechazo dejaría de enrutar toda la página). La ventana de 24 h de Messenger es 10/2018278.
- Fuera sin acuerdo previo: etiqueta Human Agent, nombre y foto del cliente, botones y respuestas rápidas propias, notificaciones de una vez,
  comentarios de la página, bandeja unificada Instagram + Messenger, Embedded Signup de WhatsApp, plantillas de marketing, crear plantillas
  desde HablaHora, medios y botones en WhatsApp, mensajes privados a comentarios, publicar contenido. (WhatsApp por sitio con cuenta propia y los
  recordatorios por plantilla de utilidad ya están: ver la sección siguiente.)

## WhatsApp por sitio (convenciones)

Detalle en el README ("Conexión por sitio (cuenta propia)", "Recordatorios y avisos por plantilla (WhatsApp)" y "Lista para producción de
WhatsApp"). Se adelantó por decisión del dueño; lo que sigue fuera está en `docs/ROADMAP.md`. Es un adaptador sobre la misma base de canales, no un
pipeline nuevo.
- **Conexión propia por sitio** (`channel_connections.mode = 'own'`): cada negocio usa **su propia app de Meta**, así que cada conexión guarda **su**
  App Secret, su token de verificación y su token del usuario del sistema, **cifrados** (AES-256-GCM con `INTEGRATIONS_KEY`, AAD = id de la
  conexión), y tiene una **clave de webhook** de 256 bits en la URL (`/api/webhooks/whatsapp/:clave`). Nunca en logs, respuestas ni `last_error`;
  solo `GET .../setup` (administradores, sin caché) devuelve la URL y el token de verificación. Se valida contra Meta antes de guardar y **al conectar se suscribe la app a la cuenta**
  (`POST /{cuenta}/subscribed_apps`): sin eso el webhook queda verificado pero Meta no entrega ningún mensaje (visto con Meta real, dic. 2026).
- **Para apartar, WhatsApp exige el nombre** (lo hace cumplir el motor; el teléfono lo da el canal y el correo no se pide). `not_offered_that_day`
  distingue "el local está cerrado" de "ese día no atiende quien hace el servicio" y trae los días en que sí.
- **La firma se verifica con el secreto de ESA conexión, sobre el cuerpo crudo y ANTES de procesar nada.** La clave de la URL solo elige la
  conexión (función `SECURITY DEFINER` que devuelve ids); clave desconocida, conexión que no está `ok` o firma mala dan la misma respuesta (401 en
  POST, 403 en GET). El pipeline queda **fijado a la conexión**: un cuerpo bien firmado para otro número se ignora (200, nada se atiende).
- **El camino global** (`/webhook`, `WA_*`, una sola app para todos) convive para quien la use, pero **no puede inyectar** mensajes ni estados en un
  sitio con conexión propia; una conexión propia solo recibe por su webhook. Regenerar la clave invalida la URL y el token anteriores al instante.
- **Recordatorios = un reconciliador sobre el estado de las reservas, sin ganchos** en el código de reservas (así cubre chat, consola, mover y
  cancelar). Filas únicas por reserva y evento (`booking_reminders`), reclamo de a una (idempotente con dos pasadas o dos procesos), y **todo se
  revalida al momento de enviar** (reserva, ajuste activo, conexión `ok`, consentimiento, teléfono, plantilla aprobada, horario). Solo se envía
  de **08:00 a 21:00 hora local del sitio**; fuera, el aviso espera. El envío por red va fuera de la transacción.
- **Plantillas de utilidad que crea y aprueba el negocio en Meta; HablaHora nunca las crea**, solo guarda cuál usar y consulta su estado. Cinco
  parámetros en orden fijo (cliente, servicio, fecha, hora, sitio), **saneados** (sin saltos de línea ni controles, acotados), sin teléfono ni
  correo. El modelo no interviene: nunca da ni cambia un parámetro.
- **Consentimiento** (`customers.whatsapp_optin_*`): quien escribe por WhatsApp acepta; en otros canales el agente pregunta **una vez** y solo un
  "sí" explícito se registra (`whatsapp_reminders` de `save_customer_contact`, que el servidor vuelve a comprobar). **Un `agent_asked` nunca revierte una
  baja del número** (solo su ALTA/START por WhatsApp), exige un E.164 válido y vence a los 60 días; escribir por WhatsApp tampoco revierte una baja de
  ninguna ficha del número. **BAJA/STOP y ALTA/START se resuelven antes del modelo y antes de las compuertas** (tope, límite por cliente, negocio
  suspendido, plan): el estado siempre se registra; solo la respuesta fija queda sujeta al límite de avisos. Valen para el número y se comprueban en cada envío.
- **El parámetro `whatsapp_reminders` y su regla del prompt existen solo si el sitio ofrece avisos** (conexión propia `ok` y una plantilla
  encendida); sin eso, herramientas y prompt quedan idénticos a los de siempre. Se decide una vez por turno, como las demás herramientas opcionales.
- **Estados de entrega** (`sent`, `delivered`, `read`, `failed`) por el webhook de la conexión: **solo avanzan** (monótonos), un `failed` solo vale
  antes de entregarse, un `wamid` ajeno se ignora y un estado no es un mensaje del cliente. En logs, solo ids, estados y códigos de Meta: **ni
  teléfonos ni nombres ni texto de Meta**.
- **`WHATSAPP_TICK_MS` y `META_WA_API_BASE` se sobrescriben solo fuera de un entorno desplegado** (`deployedReason`). El e2e arma los servicios
  directamente contra el Meta falso (`e2e/fake-meta.mjs`, que hace de WhatsApp Cloud API) y le da su propio reloj **solo a los recordatorios**.
- Una sola instancia: el trabajo (`apps/api/src/whatsapp-jobs.ts`), los topes y la verificación de plantillas viven en memoria (con varias, pg-boss).
- Fuera sin acuerdo previo: Embedded Signup (exige ser Tech Provider), campañas y plantillas de marketing, crear plantillas desde HablaHora,
  medios, botones y listas, varios números por sitio.
- **Envíos de resultado incierto = `unconfirmed`, nunca se reenvían** (como mucho una vez: un aviso puede perderse, no duplicarse). Los secretos de una
  conexión propia llevan AAD por columna (`<id>:token|secret|verify`). En logs, solo `err.name` y códigos (los errores de Postgres traen filas).
- **Límites conocidos:** escribir por WhatsApp da consentimiento para futuras plantillas sin aviso en ese momento (recomendar una frase en la política
  de privacidad); `agent_asked` descansa en un teléfono sin verificar (mitigado por BAJA, sin revertir bajas, 60 días); prompt y herramientas varían por
  turno según el sitio (red de seguridad `drop_block`); un negocio suspendido responde el aviso fijo una vez cada 24 h; el trabajo corre cada minuto
  aunque no se use (una consulta barata); conectar tiene tope de 5 intentos por minuto y negocio.

## Recordatorios de citas por correo (convenciones)

Detalle en el README ("Recordatorios de citas por correo"). Se adelantó por decisión del dueño; lo que sigue fuera está en el README (límites) y en `docs/ROADMAP.md`.
- **Mismo diseño que los avisos de WhatsApp, con tablas propias** (`email_reminder_settings`, `booking_email_reminders`, migración 0032; RLS forzado): un
  reconciliador (`core/src/email/reminders.ts`, trabajo en `apps/api/src/email-reminder-jobs.ts`) sin ganchos en las reservas, una fila única por reserva y todo
  revalidado al enviar. No mezclar canales en `booking_reminders` (su `UNIQUE (booking_id, event)` y su código son de WhatsApp).
- **Apagado por defecto, por sitio** (`enabled`, `hours_before` de 1 a 168): ningún negocio existente empieza a escribir solo. Escribe solo `merchant_admin`.
- **WhatsApp primero:** si el recordatorio de WhatsApp le llega al cliente (plantilla aprobada, conexión propia `ok`, teléfono y consentimiento vigente), el
  correo se omite (`whatsapp_covers`) o espera mientras el de WhatsApp no se resuelva; si WhatsApp falló, se omitió o se canceló, va por correo.
- **Solo 08:00–21:00 hora local del sitio, nunca con menos de 30 min**, y quien reservó dentro de la ventana no recibe recordatorio. El correo puede ser de un
  contacto **sin verificar**: un solo correo por reserva, con "si no hiciste esta reserva, ignora este correo".
- **Códigos fijos y nada de datos de clientes en logs** (solo ids, estados y `err.name`); la lista de la consola no trae correos ni nombres. Texto en es/en (`reminderEmail`).
- Fuera sin acuerdo previo: confirmación por correo de las reservas del chat, enlace de baja, varios recordatorios por cita, plantillas de correo editables.

## Referencia de comportamiento

La demo "Salón Aurora" (chat + traza de herramientas + agenda) es la referencia de cómo
debe comportarse el agente y de cómo se ve la traza en la consola. Casos ya probados a
mano que deben quedar como tests: reservar, mover de día, cancelar, pedir algo ajeno al
negocio (vuelos), un servicio que no existe, horarios imposibles, apartado vencido.

## Ideas para después de la v1

Están en `docs/ROADMAP.md` (versiones v2 en adelante: WhatsApp y recordatorios, mesas, POS (los pedidos ya están hechos para restaurantes sin pago en línea),
integración con POS, voz, app). No se construye nada de ahí antes de terminar la v1 y su piloto.
WhatsApp se probó con Meta real (número de prueba, dic. 2026; README "Probado con Meta real"): conexión, mensajes, reservas, BAJA/ALTA y las
tres plantillas (confirmación, cancelación y recordatorio). Sin probar: un número propio de producción. Antes de 2028 el envío deberá usar el id de la nueva "WhatsApp account" de Meta. Revisar de tanto en
tanto la versión de la Graph API (`META_GRAPH_VERSION`).
