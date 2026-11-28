-- Módulo de Pedidos (retiro, mesa y delivery): carta del sitio, ajustes, pedidos y su historial.
-- Sin pago en línea: los totales los calcula el motor y se guardan congelados al confirmar.
-- Estilo: estados y tipos como text + CHECK (como knowledge_*; un enum obliga a ALTER TYPE para cambiarlo).
-- Los valores permitidos repiten los de contracts (orders.ts). Todas las tablas son del negocio:
-- tenant_id + RLS forzado con la misma política tenant_isolation que el resto.

-- 1. Módulos por rubro. tenants.modules (migración base) es el interruptor del negocio; al crear un
--    negocio se copia el del rubro y la plataforma puede cambiarlo después.
ALTER TABLE business_types
  ADD COLUMN modules text[] NOT NULL DEFAULT '{booking}',
  ADD CONSTRAINT business_types_modules_check
    CHECK (cardinality(modules) > 0 AND modules <@ ARRAY['booking', 'orders']::text[] AND text_array_is_unique(modules));
UPDATE business_types SET modules = '{booking,orders}' WHERE key = 'restaurante';
-- tenants.modules nació sin restricción; los valores en uso son solo booking y orders (ModuleKey de contracts).
-- NOT VALID: no revisa filas anteriores (podría haber valores sueltos de pruebas), pero sí toda escritura nueva.
ALTER TABLE tenants
  ADD CONSTRAINT tenants_modules_check
    CHECK (modules <@ ARRAY['booking', 'orders']::text[] AND text_array_is_unique(modules)) NOT VALID;

-- 2. Ajustes de pedidos: una fila por sitio (sin fila = todo apagado y valores por defecto).
CREATE TABLE order_settings (
  location_id        uuid PRIMARY KEY REFERENCES locations(id) ON DELETE CASCADE,
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  -- el sitio ofrece pedidos (además de tener el módulo)
  enabled            boolean NOT NULL DEFAULT false,
  -- interruptor diario "Recibiendo pedidos"
  accepting          boolean NOT NULL DEFAULT false,
  allowed_types      text[] NOT NULL DEFAULT '{pickup}'
    CHECK (cardinality(allowed_types) > 0 AND allowed_types <@ ARRAY['pickup', 'dine_in', 'delivery']::text[]
           AND text_array_is_unique(allowed_types)),
  prep_minutes       integer NOT NULL DEFAULT 20 CHECK (prep_minutes BETWEEN 0 AND 480),
  -- dinero en la unidad mínima de la moneda del negocio (pesos o centavos)
  delivery_fee       integer NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  delivery_min_order integer NOT NULL DEFAULT 0 CHECK (delivery_min_order >= 0),
  -- texto libre que lee el agente; no se geocodifica
  delivery_areas     text CHECK (char_length(delivery_areas) <= 1000),
  -- tope del total de un pedido (NULL = sin tope)
  max_order_total    integer CHECK (max_order_total > 0),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- 3. Carta (por sitio, como los servicios).
CREATE TABLE menu_categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  location_id uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  name_en     text CHECK (char_length(name_en) BETWEEN 1 AND 80),
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX menu_categories_location ON menu_categories (location_id, sort_order);

CREATE TABLE menu_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  location_id    uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  category_id    uuid NOT NULL REFERENCES menu_categories(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  name_en        text CHECK (char_length(name_en) BETWEEN 1 AND 120),
  description    text CHECK (char_length(description) <= 500),
  description_en text CHECK (char_length(description_en) <= 500),
  price          integer NOT NULL CHECK (price BETWEEN 0 AND 10000000),
  is_active      boolean NOT NULL DEFAULT true,
  -- "agotado hoy": se apaga y enciende de un toque
  sold_out       boolean NOT NULL DEFAULT false,
  sort_order     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX menu_items_category ON menu_items (category_id, sort_order);
CREATE INDEX menu_items_location ON menu_items (location_id);

CREATE TABLE menu_option_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  location_id uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  item_id     uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  name_en     text CHECK (char_length(name_en) BETWEEN 1 AND 80),
  -- cuántas opciones debe elegir el cliente (min 0 = opcional)
  min_select  integer NOT NULL DEFAULT 0 CHECK (min_select BETWEEN 0 AND 20),
  max_select  integer NOT NULL DEFAULT 1 CHECK (max_select BETWEEN 1 AND 20),
  sort_order  integer NOT NULL DEFAULT 0,
  CHECK (max_select >= min_select)
);
CREATE INDEX menu_option_groups_item ON menu_option_groups (item_id, sort_order);

CREATE TABLE menu_options (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  location_id uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  group_id    uuid NOT NULL REFERENCES menu_option_groups(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  name_en     text CHECK (char_length(name_en) BETWEEN 1 AND 80),
  -- diferencia sobre el precio del producto; nunca negativa (el total no puede bajar de cero)
  price_delta integer NOT NULL DEFAULT 0 CHECK (price_delta BETWEEN 0 AND 10000000),
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0
);
CREATE INDEX menu_options_group ON menu_options (group_id, sort_order);

-- 4. Contador de números de pedido, uno por sitio. El motor hace
--    INSERT ... ON CONFLICT DO UPDATE SET last_number = last_number + 1 RETURNING dentro de la
--    transacción de confirmar: el bloqueo de la fila serializa a quienes confirman en el mismo sitio
--    y, si la transacción falla, el contador vuelve atrás: la numeración queda correlativa y sin huecos
--    (a diferencia de una secuencia). Los borradores no consumen número.
CREATE TABLE order_counters (
  location_id uuid PRIMARY KEY REFERENCES locations(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  last_number integer NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

-- 5. Pedidos. status 'draft' = cotización vigente de una conversación (aún no es un pedido).
CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  location_id      uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  -- correlativo por sitio; NULL mientras es borrador
  number           integer CHECK (number > 0),
  type             text NOT NULL CHECK (type IN ('pickup', 'dine_in', 'delivery')),
  status           text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'new', 'preparing', 'ready', 'completed', 'cancelled')),
  customer_id      uuid REFERENCES customers(id) ON DELETE SET NULL,
  -- Límite conocido (latente): si se borrara la conversación, un borrador quedaría con conversation_id NULL y
  -- violaría el CHECK de borrador al hacer SET NULL. Hoy las conversaciones no se borran.
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  contact_name     text CHECK (char_length(contact_name) <= 120),
  contact_phone    text CHECK (char_length(contact_phone) <= 40),
  contact_email    text CHECK (char_length(contact_email) <= 254),
  -- pedido a la mesa: la mesa (recurso) y su nombre al momento de pedir (el recurso puede borrarse después)
  resource_id      uuid REFERENCES resources(id) ON DELETE SET NULL,
  table_name       text CHECK (char_length(table_name) <= 120),
  delivery_address text CHECK (char_length(delivery_address) <= 300),
  delivery_notes   text CHECK (char_length(delivery_notes) <= 300),
  requested_for    timestamptz,
  subtotal         integer NOT NULL CHECK (subtotal >= 0),
  delivery_fee     integer NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total            integer NOT NULL CHECK (total >= 0),
  currency         text NOT NULL CHECK (char_length(currency) = 3),
  notes            text CHECK (char_length(notes) <= 300),
  -- solo borradores: cuándo vence la cotización
  expires_at       timestamptz,
  cancel_reason    text CHECK (char_length(cancel_reason) <= 300),
  placed_at        timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (total = subtotal + delivery_fee),
  -- el envío solo existe en delivery
  CHECK (type = 'delivery' OR delivery_fee = 0),
  -- delivery lleva dirección y solo delivery; la mesa lleva nombre de mesa y solo dine_in
  CHECK ((type = 'delivery') = (delivery_address IS NOT NULL)),
  CHECK (type = 'delivery' OR delivery_notes IS NULL),
  CHECK (type = 'dine_in' OR (resource_id IS NULL AND table_name IS NULL)),
  CHECK (type <> 'dine_in' OR table_name IS NOT NULL),
  -- borrador: sin número, con vencimiento y de una conversación; pedido: con número, hora y contacto
  CHECK (status <> 'draft' OR (number IS NULL AND expires_at IS NOT NULL AND conversation_id IS NOT NULL AND placed_at IS NULL)),
  CHECK (status = 'draft' OR (number IS NOT NULL AND placed_at IS NOT NULL AND contact_name IS NOT NULL AND contact_phone IS NOT NULL)),
  CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL)
);
CREATE UNIQUE INDEX orders_location_number ON orders (location_id, number) WHERE number IS NOT NULL;
CREATE INDEX orders_board ON orders (location_id, status, placed_at DESC) WHERE status <> 'draft';
CREATE INDEX orders_conversation ON orders (conversation_id);
CREATE INDEX orders_customer ON orders (customer_id);
-- un solo borrador vivo por conversación, por construcción
CREATE UNIQUE INDEX orders_one_draft_per_conversation ON orders (conversation_id) WHERE status = 'draft';
CREATE INDEX orders_draft_expiry ON orders (expires_at) WHERE status = 'draft';
-- tope antiabuso: pedidos recientes por teléfono y por correo
CREATE INDEX orders_recent_phone ON orders (tenant_id, contact_phone, placed_at) WHERE placed_at IS NOT NULL;
CREATE INDEX orders_recent_email ON orders (tenant_id, lower(contact_email), placed_at) WHERE placed_at IS NOT NULL;

-- Líneas: copia congelada de lo pedido (nombre y precio al cotizar), aunque la carta cambie después.
CREATE TABLE order_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  position    integer NOT NULL CHECK (position >= 0),
  item_id     uuid REFERENCES menu_items(id) ON DELETE SET NULL,
  name        text NOT NULL,
  name_en     text,
  -- precio de una unidad con las opciones ya sumadas
  unit_price  integer NOT NULL CHECK (unit_price >= 0),
  quantity    integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  line_total  integer NOT NULL CHECK (line_total >= 0),
  -- [{optionId, group, groupEn, name, nameEn, priceDelta}]
  options     jsonb NOT NULL DEFAULT '[]',
  notes       text CHECK (char_length(notes) <= 300)
);
CREATE INDEX order_items_order ON order_items (order_id, position);

-- Historial de estados: quién lo cambió ('customer', 'agent' o 'staff:<id>'). Los borradores no dejan eventos.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event       text NOT NULL CHECK (event IN ('placed', 'preparing', 'ready', 'completed', 'cancelled')),
  actor       text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order ON order_events (order_id, id);

-- 6. RLS forzado, igual que el resto.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'order_settings', 'menu_categories', 'menu_items', 'menu_option_groups', 'menu_options',
    'order_counters', 'orders', 'order_items', 'order_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- 7. Vencimiento de borradores (como expire_stale_holds): un borrador vencido nunca llegó a ser un
--    pedido (sin número ni eventos), así que se borra, con sus líneas en cascada. Solo devuelve un conteo.
CREATE FUNCTION orders_expire_drafts(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  DELETE FROM orders WHERE status = 'draft' AND expires_at < p_now;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE EXECUTE ON FUNCTION orders_expire_drafts(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION orders_expire_drafts(timestamptz) TO app_user;
