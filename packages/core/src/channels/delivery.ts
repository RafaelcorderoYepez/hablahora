import type { Tx } from "../db/tenant.js";
import type { ChannelAccount, ChannelAdapter, ChannelProvider } from "./adapter.js";
import { readConnectionToken } from "./connections.js";

/** El canal no pudo entregar el mensaje (cuenta sin conectar, token vencido, rechazo de Meta...). */
export class ChannelSendError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChannelSendError";
  }
}

/**
 * Entrega de las respuestas del equipo desde la consola por el adaptador del canal de la conversación.
 * Corre dentro de la transacción del negocio (RLS): lee la cuenta del sitio (la conexión, o para WhatsApp el
 * número del camino antiguo) y su token por sitio si lo hay.
 */
export class ChannelDelivery {
  private adapters = new Map<ChannelProvider, ChannelAdapter>();

  constructor(
    adapters: ChannelAdapter[],
    private key?: string | Buffer | null,
  ) {
    for (const a of adapters) this.adapters.set(a.provider, a);
  }

  adapter(channel: string): ChannelAdapter | undefined {
    return this.adapters.get(channel as ChannelProvider);
  }

  /**
   * Fase 1 (dentro de la transacción del negocio, RLS): la cuenta y el token del sitio para esta conversación.
   * No envía nada: el envío por red va después, FUERA de la transacción (`deliver`), para no mantener una conexión
   * de la base y la fila bloqueadas mientras Meta responde.
   */
  async prepare(tx: Tx, conv: { locationId: string; channel: string; externalId: string }): Promise<PreparedSend> {
    const adapter = this.adapter(conv.channel);
    if (!adapter) throw new ChannelSendError("Canal sin adaptador");
    const { rows } = await tx.query(
      "SELECT external_account_id, status FROM channel_connections WHERE location_id = $1 AND provider = $2",
      [conv.locationId, adapter.provider],
    );
    let accountId: string | null | undefined;
    if (rows[0]) {
      if (rows[0].status !== "ok") throw new ChannelSendError("La conexión del canal no está activa");
      accountId = rows[0].external_account_id;
    } else if (adapter.provider === "whatsapp") {
      const legacy = await tx.query("SELECT wa_phone_number_id FROM locations WHERE id = $1", [conv.locationId]);
      accountId = legacy.rows[0]?.wa_phone_number_id;
    }
    if (!accountId) throw new ChannelSendError("El sitio no tiene la cuenta del canal conectada");
    let token: string | null;
    try {
      token = await readConnectionToken(tx, conv.locationId, adapter.provider, this.key);
    } catch (err) {
      throw new ChannelSendError("No se pudo leer el token del canal", { cause: err });
    }
    return { adapter, account: { id: accountId, token }, recipientId: conv.externalId };
  }

  /** Fase 2 (sin transacción): envía el texto, partido como lo acepta el canal. Un rechazo es `ChannelSendError`. */
  async deliver(plan: PreparedSend, text: string): Promise<void> {
    try {
      for (const part of plan.adapter.split(text)) await plan.adapter.send(plan.account, plan.recipientId, part);
    } catch (err) {
      throw new ChannelSendError("El canal no pudo entregar el mensaje", { cause: err });
    }
  }

  /** Las dos fases juntas dentro de una transacción (solo para pruebas y usos sueltos; la consola usa `staffReply`). */
  async send(tx: Tx, conv: { locationId: string; channel: string; externalId: string }, text: string): Promise<void> {
    await this.deliver(await this.prepare(tx, conv), text);
  }
}

/** Lo necesario para enviar sin transacción: el adaptador, la cuenta con su token y el destinatario. */
export interface PreparedSend {
  adapter: ChannelAdapter;
  account: ChannelAccount;
  recipientId: string;
}
