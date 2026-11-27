-- Registro de accesos de soporte: solo se añaden filas.
-- Es la huella de quién de la plataforma vio las conversaciones de qué negocio y por qué; si app_user
-- (la conexión de la API) pudiera modificarla o borrarla, un error o un abuso la dejaría sin valor.
-- Se conservan INSERT (cada acceso lo registra) y SELECT (la consola de plataforma lo lista).
-- Las migraciones y los seeds corren como dueño y no se ven afectados.
REVOKE UPDATE, DELETE ON support_access_log FROM app_user;
