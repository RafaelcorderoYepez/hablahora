import type { Tx } from "../db/tenant.js";

/**
 * Consentimiento para los mensajes de WhatsApp que inicia el negocio (recordatorios y avisos por plantilla).
 * La política de WhatsApp exige que el cliente los haya aceptado (verificar contra la documentación vigente de Meta).
 *
 * Reglas (en `customers`: whatsapp_optin_at / whatsapp_optin_source / whatsapp_optout_at):
 *  - quien ESCRIBE por WhatsApp da su consentimiento (`whatsapp_chat`), salvo que ese número ya se haya dado de baja;
 *  - en otros canales el agente pregunta una sola vez y solo un "sí" explícito lo registra (`agent_asked`): no revierte jamás
 *    una baja y vence a los 60 días (el teléfono no está verificado: es lo que el cliente afirma);
 *  - un mensaje que es exactamente "BAJA" o "STOP" registra la baja; "ALTA" o "START" vuelve a dar el consentimiento;
 *  - se puede enviar solo si hay consentimiento vigente y no hay una baja igual o más nueva (`consentOkSql`).
 * La baja vale para el NÚMERO: se aplica a todas las fichas del negocio con ese teléfono.
 */

export type WhatsAppOptInSource = "whatsapp_chat" | "agent_asked" | "staff";

/** "optout" (BAJA, STOP), "optin" (ALTA, START) o null. Solo vale el mensaje completo, sin mayúsculas, tildes ni signos en los bordes. */
export function whatsappConsentCommand(text: string | undefined | null): "optout" | "optin" | null {
  if (!text || text.length > 40) return null;
  const t = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (t === "baja" || t === "stop") return "optout";
  if (t === "alta" || t === "start") return "optin";
  return null;
}

/** Un consentimiento preguntado por el agente (otros canales, teléfono sin verificar) vale este tiempo; el de escribir por WhatsApp no vence. */
export const AGENT_ASKED_TTL_DAYS = 60;

/**
 * Condición SQL sobre un alias `c` de `customers`: hay consentimiento vigente y ninguna ficha con el mismo teléfono
 * (del mismo negocio: RLS) tiene una baja igual o más nueva que ese consentimiento. `nowParam` es el parámetro SQL con el
 * instante actual (`"$2"`): el consentimiento `agent_asked` vence a los 60 días, el de `whatsapp_chat` no.
 */
export const consentOkSql = (nowParam: string) => `(c.whatsapp_optin_at IS NOT NULL
  AND (c.whatsapp_optin_source IS DISTINCT FROM 'agent_asked' OR c.whatsapp_optin_at > ${nowParam}::timestamptz - interval '${AGENT_ASKED_TTL_DAYS} days')
  AND NOT EXISTS (
    SELECT 1 FROM customers o
     WHERE o.phone_e164 = c.phone_e164 AND o.whatsapp_optout_at IS NOT NULL AND o.whatsapp_optout_at >= c.whatsapp_optin_at))`;

/** Alguna ficha de ese teléfono (del negocio de la transacción) tiene una baja registrada. */
const ANY_OPTOUT_SQL = `EXISTS (SELECT 1 FROM customers o WHERE o.phone_e164 = customers.phone_e164 AND o.whatsapp_optout_at IS NOT NULL)`;

/**
 * El cliente escribió por WhatsApp: consentimiento 'whatsapp_chat' para las fichas con ese teléfono que aún no tienen
 * consentimiento, siempre que NINGUNA ficha de ese número tenga una baja (una ficha nueva, creada por otro canal después
 * de la baja, no la esquiva). Una baja anterior NO se revierte por escribir: solo "ALTA" o "START".
 */
export async function recordChatOptIn(tx: Tx, phone: string, now: Date): Promise<void> {
  await tx.query(
    `UPDATE customers SET whatsapp_optin_at = $2, whatsapp_optin_source = 'whatsapp_chat'
      WHERE phone_e164 = $1 AND whatsapp_optin_at IS NULL AND NOT ${ANY_OPTOUT_SQL}`,
    [phone, now],
  );
}

/** Asegura que exista una ficha verificada con ese teléfono (la baja o el alta de alguien que aún no reservó también cuentan). */
async function ensureVerifiedCustomer(tx: Tx, tenantId: string, phone: string): Promise<void> {
  await tx.query(
    `INSERT INTO customers (tenant_id, phone_e164, verified_via) VALUES ($1, $2, 'whatsapp')
     ON CONFLICT (tenant_id, phone_e164) WHERE verified_via IS NOT NULL DO NOTHING`,
    [tenantId, phone],
  );
}

/**
 * "BAJA" / "STOP": registra la baja en todas las fichas con ese teléfono. La marca de tiempo nunca queda por debajo del
 * consentimiento (con un reloj simulado o desfasado la baja igual gana).
 */
export async function recordOptOut(tx: Tx, tenantId: string, phone: string, now: Date): Promise<void> {
  await ensureVerifiedCustomer(tx, tenantId, phone);
  await tx.query(
    `UPDATE customers
        SET whatsapp_optout_at = greatest($2::timestamptz, coalesce(whatsapp_optin_at, '-infinity'::timestamptz) + interval '1 millisecond')
      WHERE phone_e164 = $1`,
    [phone, now],
  );
}

/** "ALTA" / "START": vuelve a dar el consentimiento y borra la baja. */
export async function recordReOptIn(tx: Tx, tenantId: string, phone: string, now: Date): Promise<void> {
  await ensureVerifiedCustomer(tx, tenantId, phone);
  await tx.query(
    `UPDATE customers SET whatsapp_optin_at = $2, whatsapp_optin_source = 'whatsapp_chat', whatsapp_optout_at = NULL
      WHERE phone_e164 = $1`,
    [phone, now],
  );
}

/**
 * El cliente dijo "sí" a que el agente le pregunte por recordatorios (otros canales). Solo con un teléfono E.164 válido.
 * Nunca revierte una baja: si cualquier ficha de ese número tiene una (`whatsapp_optout_at`), se ignora; solo el propio
 * número, con "ALTA" o "START" por WhatsApp, puede volver a darlo. Vale `AGENT_ASKED_TTL_DAYS` días (ver `consentOkSql`).
 * Devuelve si el cliente queda con consentimiento vigente.
 */
export async function recordAskedOptIn(tx: Tx, customerId: string, now: Date): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT phone_e164 ~ '^\\+[1-9][0-9]{7,14}$' AS valid, whatsapp_optin_at, whatsapp_optin_source, ${ANY_OPTOUT_SQL} AS optout
       FROM customers WHERE id = $1`,
    [customerId],
  );
  const c = rows[0];
  if (!c || !c.valid || c.optout) return false;
  // quien ya aceptó escribiendo por WhatsApp (no vence) conserva ese consentimiento
  if (c.whatsapp_optin_at && c.whatsapp_optin_source === "whatsapp_chat") return true;
  await tx.query("UPDATE customers SET whatsapp_optin_at = $2, whatsapp_optin_source = 'agent_asked' WHERE id = $1", [customerId, now]);
  return true;
}

/**
 * ¿Ofrece este sitio recordatorios por WhatsApp? Una conexión propia en buen estado y al menos una plantilla encendida.
 * Decide si el agente (otros canales) puede preguntar por ellos: sin esto, herramientas y prompt quedan idénticos a los de siempre.
 */
export async function siteOffersWhatsAppReminders(tx: Tx, locationId: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM whatsapp_template_settings s
       JOIN channel_connections c ON c.location_id = s.location_id AND c.provider = 'whatsapp' AND c.mode = 'own' AND c.status = 'ok'
      WHERE s.location_id = $1 AND s.enabled LIMIT 1`,
    [locationId],
  );
  return !!rowCount;
}
