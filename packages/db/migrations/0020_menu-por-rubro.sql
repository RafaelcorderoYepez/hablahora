-- Menú por rubro: páginas opcionales de la consola que el rubro oculta del menú lateral.
-- Es un atributo del rubro (como staff_label), no de `defaults`. Se guarda la lista de ocultas, no la de
-- visibles: una página nueva del futuro aparece por defecto. Ocultar no desactiva la función de la página.
-- Los valores permitidos son la lista cerrada de contracts (HIDEABLE_PAGES); sin repetidos.

-- Un CHECK no admite subconsultas, pero sí una función IMMUTABLE que las use.
CREATE FUNCTION text_array_is_unique(a text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT cardinality(a) = (SELECT count(DISTINCT x) FROM unnest(a) AS x) $$;

ALTER TABLE business_types
  ADD COLUMN hidden_pages text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT business_types_hidden_pages_check
    CHECK (hidden_pages <@ ARRAY['metrics', 'hours', 'policies', 'knowledge', 'webChat']::text[]
           AND text_array_is_unique(hidden_pages));
