-- Horario y Chat web dejan de ser páginas ocultables: el chat las necesita para atender (el chequeo de
-- onboarding exige horario y dirección del chat), y ocultarlas dejaba al dueño sin dónde arreglar un paso
-- pendiente. La lista cerrada queda en metrics, policies y knowledge (HIDEABLE_PAGES de contracts).

-- primero se limpian los valores que ya no se permiten, para que el CHECK nuevo no falle
UPDATE business_types SET hidden_pages = array_remove(array_remove(hidden_pages, 'hours'), 'webChat');

ALTER TABLE business_types DROP CONSTRAINT business_types_hidden_pages_check;
ALTER TABLE business_types
  ADD CONSTRAINT business_types_hidden_pages_check
    CHECK (hidden_pages <@ ARRAY['metrics', 'policies', 'knowledge']::text[]
           AND text_array_is_unique(hidden_pages));
