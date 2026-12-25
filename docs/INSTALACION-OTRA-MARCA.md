# Montar una instalación para otra compañía

Guía para quien opera una instalación propia del producto con **su marca** (nombre, colores, logo, dominios). El mismo código sirve a todas las
compañías: lo que cambia es la configuración y la infraestructura. Antes de montar nada para un tercero debe existir el acuerdo entre las partes
(licencia, quién opera, quién responde ante los clientes, datos y marcas); esta guía solo explica la parte técnica.

**Qué es una instalación:** un servicio web, **una base de datos propia**, sus propios secretos y sus propias cuentas (correo, Meta, Google). Nada se
comparte con otra instalación: ni datos, ni usuarios, ni claves. Dentro de una instalación hay muchos negocios (cada uno con su chat, su agenda y
sus usuarios); la marca es una sola para toda la instalación.

## 1. Lo que hay que tener antes

| Qué | Para qué | Notas |
|---|---|---|
| Un servidor que corra Docker | Una sola imagen: la API sirve también la consola y el chat | Una sola instancia (la cola por conversación y los límites viven en memoria) |
| PostgreSQL 17 | Datos | El rol dueño debe tener `BYPASSRLS`, `CREATEROLE` y `CREATEDB`. **El Postgres administrado de Render no sirve**; Neon sí (conexión directa, sin pooler) |
| Dos dominios (o subdominios) | `CONSOLE_URL` (consola) y `CHAT_PUBLIC_URL` (chat público) | Deben ser distintos, con `https`. El DNS sin proxy hasta que el certificado esté emitido |
| Un servicio de correo | Invitaciones, recuperar contraseña, avisos | Postmark, con el dominio verificado (DKIM y Return-Path). Una cuenta nueva solo entrega al dominio verificado hasta que Postmark la apruebe |
| Una clave de IA | El agente | `ANTHROPIC_API_KEY` para países con Claude. Para negocios en países sin Claude (hoy Venezuela) hace falta además `GEMINI_API_KEY` (README: "Países donde Claude no está disponible") |
| Opcional | Instagram, Messenger, WhatsApp, Google Calendar | Cada compañía registra **sus propias** apps en Meta y Google, con sus nombres y sus políticas de privacidad |

## 2. La marca

1. Crear una carpeta **fuera del repositorio** (en el servidor o en un volumen montado en el contenedor), p. ej. `/etc/mi-marca/`.
2. Poner ahí `logo.svg` o `logo.png` (horizontal), `mark.svg` o `mark.png` (ícono cuadrado) y, si se quiere, `favicon.svg` o `favicon.png`. SVG hasta 64 KB,
   sin scripts ni recursos externos; PNG hasta 256 KB. Modelo en `docs/marca/ejemplo-marca-externa/`.
3. Elegir el color principal `#RRGGBB`: con texto blanco encima debe llegar a 4,5:1 (si no, la API no arranca y dice por qué).
4. Definir en el entorno `BRAND_NAME`, `BRAND_COLOR`, opcionalmente `BRAND_HIGHLIGHT`, y `BRAND_DIR=/etc/mi-marca` (ruta **dentro del contenedor**).
5. El remitente de los correos es `EMAIL_FROM`, p. ej. `"Mi Marca <no-reply@mi-dominio.com>"`.

## 3. Variables de entorno mínimas

Copiar `.env.example` y completar (la API valida todo al arrancar y no arranca si falta algo o está mal; el mensaje lista todos los problemas juntos):

```
NODE_ENV=production
SERVE_STATIC=true
TRUST_PROXY=1                       # saltos de proxy delante de la API
CONSOLE_URL=https://app.mi-dominio.com
CHAT_PUBLIC_URL=https://chat.mi-dominio.com
BETTER_AUTH_URL=https://app.mi-dominio.com
DATABASE_URL=...                    # rol app_user
AUTH_DATABASE_URL=...               # rol auth_user
BETTER_AUTH_SECRET=...              # openssl rand -base64 32 (propio de esta instalación)
INTEGRATIONS_KEY=...                # openssl rand -base64 32 (si se pierde, hay que reconectar Meta y Google)
ANTHROPIC_API_KEY=...
EMAIL_PROVIDER=postmark
POSTMARK_SERVER_TOKEN=...
EMAIL_FROM="Mi Marca <no-reply@mi-dominio.com>"
BRAND_NAME=Mi Marca
BRAND_COLOR=#7A2E8E
BRAND_DIR=/etc/mi-marca
```

Los secretos viven fuera del repositorio (archivos con modo 600 o el panel de variables del hosting); no se pegan en chats ni se imprimen en logs.

## 4. Base de datos

1. Crear la base en Postgres 17 con el rol dueño (`DATABASE_ADMIN_URL`).
2. Aplicar las migraciones: `DATABASE_ADMIN_URL=... node packages/db/dist/cli.js` (en la imagen: `docker run --env-file .env.production <imagen> node packages/db/dist/cli.js`).
3. Las migraciones crean `app_user` y `auth_user` **sin** contraseña ni login: darles `ALTER ROLE app_user LOGIN PASSWORD '...'` (y lo mismo `auth_user`) con contraseñas largas
   y poner esas contraseñas en `DATABASE_URL` y `AUTH_DATABASE_URL`. `platform_writer` queda sin login.
4. Comprobar que, conectado como `app_user` y sin fijar un negocio, no se ve ningún dato (RLS aplica).

## 5. Construir y levantar

```bash
docker build -t mi-instalacion .
docker run --env-file .env.production -v /etc/mi-marca:/etc/mi-marca:ro -p 3000:3000 mi-instalacion
```

Poner delante un balanceador o el hosting con HTTPS y apuntar los dos dominios al servicio. Salud: `GET /health`.

## 6. Primer acceso

1. Crear el administrador de la plataforma: `ADMIN_PASSWORD=... npm run auth:create-admin -w @hablahora/api -- <email> "<nombre>"` (la contraseña va por variable, no por argumento).
2. Entrar a `CONSOLE_URL/plataforma`, **Configuración**: escribir el aviso de privacidad del chat (debe nombrar a los proveedores de IA que use la instalación).
3. **Rubros** y **Planes**: revisar los que vienen. **Negocios**: crear el primero; la invitación llega por correo al dueño.

## 7. Comprobación

- [ ] `https://app…` y `https://chat…` abren y muestran el nombre, el logo y los colores de la marca (pestaña, favicon, login, menú, pie del chat).
- [ ] `GET /api/brand` devuelve el nombre y las rutas de logo e ícono.
- [ ] El correo de invitación llega con el nombre de la marca y desde `EMAIL_FROM`.
- [ ] Un chat de prueba completo: reservar, mover y cancelar, con su traza en la consola.
- [ ] Con el negocio suspendido, el chat responde "no disponible".
- [ ] Un negocio de un país sin Claude usa Gemini (Plataforma → Negocios muestra el proveedor).

## 8. Actualizar

Se despliega siempre la misma versión del código con las **migraciones antes** que la imagen nueva. La marca no se pierde: está en el entorno y en la carpeta, no en la imagen.
Antes de actualizar: copia de la base y revisar `README.md`/`docs/ROADMAP.md` por cambios de variables.

## 9. Límites

- Una instalación = una marca. Para dos marcas, dos instalaciones.
- El sitio público de cada compañía (landing) lo hace cada una; esta versión no lo parametriza.
- Los tipos de letra son los del producto; los identificadores internos del código para incrustar el chat (`embed.js`) conservan su nombre original.
- Las cuentas de Meta, Google y correo son de cada compañía; esta guía no las crea.
