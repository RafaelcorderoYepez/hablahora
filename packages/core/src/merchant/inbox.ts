import { releaseHandoff, setHandoff } from "../agent/conversations.js";
import { withTenant, type Db, type Tx } from "../db/tenant.js";
import { ChannelSendError, type ChannelDelivery } from "../channels/delivery.js";
import { MerchantError } from "./common.js";

// Bandeja de paso a humano: el equipo responde, toma o devuelve una conversación.
// Mientras `handoff` está activo, el agente no responde (ver AgentRunner).

/** Conversaciones de toda la empresa que esperan al equipo (contador del menú). */
export async function handoffCount(tx: Tx): Promise<{ count: number }> {
  const { rows } = await tx.query("SELECT count(*)::int AS n FROM conversations WHERE handoff");
  return { count: rows[0].n };
}

/** Una conversación de cualquier sitio de la empresa (RLS limita al tenant). */
async function lockConversation(tx: Tx, id: string) {
  const { rows } = await tx.query("SELECT * FROM conversations WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) throw new MerchantError("not_found", "Conversación no encontrada");
  return rows[0];
}

/** Cuánto tiempo (ms) reserva una respuesta del equipo en curso la conversación; vence sola si el proceso cae. */
const SEND_CLAIM_MS = 60_000;
/** Intentos de guardar el mensaje ya enviado (con pausas de 100 y 300 ms entre ellos). */
const STORE_ATTEMPTS = 3;
const STORE_BACKOFF_MS = 100;

/**
 * Respuesta de una persona del equipo. Solo con la conversación en sus manos. En el chat web se guarda y el
 * cliente la ve al volver; en los demás canales (WhatsApp, Instagram...) se entrega por el adaptador del canal
 * (`channels`) y solo se guarda si el envío salió bien. Respeta la ventana de respuesta del canal
 * (`replyWindowHours`, p. ej. 24 h en WhatsApp e Instagram): vencida, no se envía (`reply_window_expired`). Un
 * fallo del canal es `channel_send_failed` y no deja nada guardado.
 *
 * El envío por red va FUERA de la transacción (tres fases): (1) transacción corta que valida, bloquea la fila,
 * reclama la conversación (`staff_sending_until`, UPDATE condicional) y lee la cuenta y el token; (2) el envío, sin
 * conexión de la base ni fila bloqueada mientras Meta responde; (3) transacción corta que guarda el mensaje y
 * suelta el reclamo. Dos respuestas simultáneas: la segunda recibe 409 `reply_in_progress` (no se envían las dos).
 * Si el envío falla, se suelta el reclamo y se puede reintentar. Límite honesto: si un texto largo se parte y el
 * canal rechaza un trozo posterior, los anteriores ya llegaron al cliente y no queda nada guardado.
 *
 * Si Meta responde que ya pasó la ventana de 24 h (aunque nuestro reloj creyera que no), es `reply_window_expired`,
 * no una falla del canal. Y si el envío salió bien pero guardar falla (fase 3), el cliente YA recibió el mensaje:
 * se reintenta guardar un par de veces con una pausa corta y, si sigue fallando, se avisa con `message_sent_not_saved`
 * (409) para que el equipo NO lo vuelva a enviar a ciegas; el reclamo se suelta o vence solo.
 */
export async function staffReply(
  db: Db,
  tenantId: string,
  a: { conversationId: string; userId: string; text: string; now: Date },
  channels?: ChannelDelivery,
  scope: { locationId?: string | null } = {},
  hooks: { log?: { error(obj: unknown, msg: string): void }; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const store = async (tx: Tx, conv: { id: string; tenant_id: string }, release: boolean) => {
    await tx.query(
      `INSERT INTO conversation_messages (tenant_id, conversation_id, role, content, author, author_user_id)
       VALUES ($1, $2, 'assistant', $3, 'staff', $4)`,
      [conv.tenant_id, conv.id, JSON.stringify([{ type: "text", text: a.text }]), a.userId],
    );
    await tx.query("UPDATE conversations SET updated_at = $2, staff_sending_until = CASE WHEN $3 THEN NULL ELSE staff_sending_until END WHERE id = $1", [
      conv.id,
      a.now,
      release,
    ]);
  };

  // Fase 1
  const plan = await withTenant(
    db,
    tenantId,
    async (tx) => {
      const conv = await lockConversation(tx, a.conversationId);
      const web = conv.channel === "web";
      const adapter = web ? undefined : channels?.adapter(conv.channel);
      if (!web && !adapter) {
        throw new MerchantError("unprocessable", "Por ahora solo se responde desde aquí en el chat web", "channel_not_supported");
      }
      if (!conv.handoff) {
        throw new MerchantError("conflict", "Toma la conversación antes de responder", "not_in_handoff");
      }
      if (!adapter || !channels) {
        await store(tx, conv, false);
        return null;
      }
      const hours = adapter.replyWindowHours;
      if (hours != null) {
        const last: Date | null = conv.last_customer_message_at;
        if (!last || a.now.getTime() - last.getTime() > hours * 3_600_000) {
          throw new MerchantError("conflict", `Pasaron más de ${hours} horas desde el último mensaje del cliente: ya no se puede responder por este canal`, "reply_window_expired");
        }
      }
      // reclamo: solo una respuesta a la vez por conversación (la fila ya está bloqueada: nadie más lo toma a medias)
      const claimed = await tx.query(
        `UPDATE conversations SET staff_sending_until = $2
          WHERE id = $1 AND (staff_sending_until IS NULL OR staff_sending_until <= $3) RETURNING id`,
        [conv.id, new Date(a.now.getTime() + SEND_CLAIM_MS), a.now],
      );
      if (!claimed.rowCount) {
        throw new MerchantError("conflict", "Ya se está enviando otra respuesta en esta conversación", "reply_in_progress");
      }
      try {
        const prepared = await channels.prepare(tx, { locationId: conv.location_id, channel: conv.channel, externalId: conv.external_id });
        return { prepared, conv: { id: conv.id as string, tenant_id: conv.tenant_id as string } };
      } catch (err) {
        // sin cuenta, conexión caída o token ilegible: se deshace todo (incluido el reclamo) y se avisa
        if (err instanceof ChannelSendError) {
          throw new MerchantError("bad_gateway", "No se pudo enviar el mensaje por el canal. Intenta de nuevo.", "channel_send_failed");
        }
        throw err;
      }
    },
    scope,
  );
  if (!plan) return;

  // Fase 2: sin transacción
  try {
    await channels!.deliver(plan.prepared, a.text);
  } catch (err) {
    // suelta el reclamo (si esto también falla, vence solo)
    await withTenant(db, tenantId, (tx) => tx.query("UPDATE conversations SET staff_sending_until = NULL WHERE id = $1", [plan.conv.id])).catch(() => {});
    if (err instanceof ChannelSendError) {
      if (err.windowExpired) {
        throw new MerchantError("conflict", "Meta indica que ya pasó el plazo para responder en este canal", "reply_window_expired");
      }
      throw new MerchantError("bad_gateway", "No se pudo enviar el mensaje por el canal. Intenta de nuevo.", "channel_send_failed");
    }
    throw err;
  }

  // Fase 3: el cliente ya lo recibió; guardar se reintenta antes de rendirse
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastErr: unknown;
  for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(STORE_BACKOFF_MS * 2 ** (attempt - 1));
    try {
      await withTenant(db, tenantId, (tx) => store(tx, plan.conv, true), scope);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  hooks.log?.error({ err: lastErr, conversationId: plan.conv.id }, "el mensaje del equipo se envió pero no se pudo guardar");
  await withTenant(db, tenantId, (tx) => tx.query("UPDATE conversations SET staff_sending_until = NULL WHERE id = $1", [plan.conv.id])).catch(() => {});
  throw new MerchantError(
    "conflict",
    "El mensaje ya se envió al cliente, pero no se pudo guardar en la conversación. No lo envíes de nuevo",
    "message_sent_not_saved",
  );
}

/** El equipo toma la conversación: el agente deja de responder. */
export async function takeConversation(tx: Tx, a: { conversationId: string; userId: string; now: Date }): Promise<void> {
  const conv = await lockConversation(tx, a.conversationId);
  if (!conv.handoff) await setHandoff(tx, conv.id, `staff:${a.userId}`, a.now);
}

/** Devuelve la conversación al agente. */
export async function releaseConversation(tx: Tx, a: { conversationId: string; now: Date }): Promise<void> {
  const conv = await lockConversation(tx, a.conversationId);
  if (conv.handoff) await releaseHandoff(tx, conv.id, a.now);
}
