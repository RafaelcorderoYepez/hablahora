-- WhatsApp por sitio: cada negocio usa SU PROPIA app de Meta (su App Secret y su token de verificación), así que el
-- webhook es por conexión: /api/webhooks/whatsapp/<webhook_key>. La clave identifica la conexión ANTES de leer el
-- cuerpo, para verificar la firma con el secreto de esa conexión.
--
--   mode              'platform' = el camino de siempre (token por sitio o el del entorno; webhook global /webhook)
--                     'own'      = conexión propia del sitio (solo WhatsApp): clave de webhook, App Secret y token de
--                                  verificación propios
--   webhook_key       256 bits aleatorios en base64url; único; va en la URL del webhook
--   secret_enc        App Secret de la app de Meta del negocio (AES-256-GCM, AAD = '<id de esta fila>:secret')
--   verify_token_enc  token de verificación del webhook (GET de Meta; también es un secreto), mismo esquema (AAD '<id>:verify'); el token de acceso de una conexión propia usa AAD '<id>:token'
--   meta              datos públicos de la cuenta: waba_id, display_phone_number, verified_name, quality_rating
ALTER TABLE channel_connections
  ADD COLUMN mode             text  NOT NULL DEFAULT 'platform' CHECK (mode IN ('platform', 'own')),
  ADD COLUMN webhook_key      text  UNIQUE CHECK (webhook_key ~ '^[A-Za-z0-9_-]{43}$'),
  ADD COLUMN secret_enc       bytea,
  ADD COLUMN verify_token_enc bytea,
  ADD COLUMN meta             jsonb NOT NULL DEFAULT '{}';

-- Una conexión propia es solo de WhatsApp y trae todo lo que necesita; una de plataforma no trae nada de esto.
ALTER TABLE channel_connections ADD CONSTRAINT channel_connections_mode_shape CHECK (
  (mode = 'platform' AND webhook_key IS NULL AND secret_enc IS NULL AND verify_token_enc IS NULL)
  OR
  (mode = 'own' AND provider = 'whatsapp' AND webhook_key IS NOT NULL AND secret_enc IS NOT NULL
                AND verify_token_enc IS NOT NULL AND token_enc IS NOT NULL)
);

-- El webhook no tiene negocio todavía: la clave de la URL lo encuentra. SECURITY DEFINER y SOLO ids (nunca secretos);
-- solo conexiones propias en buen estado: una desconectada, vencida o con error no recibe nada. Quien llama entra
-- después con withTenant() para leer el resto.
CREATE FUNCTION channel_connection_by_webhook_key(p_key text)
RETURNS TABLE (tenant_id uuid, connection_id uuid, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT c.tenant_id, c.id, c.provider
    FROM channel_connections c
   WHERE c.webhook_key = p_key AND c.mode = 'own' AND c.status = 'ok'
$$;

REVOKE EXECUTE ON FUNCTION channel_connection_by_webhook_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel_connection_by_webhook_key(text) TO app_user;
