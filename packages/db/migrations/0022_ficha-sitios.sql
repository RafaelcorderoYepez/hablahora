-- Información exclusiva por sitio y notas comunes de la empresa.
--
-- Ficha del sitio (locations): datos que el agente siempre conoce de ESE sitio, además de la dirección
-- (address, que ya existía). Todos son opcionales, de texto libre en el idioma del negocio, y un texto
-- vacío no se guarda (NULL): el CHECK exige al menos un carácter.
ALTER TABLE locations
  ADD COLUMN phone        text CHECK (char_length(phone)        BETWEEN 1 AND 40),
  ADD COLUMN directions   text CHECK (char_length(directions)   BETWEEN 1 AND 400),
  ADD COLUMN parking      text CHECK (char_length(parking)      BETWEEN 1 AND 300),
  ADD COLUMN public_hours text CHECK (char_length(public_hours) BETWEEN 1 AND 400),
  ADD COLUMN website      text CHECK (char_length(website)      BETWEEN 1 AND 300),
  ADD COLUMN social       text CHECK (char_length(social)       BETWEEN 1 AND 300);

-- Notas comunes de la empresa (tenants): lo que vale para todos sus sitios; el agente las lee antes de
-- las notas del sitio. Mismo tope que locations.agent_instructions en la API (8.000 caracteres).
ALTER TABLE tenants
  ADD COLUMN agent_instructions    text CHECK (char_length(agent_instructions)    BETWEEN 1 AND 8000),
  ADD COLUMN agent_instructions_en text CHECK (char_length(agent_instructions_en) BETWEEN 1 AND 8000);

-- RLS: las políticas existentes de locations y tenants son por fila, así que cubren las columnas nuevas.
