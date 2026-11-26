-- Alojamiento: tercer modelo de reserva ("stay"), habitaciones por noche para hoteles pequeños.
-- Una reserva de alojamiento reutiliza bookings / booking_resources: starts_at es la entrada
-- (fecha + hora de check-in) y ends_at la salida (fecha + hora de check-out), como instantes ya
-- calculados en la zona del sitio. La EXCLUDE de booking_resources, de intervalo semiabierto, deja
-- que una salida a las 11:00 y una entrada a las 15:00 del mismo día compartan habitación.
-- Un tipo de habitación es un servicio (resource_kind 'room'); cada habitación, un recurso.

-- 1. El rubro puede ser de alojamiento. La restricción se creó sin nombre en 0016
--    (Postgres la llama business_types_booking_model_check; si no existe, esta migración falla a propósito).
ALTER TABLE business_types DROP CONSTRAINT business_types_booking_model_check;
ALTER TABLE business_types ADD CONSTRAINT business_types_booking_model_check
  CHECK (booking_model IN ('staff', 'table', 'stay'));

-- 2. Estadía mínima y máxima por tipo de habitación (noches; null = sin tope).
ALTER TABLE services
  ADD COLUMN min_nights int CHECK (min_nights >= 1),
  ADD COLUMN max_nights int CHECK (max_nights >= 1),
  ADD CONSTRAINT services_nights_range CHECK (max_nights IS NULL OR min_nights IS NULL OR max_nights >= min_nights);

-- 3. Lo que se congela al apartar: noches y precio por noche (unidad mínima de la moneda).
--    El total lo calcula el código (unit_price x nights). Solo las estadías los llenan.
ALTER TABLE bookings
  ADD COLUMN nights int CHECK (nights >= 1),
  ADD COLUMN unit_price int CHECK (unit_price >= 0);

-- 4. Horas de entrada y salida del sitio. Cambiarlas no mueve las reservas ya hechas
--    (guardan sus instantes). El código exige salida antes que entrada y nunca las 00:00.
ALTER TABLE booking_policies
  ADD COLUMN check_in_time  time NOT NULL DEFAULT '15:00',
  ADD COLUMN check_out_time time NOT NULL DEFAULT '11:00';

-- 5. Rubro de ejemplo: Hotel (alojamiento).
INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, agent_instructions_es, agent_instructions_en, defaults, sort_order) VALUES
  ($t$hotel$t$, $t$Hotel (alojamiento)$t$, $t$Hotel (lodging)$t$, 'stay',
   $j${"es": {"one": "Habitación", "other": "Habitaciones"}, "en": {"one": "Room", "other": "Rooms"}}$j$::jsonb,
   $t$Pregunta la fecha de entrada (check-in), la de salida (check-out), cuántas personas son y qué tipo de habitación prefiere. Los precios, el total y las horas de entrada y salida salen de los resultados de las herramientas: nunca los inventes. Datos como desayuno o estacionamiento salen de lo que sabes del negocio. Si el grupo supera la capacidad de las habitaciones o pide algo especial, deriva a una persona (request_human).$t$,
   $t$Ask for the check-in date, the check-out date, how many guests there are and which room type they prefer. Prices, totals and the check-in and check-out times come from the tool results: never make them up. Details such as breakfast or parking come from what you know about the business. If the group is larger than the rooms can hold or the guest has a special request, hand off to a person (request_human).$t$,
   $j${"stay": {"checkInTime": "15:00", "checkOutTime": "11:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 120, "maxAdvanceDays": 365, "cancelCutoffMin": 2880, "autoConfirm": true, "maxPartySize": 4}, "chat": {"palette": "pacifico"}, "roomTypes": [{"name": "Individual", "nameEn": "Single", "description": "Habitación individual.", "descriptionEn": "Single room.", "capacity": 1, "count": 2, "roomPrefix": "Individual", "pricePerNight": {"CLP": 40000, "USD": 6000}, "minNights": 1, "maxNights": 30}, {"name": "Doble", "nameEn": "Double", "description": "Habitación doble.", "descriptionEn": "Double room.", "capacity": 2, "count": 4, "roomPrefix": "Doble", "pricePerNight": {"CLP": 60000, "USD": 9000}, "minNights": 1}, {"name": "Familiar", "nameEn": "Family", "description": "Habitación familiar para hasta cuatro personas.", "descriptionEn": "Family room for up to four guests.", "capacity": 4, "count": 2, "roomPrefix": "Familiar", "pricePerNight": {"CLP": 90000, "USD": 13000}, "minNights": 1}]}$j$::jsonb, 80);
