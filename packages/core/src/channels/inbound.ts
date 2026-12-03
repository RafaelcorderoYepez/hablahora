import { appendMessage, findConversation, upsertConversation, type Channel, type ConversationRow } from "../agent/conversations.js";
import { describeAgentFailure, type AgentRunner } from "../agent/runner.js";
import { withTenant, type Db } from "../db/tenant.js";
import { conversationsThisMonth, currentTenantGate, monthKey, USAGE_WARNING_RATIO } from "../platform/limits.js";
import { KeyedQueue } from "../util/keyed-queue.js";
import type { ChannelAccount, ChannelAdapter, ChannelInboundMessage } from "./adapter.js";
import type { ChannelConnectionService } from "./connections.js";
import { channelText, type ChannelTextKey } from "./messages.js";
import { hasOwnConnection } from "./whatsapp-connection.js";
import { recordChatOptIn, recordOptOut, recordReOptIn, whatsappConsentCommand } from "./whatsapp-consent.js";
import { DEFAULT_AGENT_ERROR_NOTICE_INTERVAL_MS, DEFAULT_CONNECTION_CAP, DEFAULT_NOTICE_INTERVAL_MS, DEFAULT_SENDER_RATE_LIMIT, NoticeThrottle, SenderRateLimiter } from "./rate-limit.js";

/**
 * Conexión ya identificada por el webhook (WhatsApp por sitio: la clave de la URL). Con ella el pipeline no resuelve
 * el sitio por la cuenta: usa este negocio y sitio, pero solo para mensajes de ESA cuenta.
 */
export interface PinnedConnection {
  tenantId: string;
  locationId: string;
  /** la cuenta de la conexión (phone_number_id): un mensaje de otra cuenta, aunque venga firmado, no se procesa */
  accountId: string;
}

export interface ChannelInboundOptions {
  db: Db;
  runner: AgentRunner;
  /** credenciales por sitio (opcional): el token de la cuenta se entrega al adaptador al enviar */
  connections?: ChannelConnectionService;
  clock?: () => Date;
  log?: Pick<Console, "info" | "warn" | "error">;
  /** mensajes por cliente en una ventana (por defecto 30 cada 10 minutos) */
  rateLimit?: { max: number; windowMs: number };
  /** mensajes por conexión (negocio + cuenta) en una ventana (por defecto 300 cada 10 minutos); pasado el tope se descarta en silencio */
  connectionCap?: { max: number; windowMs: number };
  /** cada aviso fijo ('limit', 'unavailable') llega a un mismo cliente a lo más una vez en este tiempo (por defecto 24 h) */
  noticeIntervalMs?: number;
  /** el aviso fijo de "tuvimos un problema" (el agente falló) llega a un mismo cliente a lo más una vez en este tiempo (por defecto 30 min) */
  agentErrorNoticeIntervalMs?: number;
  /** el negocio llegó al 80 % de las conversaciones de su plan (una vez por mes) */
  onUsageWarning?: (u: { tenantId: string; used: number; limit: number }) => void | Promise<void>;
}

type Outcome =
  | { kind: "duplicate" }
  | { kind: "dropped" }
  | { kind: "blocked"; text: ChannelTextKey; locale: string; notify: boolean }
  | { kind: "ok"; conv: ConversationRow; locale: string; warn?: { month: string; used: number; limit: number } }
  // "BAJA" / "STOP" / "ALTA" / "START" por WhatsApp: se resuelve aquí, con un texto fijo y sin pasar por el modelo
  | { kind: "command"; conv: ConversationRow; reply: string };

/**
 * Pipeline de entrada común a todos los canales de mensajería:
 *   cuenta → negocio y sitio (`resolve_channel_location`) → deduplicación (`inbound_events`) →
 *   compuertas (límite por cliente, estado del negocio, límite mensual del plan) → conversación →
 *   un mensaje a la vez por conversación → agente → envío en trozos.
 *
 * Las compuertas contestan con un texto fijo (no pasan por el modelo ni guardan nada):
 *  - negocio suspendido o dado de baja: "chat no disponible", como el chat web (que se cierra);
 *  - conversación NUEVA con el plan al límite del mes: aviso de límite; las abiertas siguen (igual que el web);
 *  - cliente que se pasa del límite de mensajes: un aviso amable una sola vez y después silencio hasta que baje.
 * "Canal activo del sitio" = la cuenta resuelve a un sitio: una conexión 'ok' (o, para WhatsApp, el número del
 * camino antiguo sin conexión). Una conexión vencida, con error o desactivada no resuelve: el mensaje se ignora.
 */
export class ChannelInbound {
  private queue = new KeyedQueue();
  private limiter: SenderRateLimiter;
  private connectionCap: SenderRateLimiter;
  private notices: NoticeThrottle;
  private errorNotices: NoticeThrottle;
  private clock: () => Date;
  private log: Pick<Console, "info" | "warn" | "error">;

  constructor(private opts: ChannelInboundOptions) {
    this.clock = opts.clock ?? (() => new Date());
    this.log = opts.log ?? console;
    this.limiter = new SenderRateLimiter(opts.rateLimit ?? DEFAULT_SENDER_RATE_LIMIT);
    this.connectionCap = new SenderRateLimiter(opts.connectionCap ?? DEFAULT_CONNECTION_CAP);
    this.notices = new NoticeThrottle(opts.noticeIntervalMs ?? DEFAULT_NOTICE_INTERVAL_MS);
    this.errorNotices = new NoticeThrottle(opts.agentErrorNoticeIntervalMs ?? DEFAULT_AGENT_ERROR_NOTICE_INTERVAL_MS);
  }

  async process(adapter: ChannelAdapter, msg: ChannelInboundMessage, pinned?: PinnedConnection): Promise<void> {
    const { db, runner } = this.opts;
    const provider = adapter.provider;
    const tag = `[${provider}]`;

    // 1. ¿De qué sitio es esta cuenta? Con una conexión fijada por el webhook (clave de la URL) ya se sabe, y el mensaje
    //    solo vale si es de su cuenta; si no, función SECURITY DEFINER (aún no hay tenant).
    let tenantId: string;
    let locationId: string;
    if (pinned) {
      if (msg.accountId !== pinned.accountId) {
        this.log.warn(`${tag} mensaje de otra cuenta en el webhook de una conexión: se ignora`);
        return;
      }
      tenantId = pinned.tenantId;
      locationId = pinned.locationId;
    } else {
      const { rows } = await db.query("SELECT * FROM resolve_channel_location($1, $2)", [provider, msg.accountId]);
      const loc = rows[0];
      if (!loc) {
        this.log.warn(`${tag} cuenta sin sitio activo asociado: ${msg.accountId}`);
        return;
      }
      tenantId = loc.tenant_id;
      locationId = loc.location_id;
    }
    const account = (): Promise<ChannelAccount> => this.account(adapter, tenantId, locationId, msg.accountId);

    // 2. Deduplicar (Meta reintenta), compuertas y conversación, en una transacción
    const now = this.clock();
    const outcome: Outcome = await withTenant(db, tenantId, async (tx): Promise<Outcome> => {
      // una conexión propia de WhatsApp solo recibe por su webhook con SU secreto: el webhook global (firmado con el
      // secreto de la plataforma) no puede inyectar mensajes en ella
      if (!pinned && provider === "whatsapp") {
        if (await hasOwnConnection(tx, locationId)) {
          this.log.warn(`${tag} el sitio tiene conexión propia: el webhook global no la atiende`);
          return { kind: "dropped" };
        }
      }
      const fresh = await tx.query(
        `INSERT INTO inbound_events (provider, event_id, tenant_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING event_id`,
        [provider, msg.providerMessageId, tenantId],
      );
      if (fresh.rowCount === 0) return { kind: "duplicate" };

      const site = await tx.query("SELECT default_locale, timezone FROM locations WHERE id = $1", [locationId]);
      const locale: string = site.rows[0]?.default_locale ?? "es";
      const timezone: string = site.rows[0]?.timezone ?? "UTC";

      // "BAJA" / "STOP" / "ALTA" / "START" (solo WhatsApp): el cambio de estado se registra SIEMPRE, antes de las compuertas
      // (tope, límite por cliente, negocio suspendido, límite del plan). Retirar o dar el consentimiento no puede depender de
      // ellas; solo la respuesta de confirmación queda sujeta a los avisos fijos (con su límite, para no inundar).
      const command = provider === "whatsapp" && msg.kind === "text" ? whatsappConsentCommand(msg.text) : null;
      if (command === "optout") await recordOptOut(tx, tenantId, msg.senderId, now);
      else if (command === "optin") await recordReOptIn(tx, tenantId, msg.senderId, now);

      // tope por conexión (inundación desde muchas cuentas): se descarta sin modelo, sin aviso y sin gastar envíos de Meta
      const cap = this.connectionCap.hit(`${provider}:${tenantId}:${msg.accountId}`, now.getTime());
      if (cap !== "ok") {
        if (cap === "exceeded_first") this.log.warn(`${tag} tope de mensajes por conexión alcanzado: se descartan los siguientes (negocio ${tenantId}, cuenta ${msg.accountId})`);
        return { kind: "dropped" };
      }

      // límite de mensajes por cliente (antes que nada más caro)
      const verdict = this.limiter.hit(`${provider}:${locationId}:${msg.senderId}`, now.getTime());
      if (verdict !== "ok") return { kind: "blocked", text: "rate", locale, notify: verdict === "exceeded_first" };

      // estado del negocio (tenants y plans no tienen RLS)
      const gate = await currentTenantGate(tx);
      if (gate.status !== "active") return { kind: "blocked", text: "unavailable", locale, notify: true };

      // límite mensual del plan: solo frena conversaciones nuevas; las abiertas continúan
      const existing = await findConversation(tx, { locationId, channel: provider as Channel, externalId: msg.senderId });
      let used = 0;
      const limit = gate.maxConversationsPerMonth;
      if (!existing && limit != null) {
        used = await conversationsThisMonth(tx, timezone, now);
        if (used >= limit) return { kind: "blocked", text: "limit", locale, notify: true };
      }

      const conv = await upsertConversation(tx, {
        tenantId,
        locationId,
        channel: provider as Channel,
        externalId: msg.senderId,
        profileName: msg.senderName,
        now,
      });
      // Consentimiento para los avisos por plantilla (solo WhatsApp: el cliente trae su teléfono). Quien escribe acepta recibirlos,
      // salvo que ese número ya se haya dado de baja; la baja y el alta ya se registraron arriba, aquí solo su respuesta fija.
      if (provider === "whatsapp") {
        if (command) {
          const reply = channelText(command, conv.locale ?? locale);
          await appendMessage(tx, conv, { role: "user", content: msg.text! }, "customer", msg.providerMessageId);
          await appendMessage(tx, conv, { role: "assistant", content: reply }, "agent");
          return { kind: "command", conv, reply };
        }
        await recordChatOptIn(tx, msg.senderId, now);
      }
      const warn =
        !existing && limit != null && used + 1 >= Math.ceil(limit * USAGE_WARNING_RATIO)
          ? { month: monthKey(now, timezone), used: used + 1, limit }
          : undefined;
      return { kind: "ok", conv, locale, warn };
    });

    if (outcome.kind === "duplicate" || outcome.kind === "dropped") return;
    if (outcome.kind === "blocked") {
      // los avisos fijos de límite y de no disponible, una vez por cliente cada 24 h (el aviso de "rate" ya sale una vez por exceso)
      const once = outcome.text === "rate" || this.notices.shouldSend(`${provider}:${locationId}:${msg.senderId}:${outcome.text}`, now.getTime());
      if (outcome.notify && once) await this.sendParts(adapter, await account(), msg.senderId, channelText(outcome.text, outcome.locale));
      return;
    }
    if (outcome.kind === "command") {
      const { conv, reply } = outcome;
      await this.queue.run(conv.id, async () => this.sendParts(adapter, await account(), msg.senderId, reply));
      return;
    }
    const { conv, locale } = outcome;
    if (outcome.warn) await this.warnUsage(tenantId, outcome.warn.month, outcome.warn.used, outcome.warn.limit);

    if (adapter.acknowledge) {
      account()
        .then((acc) => adapter.acknowledge!(acc, msg))
        .catch((e) => this.log.warn(`${tag} acuse de lectura falló`, e));
    }

    // 3. Un mensaje a la vez por conversación
    await this.queue.run(conv.id, async () => {
      let replies: string[];
      if (msg.kind !== "text" || !msg.text) {
        const text = channelText("unsupported", locale);
        await withTenant(db, tenantId, async (tx) => {
          await appendMessage(tx, conv, { role: "user", content: `[${msg.originalType} no soportado]` }, "customer", msg.providerMessageId);
          if (!conv.handoff) await appendMessage(tx, conv, { role: "assistant", content: text }, "agent");
        });
        replies = conv.handoff ? [] : [text];
      } else {
        try {
          replies = await runner.handleCustomerText({
            conversationId: conv.id,
            tenantId,
            text: msg.text,
            waMessageId: msg.providerMessageId,
          });
        } catch (err) {
          // en el log solo la clase, el estado HTTP y el tipo del error (el objeto del SDK trae cabeceras e ids de la organización)
          this.log.error("[agent] falló la conversación", conv.id, describeAgentFailure(err));
          // aviso fijo, sin detalles, a lo más uno por cliente cada 30 min; queda en la conversación como mensaje del agente
          const convLocale = conv.locale ?? locale;
          if (this.errorNotices.shouldSend(`${provider}:${locationId}:${msg.senderId}:agentError`, this.clock().getTime())) {
            const text = channelText("agentError", convLocale);
            try {
              await withTenant(db, tenantId, (tx) => appendMessage(tx, conv, { role: "assistant", content: text }, "agent"));
            } catch (saveErr) {
              this.log.error(`${tag} no se pudo guardar el aviso de error`, describeAgentFailure(saveErr));
            }
            replies = [text];
          } else replies = [];
        }
      }
      if (!replies.length) return;
      const acc = await account();
      for (const reply of replies) await this.sendParts(adapter, acc, msg.senderId, reply);
    });
  }

  /** La cuenta con su token por sitio (si el adaptador lo usa y la conexión lo tiene). */
  private async account(adapter: ChannelAdapter, tenantId: string, locationId: string, accountId: string): Promise<ChannelAccount> {
    const { connections } = this.opts;
    let token: string | null = null;
    if (connections?.available) {
      try {
        token = await connections.readToken(tenantId, locationId, adapter.provider);
      } catch (err) {
        this.log.error(`[${adapter.provider}] no se pudo leer el token del sitio`, locationId, err instanceof Error ? err.message : "");
      }
    }
    return { id: accountId, token };
  }

  private async sendParts(adapter: ChannelAdapter, account: ChannelAccount, to: string, text: string): Promise<void> {
    for (const part of adapter.split(text)) await adapter.send(account, to, part);
  }

  /** Aviso del 80 %: una vez por mes (tenants.usage_warned_month). */
  private async warnUsage(tenantId: string, month: string, used: number, limit: number): Promise<void> {
    if (!this.opts.onUsageWarning) return;
    try {
      const { rowCount } = await this.opts.db.query(
        "UPDATE tenants SET usage_warned_month = $2 WHERE id = $1 AND usage_warned_month IS DISTINCT FROM $2",
        [tenantId, month],
      );
      if (!rowCount) return;
      await this.opts.onUsageWarning({ tenantId, used, limit });
    } catch (err) {
      this.log.warn("[plan] no se pudo avisar del uso", tenantId, err);
    }
  }
}
