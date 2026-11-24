-- Nombre que ven los clientes de un sitio: encabezado del chat, presentación del
-- agente y correos al cliente. Sirve cuando cada sitio es una línea de negocio
-- distinta (p. ej. "POS para clínicas dentales"). NULL = el nombre del negocio.
ALTER TABLE locations ADD COLUMN public_name text CHECK (char_length(public_name) BETWEEN 1 AND 120);
