-- Rubros (tipos de negocio) como datos de la plataforma, no como código.
-- Cada rubro trae el horario, las políticas, los servicios, las mesas y las instrucciones
-- del agente con que arranca un negocio nuevo; el owner los edita desde su consola.
-- Son datos de la plataforma, no de un negocio: sin RLS, como plans.
-- tenants.vertical (texto libre, sin uso real) se reemplaza por una referencia al rubro.

CREATE TABLE business_types (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- identificador estable (script de alta, URLs); no se cambia después
  key                   text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name_es               text NOT NULL,
  name_en               text NOT NULL,
  -- 'staff': citas con una persona; 'table': mesas
  booking_model         text NOT NULL CHECK (booking_model IN ('staff', 'table')),
  -- {"es":{"one":"Estilista","other":"Estilistas"},"en":{...}}
  staff_label           jsonb NOT NULL,
  agent_instructions_es text,
  agent_instructions_en text,
  -- horario, políticas, estilo del chat, servicios y mesas (se valida en el código: BusinessTypeDefaults)
  defaults              jsonb NOT NULL,
  is_active             boolean NOT NULL DEFAULT true,
  sort_order            integer NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, agent_instructions_es, agent_instructions_en, defaults, sort_order) VALUES
  ($t$salon$t$, $t$Salón de belleza$t$, $t$Hair salon$t$, 'staff', $j${"es": {"one": "Estilista", "other": "Estilistas"}, "en": {"one": "Stylist", "other": "Stylists"}}$j$::jsonb,
   $t$Pregunta qué servicio quiere la persona y si tiene preferencia por algún estilista. Para color o tratamientos largos, avisa que la duración puede variar según el largo del pelo.$t$,
   $t$Ask which service the person wants and whether they prefer a particular stylist. For color or long treatments, mention that the duration may vary with hair length.$t$,
   $j${"hours": {"weekdays": [2, 3, 4, 5, 6], "start": "09:00", "end": "19:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Corte de mujer", "nameEn": "Women's haircut", "description": "Corte con lavado y secado.", "descriptionEn": "Cut with wash and blow-dry.", "durationMin": 60, "price": {"CLP": 18000, "USD": 5500}}, {"name": "Color", "nameEn": "Color", "description": "Tinte completo con lavado.", "descriptionEn": "Full color with wash.", "durationMin": 120, "price": {"CLP": 45000, "USD": 12000}}, {"name": "Peinado", "nameEn": "Styling", "description": "Brushing, ondas o recogido.", "descriptionEn": "Blowout, waves or an updo.", "durationMin": 45, "price": {"CLP": 20000, "USD": 4000}}]}$j$::jsonb, 10),
  ($t$barberia$t$, $t$Barbería$t$, $t$Barbershop$t$, 'staff', $j${"es": {"one": "Barbero", "other": "Barberos"}, "en": {"one": "Barber", "other": "Barbers"}}$j$::jsonb,
   $t$Pregunta si quiere corte, barba o ambos y si prefiere a un barbero en particular. Los cortes son rápidos: ofrece el primer horario libre.$t$,
   $t$Ask whether the client wants a haircut, a beard trim or both, and whether they prefer a particular barber. Cuts are quick: offer the first free slot.$t$,
   $j${"hours": {"weekdays": [1, 2, 3, 4, 5, 6], "start": "09:00", "end": "20:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Corte", "nameEn": "Haircut", "description": "Corte con máquina o tijera.", "descriptionEn": "Clipper or scissor cut.", "durationMin": 30, "price": {"CLP": 10000, "USD": 3000}}, {"name": "Barba", "nameEn": "Beard trim", "description": "Perfilado y arreglo de barba.", "descriptionEn": "Beard shaping and trim.", "durationMin": 20, "price": {"CLP": 7000, "USD": 1800}}, {"name": "Corte y barba", "nameEn": "Haircut and beard", "description": "Corte completo más arreglo de barba.", "descriptionEn": "Full haircut plus beard trim.", "durationMin": 45, "price": {"CLP": 15000, "USD": 4500}}]}$j$::jsonb, 20),
  ($t$clinica$t$, $t$Clínica$t$, $t$Clinic$t$, 'staff', $j${"es": {"one": "Profesional", "other": "Profesionales"}, "en": {"one": "Practitioner", "other": "Practitioners"}}$j$::jsonb,
   $t$Pregunta si es primera consulta o control y con qué profesional. No des consejos médicos ni diagnósticos: para urgencias o dudas clínicas, deriva a una persona.$t$,
   $t$Ask whether it is a first visit or a follow-up and with which practitioner. Do not give medical advice or diagnoses: for emergencies or clinical questions, hand off to a person.$t$,
   $j${"hours": {"weekdays": [1, 2, 3, 4, 5], "start": "08:00", "end": "17:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Consulta general", "nameEn": "General consultation", "description": "Primera consulta o control.", "descriptionEn": "First visit or follow-up.", "durationMin": 30, "price": {"CLP": 35000, "USD": 8000}}, {"name": "Control", "nameEn": "Follow-up", "description": "Revisión de un tratamiento en curso.", "descriptionEn": "Review of an ongoing treatment.", "durationMin": 20, "price": {"CLP": 25000, "USD": 5000}}]}$j$::jsonb, 30),
  ($t$estetica$t$, $t$Centro de estética$t$, $t$Aesthetics center$t$, 'staff', $j${"es": {"one": "Especialista", "other": "Especialistas"}, "en": {"one": "Specialist", "other": "Specialists"}}$j$::jsonb,
   $t$Pregunta qué tratamiento busca la persona y si tiene alguna alergia o condición de la piel que el equipo deba saber.$t$,
   $t$Ask which treatment the person is looking for and whether they have any allergy or skin condition the team should know about.$t$,
   $j${"hours": {"weekdays": [2, 3, 4, 5, 6], "start": "10:00", "end": "19:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Limpieza facial", "nameEn": "Facial cleansing", "description": "Limpieza profunda e hidratación.", "descriptionEn": "Deep cleansing and hydration.", "durationMin": 60, "price": {"CLP": 30000, "USD": 7000}}, {"name": "Manicure", "nameEn": "Manicure", "description": "Limado, cutículas y esmaltado.", "descriptionEn": "Filing, cuticle care and polish.", "durationMin": 45, "price": {"CLP": 12000, "USD": 2500}}, {"name": "Depilación de cejas", "nameEn": "Eyebrow waxing", "description": "Diseño y depilación de cejas.", "descriptionEn": "Eyebrow shaping and waxing.", "durationMin": 20, "price": {"CLP": 8000, "USD": 1500}}]}$j$::jsonb, 40),
  ($t$tecnologia$t$, $t$Servicios de Tecnología$t$, $t$Technology services$t$, 'staff', $j${"es": {"one": "Técnico", "other": "Técnicos"}, "en": {"one": "Technician", "other": "Technicians"}}$j$::jsonb,
   $t$Pregunta qué equipo o servicio tiene el problema y si prefiere atención remota o presencial. Pide un teléfono o correo de contacto por si el técnico necesita confirmar detalles.$t$,
   $t$Ask which device or service has the problem and whether the client prefers remote or on-site help. Ask for a phone or email in case the technician needs to confirm details.$t$,
   $j${"hours": {"weekdays": [1, 2, 3, 4, 5], "start": "09:00", "end": "18:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Diagnóstico técnico", "nameEn": "Technical diagnosis", "description": "Revisión del equipo o servicio y presupuesto.", "descriptionEn": "Review of the device or service, with a quote.", "durationMin": 60, "price": {"CLP": 25000, "USD": 3000}}, {"name": "Soporte remoto", "nameEn": "Remote support", "description": "Atención a distancia por videollamada o acceso remoto.", "descriptionEn": "Remote help by video call or remote access.", "durationMin": 45, "price": {"CLP": 20000, "USD": 2500}}, {"name": "Instalación y configuración", "nameEn": "Installation and setup", "description": "Instalación y puesta en marcha de equipos o programas.", "descriptionEn": "Installation and setup of devices or software.", "durationMin": 120, "price": {"CLP": 45000, "USD": 5500}}, {"name": "Reunión de asesoría", "nameEn": "Advisory meeting", "description": "Conversación para evaluar qué necesitas.", "descriptionEn": "A conversation to assess what you need.", "durationMin": 30, "price": null}]}$j$::jsonb, 50),
  ($t$restaurante$t$, $t$Restaurante$t$, $t$Restaurant$t$, 'table', $j${"es": {"one": "Mesa", "other": "Mesas"}, "en": {"one": "Table", "other": "Tables"}}$j$::jsonb,
   $t$Pregunta para cuántas personas es la reserva, el día y la hora. Pregunta si hay pedidos especiales: alergias, silla para niños o una celebración.$t$,
   $t$Ask for the party size, the date and the time. Ask about special requests: allergies, a high chair or a celebration.$t$,
   $j${"hours": {"weekdays": [2, 3, 4, 5, 6, 0], "start": "12:00", "end": "23:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true, "maxPartySize": 6, "pacingMaxCovers": 20}, "chat": {"palette": "pacifico"}, "services": [{"name": "Mesa almuerzo", "nameEn": "Lunch table", "description": "", "descriptionEn": "", "durationMin": 90, "price": null, "bufferAfterMin": 15, "durationRules": [{"partyMax": 2, "minutes": 75}, {"partyMax": 6, "minutes": 105}]}, {"name": "Mesa cena", "nameEn": "Dinner table", "description": "", "descriptionEn": "", "durationMin": 120, "price": null, "bufferAfterMin": 15, "durationRules": [{"partyMax": 2, "minutes": 90}, {"partyMax": 6, "minutes": 135}]}], "tables": [{"name": "Mesa 1", "capacityMin": 1, "capacityMax": 2}, {"name": "Mesa 2", "capacityMin": 1, "capacityMax": 2}, {"name": "Mesa 3", "capacityMin": 2, "capacityMax": 4}, {"name": "Mesa 4", "capacityMin": 2, "capacityMax": 4}, {"name": "Mesa 5", "capacityMin": 4, "capacityMax": 6}]}$j$::jsonb, 60);


ALTER TABLE tenants ADD COLUMN business_type_id uuid REFERENCES business_types(id);

UPDATE tenants t SET business_type_id = bt.id
  FROM business_types bt
 WHERE bt.key = CASE t.vertical
   WHEN 'barbershop' THEN 'barberia'
   WHEN 'clinic' THEN 'clinica'
   WHEN 'aesthetics' THEN 'estetica'
   WHEN 'restaurant' THEN 'restaurante'
   ELSE 'salon'
 END;

ALTER TABLE tenants ALTER COLUMN business_type_id SET NOT NULL;
ALTER TABLE tenants DROP COLUMN vertical;
CREATE INDEX tenants_business_type_idx ON tenants (business_type_id);
