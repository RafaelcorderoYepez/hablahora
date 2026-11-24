-- A nombre de quién es cada reserva cuando no es el cliente que la pidió (p. ej. un cliente
-- reserva para él y para su pareja con el mismo contacto). NULL = el nombre del cliente.
-- Antes, el nombre que daba el agente al apartar renombraba al cliente.
ALTER TABLE bookings ADD COLUMN guest_name text CHECK (char_length(guest_name) BETWEEN 1 AND 120);
