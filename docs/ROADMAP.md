# Hoja de ruta de HablaHora

Lo que viene después de la v1 (`docs/PLAN-v1.md`). Nada de esto se construye antes de terminar la
v1 y su piloto; cada versión tendrá su propio plan (`docs/PLAN-v2.md`, etc.) al empezarla.

El orden supone un piloto de servicios con hora (peluquería, estética, clínica). **Si el primer
cliente es un restaurante, las mesas (v3) pasan antes que WhatsApp (v2).**

## Base que ya existe

- **Canales:** el agente no sabe por dónde le escriben; cada canal es un adaptador que arma el
  `ConversationContext`. Hay una base común de canales (`ChannelAdapter`, con Instagram y Messenger sobre ella). WhatsApp ya tiene código (webhook, deduplicación por `wa_message_id`, una
  cola por conversación) y está apagado.
- **Mesas:** el mismo motor que las horas (recurso + horario + capacidad), con la restricción
  `EXCLUDE` contra la doble reserva.
- **Pedidos:** módulo aparte del de reservas, ya hecho para restaurantes (ver v4).

## Versiones

| Versión | Qué | Notas | Tamaño |
|---|---|---|---|
| **v2** | WhatsApp y recordatorios | **Hecho ya (adelantado):** la base común de canales (adaptador y pipeline de entrada, conexiones por sitio con token cifrado) y los **mensajes directos de Instagram** (conexión desde la consola con Unified Login y elección entre varias cuentas, token sin vencimiento conocido y sin renovación, bandeja con respuesta del equipo; README). El flujo antiguo "Instagram Login" (`instagram.com/oauth`, token de 60 días, `graph.instagram.com`) queda **fuera**: las apps nuevas de Meta no lo ofrecen. **Messenger (páginas de Facebook): hecho** (Facebook Login con elección de página, webhook de objeto `page`, bandeja y respuesta del equipo; README). **Sigue fuera:** etiqueta Human Agent, nombre y foto del cliente, botones y respuestas rápidas, notificaciones de una vez, comentarios de la página, bandeja unificada Instagram + Messenger, respuestas a comentarios y mensajes privados, publicar contenido y otras redes. **WhatsApp por sitio: hecho** (rama `feature/whatsapp`): conexión con la cuenta propia de cada negocio (su App Secret, webhook por conexión, token cifrado) y recordatorios y avisos de reserva por **plantillas de utilidad** que el negocio crea y aprueba en Meta (consentimiento, BAJA/ALTA, horario 08:00-21:00, estados de entrega, e2e con un WhatsApp falso; README, "Conexión por sitio", "Recordatorios" y "Lista para producción de WhatsApp"). **Sigue fuera:** Embedded Signup (exige ser Tech Provider), campañas y plantillas de marketing, crear plantillas desde HablaHora, medios, botones y listas, varios números por sitio y envíos "como máximo una vez". **Recordatorios de citas por correo: hecho** (rama `feature/recordatorios-email`; README, "Recordatorios de citas por correo"): un correo antes de la cita, por sitio, con WhatsApp primero; sigue fuera la confirmación por correo de las reservas del chat, el enlace de baja, varios recordatorios por cita y las plantillas de correo editables. Pendiente de v2: verificación del negocio en Meta; pg-boss para las tareas programadas; versión vigente de la Graph API. | Mediano (mucho es trámite con Meta) |
| **v3** | Reserva de mesas | Mesas con capacidad, combinaciones para grupos grandes, turnos, plano simple en la consola, recursos con cupo compartido. | Mediano |
| **v4** | Pedidos con menú configurable | **Hecho para restaurantes** (retiro, a la mesa y delivery, sin pago en línea): carta con categorías y grupos de opciones, totales calculados y congelados en el motor, estados del pedido, tablero y avisos (README, "Pedidos"). **Sigue fuera:** pagos en línea, integración con POS, zonas de reparto y geocodificación, canal WhatsApp, pedidos tomados por el equipo desde la consola, impresión de comandas, modificadores avanzados y combos, propinas. | Grande (lo hecho) |
| **v4+** | Integración con POS | Enviar pedidos (y mesas, si el POS las maneja) al sistema de caja. Una integración por POS. | Mediano por POS |
| **v5** | Voz (Twilio) | Atención por teléfono: latencia, voz natural, interrupciones, costo por minuto. Twilio también puede servir para SMS o como proveedor de WhatsApp (en ese caso entra en v2). | Grande |
| **Después** | App móvil | El chat web y WhatsApp ya cubren el celular. Primero una PWA (chat instalable); app nativa solo si hay demanda. | Según demanda |

## POS para Chile (por decidir)

Clover no opera en Chile; queda para cuando se entre a EE.UU. Antes de la v4 hay que elegir el POS
de los primeros restaurantes chilenos y confirmar que tenga API para recibir pedidos (y mesas).
Candidatos a evaluar, sin verificar aún: Toteat, Fudo, Bsale. Lo mejor es preguntar qué usan los
primeros clientes y empezar por ese.

## Ideas sueltas (sin versión)

- ~~Base de conocimiento del negocio~~ — hecha: fuentes (PDF, Word, TXT, Markdown, HTML, enlaces y texto pegado) por
  sitio o para toda la empresa, página Conocimiento y tool `search_business_info` (README, "Base de conocimiento").
  Sigue fuera de alcance: embeddings y búsqueda por sentido, Google Drive privado (OAuth), OCR de PDF escaneados,
  guardar los archivos originales, varias instancias del servidor (pg-boss) y resúmenes/audios/preguntas guiadas.
- ~~Reservar en otra sucursal desde el chat de un sitio~~ — hecha (README, "Reservar en otro sitio desde el chat"). Sigue fuera de
  alcance: pedidos entre sitios, sugerir otro sitio cuando el primero está lleno (búsqueda entre sitios) y conversión de zonas horarias.
- ~~Google Calendar~~ — hecho: espejo de reservas (una vía) y bloqueo de horas ocupadas, una cuenta de Google por negocio y un
  calendario por recurso (README, "Google Calendar (espejo y bloqueos)"). Sigue fuera de alcance: Outlook, feed iCal, Calendly, OAuth por
  profesional, avisos push (hoy es sondeo), invitar a los clientes, edición en dos sentidos (cambiar la reserva desde Google), edición de
  eventos recurrentes y varias cuentas de Google por negocio.
- ~~Inventario de vehículos (automotora)~~ — hecho (rama `feature/automotora`; README, "Inventario de vehículos (automotora)"): módulo
  `vehicles`, rubro Automotora como dato, catálogo con búsqueda para el agente, importación y exportación CSV y página Inventario. Sigue fuera
  de alcance: **prueba de manejo con exclusividad del auto** (el vehículo como segundo recurso de la reserva: pide cambiar el motor), taller y
  órdenes de trabajo, **interesados y seguimiento** (ficha por vendedor, recordatorios), simulación de financiamiento, retoma, integración con
  DMS o portales de avisos, subida de fotos (hoy solo enlaces https), Excel `.xlsx` (pediría una librería), filtros dedicados de marca y
  condición en la consola y **mensajes de error del CSV traducibles por código** (hoy salen en español desde el motor).
- Imagen de fondo propia en el chat, cuando un cliente la pida (el fondo teñido y las texturas van
  en H7a parte 4).
- Equivalente en pesos del costo del modelo en la plataforma, cuando los planes tengan precio.
- Instalación con otra marca para un tercero (por configuración), solo si hay acuerdo firmado.
