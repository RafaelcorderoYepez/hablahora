import type { Tx } from "../db/tenant.js";

/**
 * Consentimiento para los mensajes de WhatsApp que inicia el negocio (recordatorios y avisos por plantilla).
 * La política de WhatsApp exige que el cliente los haya aceptado (verificar contra la documentación vigente de Meta).
 *
 * Reglas (en `customers`: whatsapp_optin_at / whatsapp_optin_source / whatsapp_optout_at):
 *  - quien ESCRIBE por WhatsApp da su consentimiento (`whatsapp_chat`), salvo que ya se haya dado de baja;
 *  - en otros canales el agente pregunta una sola vez y solo un "sí" explícito lo registra (`agent_asked`);
 *  - un mensaje que es exactamente "BAJA" o "STOP" registra la baja; "ALTA" o "START" vuelve a dar el consentimiento;
 *  - se puede enviar solo si hay consentimiento y no hay una baja igual o más nueva (`CONSENT_OK_SQL`).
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

/**
 * Condición SQL sobre un alias `c` de `customers`: hay consentimiento y ninguna ficha con el mismo teléfono
 * (del mismo negocio: RLS) tiene una baja igual o más nueva que ese consentimiento.
 */
export const CONSENT_OK_SQL = `(c.whatsapp_optin_at IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM customers o
   WHERE o.phone_e164 = c.phone_e164 AND o.whatsapp_optout_at IS NOT NULL AND o.whatsapp_optout_at >= c.whatsapp_optin_at))`;

/**
 * El cliente escribió por WhatsApp: consentimiento 'whatsapp_chat' para las fichas con ese teléfono que aún no tienen
 * ni consentimiento ni baja. Una baja anterior NO se revierte por escribir (solo "ALTA" o un "sí" explícito).
 */
export async function recordChatOptIn(tx: Tx, phone: string, now: Date): Promise<void> {
  await tx.query(
    `UPDATE customers SET whatsapp_optin_at = $2, whatsapp_optin_source = 'whatsapp_chat'
      WHERE phone_e164 = $1 AND whatsapp_optin_at IS NULL AND whatsapp_optout_at IS NULL`,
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
 * El cliente dijo "sí" a que el agente le pregunte por recordatorios (otros canales). Solo con teléfono. Una baja anterior
 * del mismo número queda más antigua que este consentimiento nuevo, y por eso este manda.
 */
export async function recordAskedOptIn(tx: Tx, customerId: string, now: Date): Promise<boolean> {
  const { rows } = await tx.query(
    `UPDATE customers
        SET whatsapp_optin_at = greatest($2::timestamptz, coalesce((SELECT max(o.whatsapp_optout_at) FROM customers o WHERE o.phone_e164 = customers.phone_e164), '-infinity'::timestamptz) + interval '1 millisecond'),
            whatsapp_optin_source = 'agent_asked'
      WHERE id = $1 AND phone_e164 IS NOT NULL
      RETURNING id`,
    [customerId, now],
  );
  return rows.length > 0;
}

/** Consentimiento dado por el equipo del negocio (la consola de la fase siguiente lo usará). */
export async function recordStaffOptIn(tx: Tx, customerId: string, now: Date): Promise<boolean> {
  const { rows } = await tx.query(
    `UPDATE customers
        SET whatsapp_optin_at = greatest($2::timestamptz, coalesce((SELECT max(o.whatsapp_optout_at) FROM customers o WHERE o.phone_e164 = customers.phone_e164), '-infinity'::timestamptz) + interval '1 millisecond'),
            whatsapp_optin_source = 'staff'
      WHERE id = $1 AND phone_e164 IS NOT NULL
      RETURNING id`,
    [customerId, now],
  );
  return rows.length > 0;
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
