-- Base de conocimiento: fuentes (archivos, enlaces y texto pegado) que el agente busca como en un Notebook.
-- Solo se guarda el TEXTO extraído (nunca los bytes del archivo original) y nada de lo subido se sirve de vuelta.
-- Sin extensiones: la búsqueda usa los diccionarios 'spanish' e 'english' de Postgres y los acentos
-- se normalizan en el código (columna norm), así que no depende de privilegios del hosting.

-- 1. Fuentes. location_id NULL = compartida por todos los sitios de la empresa.
CREATE TABLE knowledge_sources (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  location_id    uuid REFERENCES locations(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('file', 'link', 'note')),
  title          text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  status         text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'ready', 'failed')),
  -- texto corto y comprensible para el negocio (nunca detalles internos)
  error          text CHECK (char_length(error) <= 500),
  url            text CHECK (char_length(url) <= 2048),
  filename       text CHECK (char_length(filename) <= 255),
  mime           text CHECK (char_length(mime) <= 120),
  source_bytes   integer CHECK (source_bytes >= 0),
  char_count     integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  chunk_count    integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  -- sha256 del texto extraído: si no cambió al volver a leer un enlace, no se reindexa
  content_hash   text CHECK (char_length(content_hash) <= 64),
  -- solo enlaces: volver a leerlos cada día
  auto_sync      boolean NOT NULL DEFAULT false,
  -- fallos seguidos al volver a leer; con 3 se pausa auto_sync
  sync_failures  integer NOT NULL DEFAULT 0 CHECK (sync_failures >= 0),
  last_synced_at timestamptz,
  next_sync_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_sources_tenant_status ON knowledge_sources (tenant_id, status);
CREATE INDEX knowledge_sources_due ON knowledge_sources (next_sync_at) WHERE kind = 'link' AND auto_sync;
ALTER TABLE knowledge_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_sources
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 2. Fragmentos (~800 caracteres, con solape). text es el original (lo que se muestra y se entrega al
--    agente); norm es minúsculas y sin acentos, solo para buscar. location_id copia el de la fuente.
CREATE TABLE knowledge_chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  source_id   uuid NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  location_id uuid REFERENCES locations(id) ON DELETE CASCADE,
  position    integer NOT NULL CHECK (position >= 0),
  -- desde qué carácter del texto completo empieza el fragmento (para rearmar el texto sin el solape)
  char_start  integer NOT NULL DEFAULT 0 CHECK (char_start >= 0),
  text        text NOT NULL,
  norm        text NOT NULL,
  tsv_es      tsvector GENERATED ALWAYS AS (to_tsvector('spanish'::regconfig, norm)) STORED,
  tsv_en      tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, norm)) STORED
);
CREATE INDEX knowledge_chunks_tsv_es ON knowledge_chunks USING gin (tsv_es);
CREATE INDEX knowledge_chunks_tsv_en ON knowledge_chunks USING gin (tsv_en);
CREATE INDEX knowledge_chunks_source ON knowledge_chunks (source_id, position);
CREATE INDEX knowledge_chunks_scope ON knowledge_chunks (tenant_id, location_id);
ALTER TABLE knowledge_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_chunks
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- 3. Límite por plan (NULL = sin límite).
ALTER TABLE plans ADD COLUMN max_knowledge_sources integer CHECK (max_knowledge_sources > 0);
UPDATE plans SET max_knowledge_sources = 5 WHERE name = 'Inicial';
UPDATE plans SET max_knowledge_sources = 25 WHERE name = 'Profesional';

-- 4. Trabajo en segundo plano sin saltarse RLS más de lo justo: solo devuelven ids o un conteo.
--    Enlaces con sincronización automática que ya toca volver a leer (listos, o fallidos pero no pausados:
--    al pausarse se apaga auto_sync). Después cada uno se procesa con withTenant.
CREATE FUNCTION knowledge_sources_due(p_now timestamptz DEFAULT now(), p_limit integer DEFAULT 20)
RETURNS TABLE (tenant_id uuid, id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT s.tenant_id, s.id
    FROM knowledge_sources s
   WHERE s.kind = 'link' AND s.auto_sync
     AND s.status IN ('ready', 'failed')
     AND s.next_sync_at <= p_now
   ORDER BY s.next_sync_at, s.id
   LIMIT GREATEST(0, LEAST(p_limit, 500))
$$;

-- Fuentes atascadas en 'processing' (el servidor se reinició a mitad de camino): pasan a 'failed'.
CREATE FUNCTION knowledge_expire_stuck(p_now timestamptz DEFAULT now(), p_minutes integer DEFAULT 10)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  UPDATE knowledge_sources
     SET status = 'failed',
         error = 'Se interrumpió el procesamiento: vuelve a subirla.',
         updated_at = p_now
   WHERE status = 'processing'
     AND updated_at < p_now - make_interval(mins => GREATEST(p_minutes, 0));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Por defecto cualquiera podría ejecutarlas: solo la app.
REVOKE EXECUTE ON FUNCTION knowledge_sources_due(timestamptz, integer), knowledge_expire_stuck(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge_sources_due(timestamptz, integer), knowledge_expire_stuck(timestamptz, integer) TO app_user;
