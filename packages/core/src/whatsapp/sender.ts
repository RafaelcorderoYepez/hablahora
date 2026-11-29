import { classifyError, type ChannelApiError } from "../channels/instagram-adapter.js";
import { META_GRAPH_FACEBOOK_BASE } from "../channels/meta-bases.js";

export interface WhatsAppSender {
  /** `token`: el de la conexión del sitio, si el llamador ya lo tiene; sin él el emisor lo resuelve por número */
  sendText(phoneNumberId: string, to: string, body: string, token?: string | null): Promise<void>;
  markRead(phoneNumberId: string, waMessageId: string, token?: string | null): Promise<void>;
}

/** Un mensaje por plantilla (fuera de la ventana de 24 h solo se puede escribir así). */
export interface TemplateMessage {
  /** nombre de la plantilla aprobada (solo minúsculas, dígitos y guion bajo) */
  name: string;
  /** código de idioma de la plantilla tal como la creó el negocio en Meta (es, es_CL, en, en_US...) */
  language: string;
  /** parámetros del cuerpo, en orden ({{1}}, {{2}}...): ya saneados (sin saltos de línea ni tabulaciones) */
  bodyParams: string[];
}

export interface WhatsAppTemplateSender {
  /** Envía la plantilla y devuelve el id del mensaje (wamid). Lanza `ChannelApiError` si Meta lo rechaza. */
  sendTemplate(phoneNumberId: string, to: string, template: TemplateMessage, token: string): Promise<{ wamid: string }>;
}

export interface GraphSenderOptions {
  /** versión de la Graph API, p. ej. "v23.0"; revisa la vigente en la documentación de Meta */
  graphVersion: string;
  /** base de la Graph API (por defecto graph.facebook.com); solo se cambia en tests */
  graphBase?: string;
  /**
   * Token de acceso para el número del negocio. Con Embedded Signup cada
   * negocio tiene el suyo; guárdalo cifrado y resuélvelo aquí.
   */
  accessToken: (phoneNumberId: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  /** tiempo máximo de cada llamada a la Graph API (ms; por defecto 10 s): sin él, un Meta colgado dejaría el envío esperando para siempre */
  timeoutMs?: number;
  /**
   * Meta rechazó el token (HTTP 401, código 190 o 102): quien conecta las cuentas marca la conexión (vencida o con
   * error). Un fallo aquí no tapa el error original; solo estado y códigos, nunca texto de Meta.
   */
  onTokenProblem?: (phoneNumberId: string, status: "expired" | "error", info: ChannelApiError["info"]) => Promise<void> | void;
}

/** "Fuera de la ventana de 24 h" en WhatsApp: código 131047 (reenganche), solo se responde con plantilla. */
const WHATSAPP_ERROR = { label: "WhatsApp API", windowSubcodes: [], windowCodes: [131047], permissionIsTokenProblem: false } as const;

/** Fallos de red en los que la petición no llegó a salir (nombre o puerto inalcanzable): reintentar no puede duplicar. */
const NEVER_SENT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ERR_INVALID_URL"]);
function neverSent(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ?? (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && NEVER_SENT_CODES.has(code);
}

/**
 * Envío de resultado incierto: puede que Meta ya lo haya aceptado (tiempo agotado o conexión cortada después de enviar la
 * petición, o una respuesta 200 sin el id del mensaje). Reintentarlo podría duplicar el aviso: quien lo recibe NO reintenta.
 */
export class UncertainSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UncertainSendError";
  }
}

/** Envío por la WhatsApp Cloud API (graph.facebook.com). */
export class GraphWhatsAppSender implements WhatsAppSender, WhatsAppTemplateSender {
  constructor(private opts: GraphSenderOptions) {}

  async sendText(phoneNumberId: string, to: string, body: string, token?: string | null): Promise<void> {
    await this.post(
      phoneNumberId,
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: to.replace(/^\+/, ""),
        type: "text",
        text: { body, preview_url: false },
      },
      token,
    );
  }

  async markRead(phoneNumberId: string, waMessageId: string, token?: string | null): Promise<void> {
    await this.post(
      phoneNumberId,
      {
        messaging_product: "whatsapp",
        status: "read",
        message_id: waMessageId,
      },
      token,
    );
  }

  /**
   * Mensaje por plantilla: `POST {base}/{versión}/{phone-number-id}/messages` con
   * `{ messaging_product: "whatsapp", to: <E.164 sin "+">, type: "template", template: { name, language: { code },
   * components: [{ type: "body", parameters: [{ type: "text", text }] }] } }` (verificar contra la documentación vigente
   * de Meta). Los parámetros del cuerpo no pueden traer saltos de línea, tabulaciones ni más de 4 espacios seguidos.
   * Sin parámetros no se manda `components`. El token es SIEMPRE el de la conexión (nunca uno global).
   */
  async sendTemplate(phoneNumberId: string, to: string, template: TemplateMessage, token: string): Promise<{ wamid: string }> {
    const json = await this.post(
      phoneNumberId,
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: to.replace(/^\+/, ""),
        type: "template",
        template: {
          name: template.name,
          language: { code: template.language },
          ...(template.bodyParams.length
            ? { components: [{ type: "body", parameters: template.bodyParams.map((text) => ({ type: "text", text })) }] }
            : {}),
        },
      },
      token,
      true,
    );
    const first = Array.isArray((json as any)?.messages) ? (json as any).messages[0] : null;
    const wamid = typeof first?.id === "string" ? first.id.slice(0, 200) : "";
    if (!wamid) throw new UncertainSendError("WhatsApp respondió sin el id del mensaje");
    return { wamid };
  }

  private async post(phoneNumberId: string, payload: unknown, token?: string | null, uncertainOnNetworkError = false): Promise<unknown> {
    const bearer = token || (await this.opts.accessToken(phoneNumberId));
    const base = (this.opts.graphBase ?? META_GRAPH_FACEBOOK_BASE).replace(/\/+$/, "");
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(`${base}/${this.opts.graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
        redirect: "error", // la petición lleva el token: jamás se sigue una redirección
      });
    } catch (err) {
      // tiempo agotado o conexión cortada: Meta pudo haber recibido el mensaje. Solo un fallo seguro de ANTES de enviar
      // (no se pudo resolver o conectar) se puede reintentar
      if (uncertainOnNetworkError && !neverSent(err)) throw new UncertainSendError("El envío no se pudo confirmar");
      throw err;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // el texto de Meta no se conserva: solo el estado HTTP y los códigos
      const error = classifyError(res.status, detail, WHATSAPP_ERROR);
      if (error.info.tokenProblem && this.opts.onTokenProblem) {
        try {
          await this.opts.onTokenProblem(phoneNumberId, error.info.expired ? "expired" : "error", error.info);
        } catch {
          // no tapar el error original
        }
      }
      throw error;
    }
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
}
