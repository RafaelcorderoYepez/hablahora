-- Colaboradores en varios sitios: un profesional es una sola fila de `resources`
-- y puede atender en varias sucursales de su empresa. Como la garantía contra la
-- doble reserva es por recurso (EXCLUDE en booking_resources), una reserva suya en
-- cualquier sitio ocupa esa hora en todos.

-- Sitios donde atiende cada profesional. resources.location_id queda como su
-- sitio de origen; la pertenencia real es esta tabla.
CREATE TABLE resource_locations (
  resource_id uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  location_id uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  PRIMARY KEY (resource_id, location_id)
);
CREATE INDEX resource_locations_location ON resource_locations (location_id);
ALTER TABLE resource_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE resource_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON resource_locations
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

INSERT INTO resource_locations (resource_id, location_id, tenant_id)
SELECT id, location_id, tenant_id FROM resources;

-- Todo recurso nuevo atiende al menos en su sitio de origen (así las altas
-- existentes —consola, plantillas, seeds— no necesitan saber de esta tabla).
CREATE FUNCTION resource_home_location() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO resource_locations (resource_id, location_id, tenant_id)
  VALUES (NEW.id, NEW.location_id, NEW.tenant_id)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER resources_home_location AFTER INSERT ON resources
  FOR EACH ROW EXECUTE FUNCTION resource_home_location();

-- El horario y las ausencias de un profesional son suyos, no de un sitio:
-- location_id NULL vale para todos los sitios donde atiende. Las reglas y
-- cierres del local siguen siendo de su sitio.
ALTER TABLE availability_rules ALTER COLUMN location_id DROP NOT NULL,
  ADD CONSTRAINT availability_rules_location_or_resource CHECK (location_id IS NOT NULL OR resource_id IS NOT NULL);
ALTER TABLE availability_exceptions ALTER COLUMN location_id DROP NOT NULL,
  ADD CONSTRAINT availability_exceptions_location_or_resource CHECK (location_id IS NOT NULL OR resource_id IS NOT NULL);

UPDATE availability_rules SET location_id = NULL WHERE resource_id IS NOT NULL;
UPDATE availability_exceptions SET location_id = NULL WHERE resource_id IS NOT NULL;

CREATE INDEX availability_rules_resource ON availability_rules (resource_id) WHERE resource_id IS NOT NULL;
CREATE INDEX availability_exceptions_resource ON availability_exceptions (resource_id) WHERE resource_id IS NOT NULL;
CREATE INDEX booking_resources_resource ON booking_resources (resource_id) WHERE is_active;
