-- Recordatorios de citas por correo.
-- Calcado de los avisos de WhatsApp (0029): un reconciliador deriva los avisos del estado de las reservas, sin ganchos, y
-- los envía revalidando todo. Tablas PROPIAS (booking_reminders es de WhatsApp: su UNIQUE (booking_id, event) y su código
-- suponen un solo canal). Estilo: estados como text + CHECK; RLS forzado.

-- 1. Ajuste por sitio. Apagado por defecto: ningún negocio existente empieza a escribir a sus clientes por sí solo.
--    hours_before: de 1 a 168 h (7 días). last_reconciled_at reparte los lotes del trabajo de forma justa.
CREATE TABLE email_reminder_settings (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id        uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  enabled            boolean NOT NULL DEFAULT false,
  hours_before       integer NOT NULL DEFAULT 24 CHECK (hours_before BETWEEN 1 AND 168),
  last_reconciled_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (location_id)
);

-- 2. Un aviso por reserva (único).
--    state: pending (por enviar o esperando), sending (reclamado por un trabajo), sent, failed, skipped (no corresponde:
--    sin correo, ya se avisó por WhatsApp...), cancelled (la reserva cambió y el aviso ya no aplica).
--    last_error y skip_reason son códigos FIJOS (nunca texto del proveedor de correo ni datos del cliente).
CREATE TABLE booking_email_reminders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  booking_id      uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  location_id     uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  state           text NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text CHECK (char_length(last_error) <= 100),
  skip_reason     text CHECK (char_length(skip_reason) <= 100),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (booking_id)
);
CREATE INDEX booking_email_reminders_due ON booking_email_reminders (location_id, next_attempt_at) WHERE state = 'pending';
CREATE INDEX booking_email_reminders_sending ON booking_email_reminders (location_id, updated_at) WHERE state = 'sending';

-- 3. RLS forzado.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['email_reminder_settings', 'booking_email_reminders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 4. Sitios con algo que reconciliar (para el trabajo): solo pares (negocio, sitio) con el aviso encendido y el negocio
--    activo. SOLO ids: el trabajo entra después con withTenant() a leer el resto. El menos atendido va primero
--    (last_reconciled_at), así que un lote acotado termina sirviendo a todos. p_now es el instante de la pasada (con reloj
--    simulado en los tests): no se atiende un sitio "atendido en el futuro".
CREATE FUNCTION email_reminders_due(p_now timestamptz, p_limit integer)
RETURNS TABLE (tenant_id uuid, location_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.tenant_id, s.location_id
    FROM email_reminder_settings s
    JOIN tenants t ON t.id = s.tenant_id AND t.status = 'active'
   WHERE s.enabled AND coalesce(s.last_reconciled_at, '-infinity'::timestamptz) <= p_now
   ORDER BY coalesce(s.last_reconciled_at, '-infinity'::timestamptz), s.location_id
   LIMIT GREATEST(0, LEAST(p_limit, 500))
$$;

REVOKE EXECUTE ON FUNCTION email_reminders_due(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION email_reminders_due(timestamptz, integer) TO app_user;
