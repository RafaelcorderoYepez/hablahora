-- Google Calendar: espejo de reservas y bloqueo de horas ocupadas.
-- Cuatro tablas del negocio (tenant_id + RLS forzado, como las de Pedidos):
--   calendar_connections   la cuenta de Google conectada (una por negocio), con el refresh token CIFRADO
--   calendar_links         recurso -> calendario (uno por recurso), con las dos opciones y el estado del sondeo
--   external_busy          los intervalos ocupados del calendario del negocio: SOLO el periodo, nunca el título
--   booking_calendar_events lo ya copiado a Google de cada reserva (id del evento y huella del último estado)
-- Estilo: estados como text + CHECK (como knowledge_* y orders).

-- 1. Conexión: una cuenta de Google por negocio.
CREATE TABLE calendar_connections (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  provider          text NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  account_email     text CHECK (char_length(account_email) <= 320),
  -- AES-256-GCM: blob versionado (versión | nonce | etiqueta | texto cifrado); ver core/integrations/crypto.ts
  refresh_token_enc bytea NOT NULL,
  status            text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'revoked', 'error')),
  last_error        text CHECK (char_length(last_error) <= 500),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- 2. Vínculo recurso -> calendario. Un recurso, un calendario; un calendario puede servir a varios recursos.
CREATE TABLE calendar_links (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  resource_id    uuid NOT NULL UNIQUE REFERENCES resources(id) ON DELETE CASCADE,
  calendar_id    text NOT NULL CHECK (char_length(calendar_id) BETWEEN 1 AND 500),
  calendar_name  text CHECK (char_length(calendar_name) <= 300),
  -- copiar las reservas al calendario
  mirror         boolean NOT NULL DEFAULT true,
  -- bloquear en HablaHora las horas ocupadas del calendario
  import         boolean NOT NULL DEFAULT true,
  sync_token     text,
  -- último sondeo completo (sin syncToken): el token no admite ventana de fechas, así que se repite cada tanto
  -- para que la ventana avance
  full_synced_at timestamptz,
  last_synced_at timestamptz,
  -- última vez que el espejo atendió este vínculo (acuse, haya habido o no cambios): reparte los lotes de
  -- calendar_mirror_due de forma justa, el menos atendido primero
  last_mirrored_at timestamptz,
  -- última vez que "sincronizar ahora" lo incluyó en su lote (mismo fin: que ninguno quede siempre fuera)
  last_manual_sync_at timestamptz,
  status         text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  last_error     text CHECK (char_length(last_error) <= 500),
  attempts       integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_sync_at   timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calendar_links_due ON calendar_links (next_sync_at) WHERE status = 'ok';

-- 3. Ocupación importada. Nada de texto del evento: solo cuándo está ocupado el recurso.
CREATE TABLE external_busy (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  resource_id       uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  link_id           uuid NOT NULL REFERENCES calendar_links(id) ON DELETE CASCADE,
  external_event_id text NOT NULL CHECK (char_length(external_event_id) BETWEEN 1 AND 1024),
  period            tstzrange NOT NULL CHECK (NOT isempty(period)),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (link_id, external_event_id)
);
-- lo consulta la disponibilidad y el trigger de booking_resources (btree_gist ya está por la EXCLUDE de reservas)
CREATE INDEX external_busy_resource_period ON external_busy USING gist (resource_id, period);

-- 4. Reservas copiadas a Google. Una fila sin external_event_id es una copia que aún no se pudo crear
--    (guarda los reintentos); `detached` = el negocio borró el evento en Google: no se recrea mientras
--    la huella no cambie.
CREATE TABLE booking_calendar_events (
  booking_id        uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  link_id           uuid NOT NULL REFERENCES calendar_links(id) ON DELETE CASCADE,
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_event_id text,
  fingerprint       text NOT NULL DEFAULT '',
  detached          boolean NOT NULL DEFAULT false,
  last_synced_at    timestamptz,
  attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at   timestamptz,
  last_error        text CHECK (char_length(last_error) <= 500),
  PRIMARY KEY (booking_id, link_id)
);
CREATE INDEX booking_calendar_events_link ON booking_calendar_events (link_id);

-- 5. RLS forzado, igual que el resto.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['calendar_connections', 'calendar_links', 'external_busy', 'booking_calendar_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 6. Una reserva activa no puede pisar una hora ocupada del calendario externo. Una EXCLUDE solo compara
--    columnas de su tabla, así que se hace con un trigger que lanza el mismo exclusion_violation (23P01):
--    el motor ya lo trata como "otro se quedó con el recurso" (isBookingConflict) y prueba el siguiente.
--    Corre con los permisos de quien inserta (app_user con app.tenant_id): la política de external_busy deja
--    ver las filas del mismo negocio.
--    Carrera con la importación: la transacción que importa no ve una reserva sin confirmar y la que reserva
--    no ve un bloqueo sin confirmar. Por eso ambas toman el mismo candado de aviso por recurso (la
--    importación antes de escribir external_busy; este trigger antes de mirarla): la segunda espera a que la
--    primera termine y ve su resultado. Solo se toma si el recurso tiene un vínculo con importación, así que
--    las reservas de recursos sin Google no pagan nada más que una búsqueda por el índice único de resource_id.
CREATE FUNCTION booking_resources_external_busy_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.is_active THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_active AND OLD.resource_id = NEW.resource_id AND OLD.period = NEW.period THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM calendar_links WHERE resource_id = NEW.resource_id AND import) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('calendar_busy:' || NEW.resource_id::text, 0));
    IF EXISTS (SELECT 1 FROM external_busy WHERE resource_id = NEW.resource_id AND period && NEW.period) THEN
      RAISE EXCEPTION 'El recurso está ocupado en el calendario externo'
        USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER booking_resources_external_busy
  BEFORE INSERT OR UPDATE ON booking_resources
  FOR EACH ROW EXECUTE FUNCTION booking_resources_external_busy_guard();

-- 7. Vínculos que toca sincronizar, para los trabajos (sin tenant conocido, como knowledge_sources_due).
--    Solo devuelve ids; después cada uno se procesa con withTenant. Solo cuentas conectadas en buen estado.
CREATE FUNCTION calendar_sync_due(p_now timestamptz DEFAULT now(), p_limit integer DEFAULT 20)
RETURNS TABLE (tenant_id uuid, link_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT l.tenant_id, l.id
    FROM calendar_links l
    JOIN calendar_connections c ON c.tenant_id = l.tenant_id AND c.status = 'ok'
   WHERE l.status = 'ok'
     AND l.next_sync_at <= p_now
     AND (l.import OR l.mirror)
   ORDER BY l.next_sync_at, l.id
   LIMIT GREATEST(0, LEAST(p_limit, 500))
$$;

REVOKE EXECUTE ON FUNCTION calendar_sync_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendar_sync_due(timestamptz, integer) TO app_user;

-- 8. Vínculos cuyo espejo hay que reconciliar (cada minuto, para los trabajos). Solo ids; el menos atendido va primero
--    (last_mirrored_at), así que un lote acotado termina sirviendo a todos. Solo cuentas conectadas en buen estado.
CREATE FUNCTION calendar_mirror_due(p_limit integer DEFAULT 500)
RETURNS TABLE (tenant_id uuid, link_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT l.tenant_id, l.id
    FROM calendar_links l
    JOIN calendar_connections c ON c.tenant_id = l.tenant_id AND c.status = 'ok'
   WHERE l.status = 'ok' AND l.mirror
   ORDER BY coalesce(l.last_mirrored_at, 'epoch'::timestamptz), l.id
   LIMIT GREATEST(0, LEAST(p_limit, 2000))
$$;

REVOKE EXECUTE ON FUNCTION calendar_mirror_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION calendar_mirror_due(integer) TO app_user;
