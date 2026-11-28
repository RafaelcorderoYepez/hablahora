-- Base común de canales de mensajería (WhatsApp hoy; Instagram y Messenger después).
--   channel_connections  la cuenta externa de cada sitio en cada canal, con su token CIFRADO
--   inbound_events       deduplicación genérica de entregas (reemplaza a wa_inbound_events para todo lo nuevo)
--   resolve_channel_location()  (proveedor, cuenta) -> (negocio, sitio), solo ids
-- Estilo: estados como text + CHECK; tablas del negocio con RLS forzado (como Pedidos y Google Calendar).

-- 1. Conexión por sitio y canal.
CREATE TABLE channel_connections (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id         uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  provider            text NOT NULL CHECK (provider IN ('whatsapp', 'instagram', 'messenger')),
  -- phone_number_id (WhatsApp), id de la cuenta de Instagram o id de la página (Messenger)
  external_account_id text NOT NULL CHECK (char_length(external_account_id) BETWEEN 1 AND 200),
  display_name        text CHECK (char_length(display_name) <= 200),
  -- AES-256-GCM (core/integrations/crypto.ts) con AAD = id de esta fila: un blob copiado a otra conexión no se
  -- descifra. NULL = sin token propio (WhatsApp con el token global del entorno).
  token_enc           bytea,
  token_expires_at    timestamptz,
  status              text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'expired', 'error', 'disabled')),
  last_error          text CHECK (char_length(last_error) <= 500),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- una cuenta externa pertenece a un solo sitio del mundo; un sitio tiene una cuenta por canal
  UNIQUE (provider, external_account_id),
  UNIQUE (location_id, provider)
);

-- 2. Deduplicación genérica. Meta reintenta entregas; la clave es (canal, id del mensaje en ese canal).
--    wa_inbound_events se queda (sin uso nuevo) para no tocar datos; sus ids se copian aquí. La copia va ANTES
--    de activar RLS: con RLS forzado ni el dueño podría insertar sin tenant.
CREATE TABLE inbound_events (
  provider   text NOT NULL CHECK (provider IN ('whatsapp', 'instagram', 'messenger')),
  event_id   text NOT NULL,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);
INSERT INTO inbound_events (provider, event_id, tenant_id, created_at)
  SELECT 'whatsapp', wa_message_id, tenant_id, received_at FROM wa_inbound_events
  ON CONFLICT DO NOTHING;

-- 3. RLS forzado.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['channel_connections', 'inbound_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 4. Canales de la conversación.
ALTER TABLE conversations DROP CONSTRAINT conversations_channel;
ALTER TABLE conversations ADD CONSTRAINT conversations_channel
  CHECK (channel IN ('whatsapp', 'web', 'instagram', 'messenger'));

-- 5. Resolver (proveedor, cuenta) -> sitio, antes de conocer el negocio. Solo ids, y solo conexiones en buen estado.
--    Convive con resolve_wa_location (que se queda tal cual): para 'whatsapp', si NO existe ninguna conexión de
--    esa cuenta, se cae al camino de siempre (locations.wa_phone_number_id, con el token global del entorno).
--    Si existe una conexión que no está 'ok' (vencida, con error, desactivada), la cuenta queda cerrada: no
--    se cae al camino antiguo.
CREATE FUNCTION resolve_channel_location(p_provider text, p_account text)
RETURNS TABLE (tenant_id uuid, location_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.tenant_id, c.location_id
    FROM channel_connections c
   WHERE c.provider = p_provider AND c.external_account_id = p_account AND c.status = 'ok'
  UNION ALL
  SELECT l.tenant_id, l.id
    FROM locations l
   WHERE p_provider = 'whatsapp'
     AND l.wa_phone_number_id = p_account
     AND NOT EXISTS (SELECT 1 FROM channel_connections c
                      WHERE c.provider = p_provider AND c.external_account_id = p_account)
$$;

REVOKE EXECUTE ON FUNCTION resolve_channel_location(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_channel_location(text, text) TO app_user;
