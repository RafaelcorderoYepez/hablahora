-- Rubros, planes y ajustes de la plataforma: solo lectura para app_user.
-- Son datos de TODA la plataforma (sin RLS) y los privilegios por defecto de la migración base
-- le daban INSERT/UPDATE/DELETE a app_user. Ahora solo se escriben desde `withPlatformWrite`
-- (core/src/db/platform-write.ts), que activa el rol platform_writer con SET LOCAL ROLE.
--
-- Límite honesto: quien logre ejecutar SQL arbitrario con la conexión de la API puede hacer
-- SET ROLE platform_writer. Esto protege contra errores y código de negocio que toque estas
-- tablas por accidente; una separación total exigiría credenciales distintas.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'platform_writer') THEN
    CREATE ROLE platform_writer NOLOGIN;
  END IF;
END $$;

REVOKE INSERT, UPDATE, DELETE ON business_types, plans, platform_settings FROM app_user;

GRANT USAGE ON SCHEMA public TO platform_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON business_types, plans, platform_settings TO platform_writer;
-- Contar negocios por rubro y por plan (PLAN_SQL y TYPE_SQL, dentro de la misma transacción).
-- Nada sobre reservas, clientes, conversaciones ni el resto de las tablas de negocio.
GRANT SELECT ON tenants TO platform_writer;

-- Sin INHERIT: app_user no hereda estos permisos; solo los obtiene con un SET ROLE explícito.
GRANT platform_writer TO app_user WITH INHERIT FALSE, SET TRUE;
