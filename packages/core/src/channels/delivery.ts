import type { Tx } from "../db/tenant.js";
import type { ChannelAdapter, ChannelProvider } from "./adapter.js";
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

  async send(tx: Tx, conv: { locationId: string; channel: string; externalId: string }, text: string): Promise<void> {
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
    try {
      const token = await readConnectionToken(tx, conv.locationId, adapter.provider, this.key);
      for (const part of adapter.split(text)) await adapter.send({ id: accountId, token }, conv.externalId, part);
    } catch (err) {
      throw new ChannelSendError("El canal no pudo entregar el mensaje", { cause: err });
    }
  }
}
