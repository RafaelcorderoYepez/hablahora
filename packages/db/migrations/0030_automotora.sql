-- Inventario de vehículos (automotora): módulo `vehicles`, rubro "Automotora" como dato, unidades y ajustes.
-- Mismo estilo que Pedidos (0025): estados y tipos como text + CHECK que repiten los valores de contracts
-- (vehicles.ts); tablas del negocio con tenant_id y RLS forzado (política tenant_isolation).
-- El texto de una unidad es dato del negocio: el motor lo normaliza para buscar y nunca lo ejecuta.

-- 1. El módulo nuevo entra en las dos listas de módulos (rubro y negocio). tenants_modules_check sigue
--    NOT VALID, como en 0025: no revisa filas anteriores, pero sí toda escritura nueva.
ALTER TABLE business_types DROP CONSTRAINT business_types_modules_check;
ALTER TABLE business_types
  ADD CONSTRAINT business_types_modules_check
    CHECK (cardinality(modules) > 0 AND modules <@ ARRAY['booking', 'orders', 'vehicles']::text[] AND text_array_is_unique(modules));
ALTER TABLE tenants DROP CONSTRAINT tenants_modules_check;
ALTER TABLE tenants
  ADD CONSTRAINT tenants_modules_check
    CHECK (modules <@ ARRAY['booking', 'orders', 'vehicles']::text[] AND text_array_is_unique(modules)) NOT VALID;

-- 2. Unidades. El precio va en la unidad mínima de la moneda del negocio (NULL = "consultar").
--    La sucursal es donde está la unidad ahora; el agente busca en todo el stock de la empresa.
CREATE TABLE vehicles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  location_id  uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  -- código interno de stock (único por negocio, sin distinguir mayúsculas; ver el índice de abajo)
  stock_code   text NOT NULL CHECK (char_length(stock_code) BETWEEN 1 AND 40),
  brand        text NOT NULL CHECK (char_length(brand) BETWEEN 1 AND 60),
  model        text NOT NULL CHECK (char_length(model) BETWEEN 1 AND 60),
  version      text CHECK (char_length(version) BETWEEN 1 AND 80),
  year         smallint NOT NULL CHECK (year BETWEEN 1950 AND 2100),
  condition    text NOT NULL CHECK (condition IN ('new', 'used')),
  body_type    text NOT NULL CHECK (body_type IN ('sedan', 'suv', 'pickup', 'hatchback', 'citycar', 'van', 'coupe', 'convertible', 'wagon', 'other')),
  fuel         text NOT NULL CHECK (fuel IN ('gasoline', 'diesel', 'hybrid', 'electric', 'lpg', 'other')),
  transmission text NOT NULL CHECK (transmission IN ('manual', 'automatic', 'other')),
  mileage_km   integer CHECK (mileage_km >= 0),
  color        text CHECK (char_length(color) BETWEEN 1 AND 40),
  price        integer CHECK (price BETWEEN 0 AND 2000000000),
  price_note   text CHECK (char_length(price_note) BETWEEN 1 AND 80),
  status       text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold', 'hidden')),
  sold_at      timestamptz,
  description    text CHECK (char_length(description) BETWEEN 1 AND 1000),
  description_en text CHECK (char_length(description_en) BETWEEN 1 AND 1000),
  -- solo enlaces https; el servidor nunca los descarga (el motor valida cada uno)
  photos       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(photos) <= 10),
  -- texto normalizado (sin acentos, minúsculas, solo letras y dígitos) para marca, modelo y texto libre;
  -- los mantiene el motor con la misma función que normaliza la pregunta
  brand_norm   text NOT NULL,
  model_norm   text NOT NULL,
  search_norm  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- vendida = tiene fecha de venta, y solo ella
  CONSTRAINT vehicles_sold_at_check CHECK ((status = 'sold') = (sold_at IS NOT NULL))
);
CREATE UNIQUE INDEX vehicles_tenant_stock ON vehicles (tenant_id, lower(stock_code));
CREATE INDEX vehicles_tenant_status ON vehicles (tenant_id, status);
CREATE INDEX vehicles_tenant_brand_model ON vehicles (tenant_id, brand_norm, model_norm);
CREATE INDEX vehicles_tenant_price ON vehicles (tenant_id, price);
CREATE INDEX vehicles_location ON vehicles (location_id);

-- 3. Ajustes por negocio (sin fila = apagado, con precios visibles y sin aviso).
CREATE TABLE vehicle_settings (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants(id),
  enabled             boolean NOT NULL DEFAULT false,
  -- false: el agente dice "consultar" en vez del precio
  show_prices         boolean NOT NULL DEFAULT true,
  -- aviso que el agente repite con los precios (p. ej. "precio referencial, gastos aparte")
  price_disclaimer_es text CHECK (char_length(price_disclaimer_es) BETWEEN 1 AND 400),
  price_disclaimer_en text CHECK (char_length(price_disclaimer_en) BETWEEN 1 AND 400),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- 4. RLS forzado, igual que el resto.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vehicles', 'vehicle_settings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 5. Rubro "Automotora" como dato (se edita desde Plataforma → Rubros). Trae el módulo de vehículos y
--    dos servicios de visita con un asesor (sin precio). El inventario se carga después, en la consola.
INSERT INTO business_types (key, name_es, name_en, booking_model, staff_label, agent_instructions_es, agent_instructions_en, defaults, modules, sort_order) VALUES
  ($t$automotora$t$, $t$Automotora$t$, $t$Car dealership$t$, 'staff', $j${"es": {"one": "Asesor", "other": "Asesores"}, "en": {"one": "Advisor", "other": "Advisors"}}$j$::jsonb,
   $t$Eres el asistente de una automotora. Pregunta qué busca la persona: tipo de vehículo (sedán, SUV, camioneta, citycar...), presupuesto, si lo quiere nuevo o usado y, si ayuda, combustible o transmisión. Para mostrar vehículos usa siempre la búsqueda del inventario y habla solo de lo que devuelve (precio, año, kilometraje y sucursal); la disponibilidad es la del inventario en este momento y un asesor la confirma. Nunca prometas financiamiento, cuotas, tasas, descuentos, aprobaciones de crédito ni el valor de una retoma: eso lo ve un asesor. Una visita o una prueba de manejo es una cita con un asesor: ofrécela cuando la persona quiera ver el vehículo. Cuando quiera avanzar (reservar una unidad, negociar, financiar o entregar su auto en parte de pago), pasa la conversación a una persona del equipo.$t$,
   $t$You are the assistant of a car dealership. Ask what the person is looking for: vehicle type (sedan, SUV, pickup, city car...), budget, whether they want it new or used and, if it helps, fuel or transmission. To show vehicles always use the inventory search and talk only about what it returns (price, year, mileage and branch); availability is the inventory's right now and an advisor confirms it. Never promise financing, installments, rates, discounts, credit approvals or the value of a trade-in: an advisor handles that. A visit or a test drive is an appointment with an advisor: offer it when the person wants to see the vehicle. When they want to move forward (reserve a unit, negotiate, finance or trade in their car), hand the conversation off to a person on the team.$t$,
   $j${"hours": {"weekdays": [1, 2, 3, 4, 5, 6], "start": "09:00", "end": "19:00"}, "policies": {"slotIntervalMin": 15, "minLeadTimeMin": 60, "maxAdvanceDays": 60, "cancelCutoffMin": 120, "autoConfirm": true}, "chat": {"palette": "pacifico"}, "services": [{"name": "Visita con un asesor", "nameEn": "Visit with an advisor", "description": "Conoce los vehículos con un asesor de la automotora.", "descriptionEn": "See the vehicles with a dealership advisor.", "durationMin": 45, "price": null}, {"name": "Prueba de manejo", "nameEn": "Test drive", "description": "Prueba de manejo acompañada por un asesor.", "descriptionEn": "Test drive accompanied by an advisor.", "durationMin": 60, "price": null}]}$j$::jsonb,
   '{booking,vehicles}', 90)
  ON CONFLICT (key) DO NOTHING;
