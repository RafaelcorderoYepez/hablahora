-- WhatsApp: plantillas, consentimiento y recordatorios (fase 2).
-- Fuera de las 24 h de servicio solo se escribe con PLANTILLAS aprobadas por Meta (categoría "utility" para recordatorios y
-- avisos de una reserva). Las crea y aprueba el negocio en Meta; aquí solo se guarda cuál usar para cada evento.
-- Estilo: estados como text + CHECK; tablas del negocio con RLS forzado (como Pedidos, Google Calendar y los canales).

-- 1. Plantillas por sitio y evento.
--    hours_before solo vale para 'booking_reminder' (de 1 a 168 h = 7 días); en los otros dos eventos no se usa.
--    status: lo último que dijo Meta de esa plantilla (unchecked = nunca se consultó). last_reconciled_at reparte los lotes
--    del trabajo de forma justa: el sitio menos atendido va primero.
CREATE TABLE whatsapp_template_settings (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id        uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  event              text NOT NULL CHECK (event IN ('booking_reminder', 'booking_confirmed', 'booking_cancelled')),
  template_name      text NOT NULL CHECK (template_name ~ '^[a-z0-9_]{1,255}$'),
  language           text NOT NULL CHECK (language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
  enabled            boolean NOT NULL DEFAULT false,
  hours_before       integer NOT NULL DEFAULT 24 CHECK (hours_before BETWEEN 1 AND 168),
  status             text NOT NULL DEFAULT 'unchecked'
                       CHECK (status IN ('unchecked', 'approved', 'pending', 'rejected', 'paused', 'not_found', 'error')),
  status_checked_at  timestamptz,
  last_reconciled_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id, event)
);

-- 2. Un aviso por reserva y evento (único): el reconciliador deriva las filas del estado de las reservas.
--    state: pending (por enviar o esperando), sending (reclamada por un trabajo), sent / delivered / read (los estados de
--    entrega que Meta manda al webhook; solo avanzan), failed, skipped (no corresponde: sin consentimiento, teléfono
--    inválido...), cancelled (la reserva cambió y el aviso ya no aplica), unconfirmed (el envío pudo haberlo aceptado Meta:
--    tiempo agotado, respuesta sin id, fallo al anotar el resultado o proceso caído; NO se reenvía: como mucho una vez).
--    last_error y skip_reason son códigos FIJOS (nunca texto de Meta ni datos del cliente).
CREATE TABLE booking_reminders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  booking_id      uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  location_id     uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  event           text NOT NULL CHECK (event IN ('booking_reminder', 'booking_confirmed', 'booking_cancelled')),
  state           text NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled', 'unconfirmed')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  wamid           text CHECK (char_length(wamid) <= 200),
  last_error      text CHECK (char_length(last_error) <= 100),
  skip_reason     text CHECK (char_length(skip_reason) <= 100),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (booking_id, event)
);
CREATE INDEX booking_reminders_due ON booking_reminders (location_id, next_attempt_at) WHERE state = 'pending';
CREATE INDEX booking_reminders_sending ON booking_reminders (location_id, updated_at) WHERE state = 'sending';
CREATE INDEX booking_reminders_wamid ON booking_reminders (wamid) WHERE wamid IS NOT NULL;

-- 3. RLS forzado.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['whatsapp_template_settings', 'booking_reminders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 4. Consentimiento para mensajes iniciados por el negocio (política de WhatsApp: el cliente debe haberlos aceptado).
--    optin_at/source: cuándo y cómo lo dio (escribió por WhatsApp, el agente se lo preguntó y dijo que sí, o el equipo).
--    optout_at: "BAJA" / "STOP". Se puede enviar solo si hay optin_at y no hay una baja igual o más nueva.
ALTER TABLE customers
  ADD COLUMN whatsapp_optin_at     timestamptz,
  ADD COLUMN whatsapp_optin_source text CHECK (whatsapp_optin_source IN ('whatsapp_chat', 'agent_asked', 'staff')),
  ADD COLUMN whatsapp_optout_at    timestamptz;
ALTER TABLE customers ADD CONSTRAINT customers_whatsapp_optin_shape
  CHECK ((whatsapp_optin_at IS NULL) = (whatsapp_optin_source IS NULL));

-- 5. Sitios con algo que reconciliar (para el trabajo): solo pares (negocio, sitio) con plantillas activadas, una conexión
--    PROPIA 'ok' y el negocio activo. SOLO ids: el trabajo entra después con withTenant() a leer el resto. El menos
--    atendido va primero (last_reconciled_at), así que un lote acotado termina sirviendo a todos. p_now es el instante de
--    la pasada (con reloj simulado en los tests): no se atiende un sitio "atendido en el futuro".
CREATE FUNCTION whatsapp_reminders_due(p_now timestamptz, p_limit integer)
RETURNS TABLE (tenant_id uuid, location_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.tenant_id, s.location_id
    FROM whatsapp_template_settings s
    JOIN tenants t ON t.id = s.tenant_id AND t.status = 'active'
    JOIN channel_connections c ON c.location_id = s.location_id AND c.provider = 'whatsapp' AND c.mode = 'own' AND c.status = 'ok'
   WHERE s.enabled
   GROUP BY s.tenant_id, s.location_id
  HAVING min(coalesce(s.last_reconciled_at, '-infinity'::timestamptz)) <= p_now
   ORDER BY min(coalesce(s.last_reconciled_at, '-infinity'::timestamptz)), s.location_id
   LIMIT GREATEST(0, LEAST(p_limit, 500))
$$;

REVOKE EXECUTE ON FUNCTION whatsapp_reminders_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION whatsapp_reminders_due(timestamptz, integer) TO app_user;
