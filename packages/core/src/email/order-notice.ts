import type { OrderType } from "@hablahora/contracts";
import type { EmailMessage } from "./sender.js";

/**
 * Correos de pedidos. Los montos y la hora llegan ya formateados (moneda y zona del negocio) desde quien los
 * arma; aquí solo se redacta, en español o inglés. Nada de datos que el pedido no tenga.
 */

export interface OrderNoticeItem {
  quantity: number;
  name: string;
  /** opciones elegidas (Grande, Queso…) */
  options: string[];
  /** total de la línea, ya formateado */
  total: string;
  notes?: string | null;
}

export interface OrderNoticeFields {
  business: string;
  number: number;
  type: OrderType;
  items: OrderNoticeItem[];
  /** montos ya formateados; `deliveryFee` solo en delivery */
  subtotal: string;
  deliveryFee?: string | null;
  total: string;
  tableName?: string | null;
  address?: string | null;
  deliveryNotes?: string | null;
  /** hora deseada, ya en hora local del negocio */
  requestedFor?: string | null;
  notes?: string | null;
}

export type OrderAlertKind = "placed" | "cancelled";

export interface OrderAlert extends OrderNoticeFields {
  kind: OrderAlertKind;
  customer: { name: string | null; phone: string | null; email: string | null };
  /** motivo de la cancelación, si lo hay */
  cancelReason?: string | null;
  /** la pantalla de pedidos de la consola */
  link: string;
}

const TYPE_LABEL = {
  es: { pickup: "Retiro en el local", dine_in: "A la mesa", delivery: "Delivery" },
  en: { pickup: "Pickup", dine_in: "Dine-in", delivery: "Delivery" },
} as const;

/** Texto del cliente en una sola línea: saltos y caracteres de control pasan a espacios (sin líneas ni cabeceras falsas). */
const oneLine = (v: string | null | undefined) =>
  v ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim() : v;

const itemLine = (i: OrderNoticeItem) =>
  `- ${i.quantity} x ${i.name}${i.options.length ? ` (${i.options.join(", ")})` : ""} — ${i.total}${i.notes ? ` [${oneLine(i.notes)}]` : ""}`;

const row = (label: string, value: string | null | undefined) => (value ? [`${label}: ${value}`] : []);

/** Aviso a un administrador: llegó un pedido nuevo, o el cliente canceló uno. */
export function orderAlertEmail(a: OrderAlert, to: { email: string; locale: string }): EmailMessage {
  const en = to.locale === "en";
  const l = en ? "en" : "es";
  const title =
    a.kind === "placed" ? (en ? "New order" : "Nuevo pedido") : en ? "A customer cancelled their order" : "Un cliente canceló su pedido";
  const lines = [
    `${title} #${a.number}.`,
    "",
    ...row(en ? "Type" : "Tipo", TYPE_LABEL[l][a.type]),
    ...row(en ? "Table" : "Mesa", a.type === "dine_in" ? oneLine(a.tableName) : null),
    ...row(en ? "Address" : "Dirección", a.type === "delivery" ? oneLine(a.address) : null),
    ...row(en ? "Directions" : "Referencias", a.type === "delivery" ? oneLine(a.deliveryNotes) : null),
    ...row(en ? "Requested for" : "Hora pedida", a.requestedFor),
    "",
    ...a.items.map(itemLine),
    ...(a.deliveryFee ? [`${en ? "Delivery fee" : "Envío"}: ${a.deliveryFee}`] : []),
    `Total: ${a.total}`,
    ...(a.kind === "placed" ? [en ? "Payment: on pickup, at the table or on delivery." : "Pago: al retirar, en la mesa o al recibir."] : []),
    "",
    ...row(en ? "Customer" : "Cliente", oneLine(a.customer.name)),
    ...row(en ? "Phone" : "Teléfono", a.customer.phone),
    ...row(en ? "Email" : "Correo", a.customer.email),
    ...row(en ? "Notes" : "Notas", oneLine(a.notes)),
    ...(a.kind === "cancelled" ? row(en ? "Reason" : "Motivo", oneLine(a.cancelReason)) : []),
    "",
    `${en ? "Open the orders screen" : "Abre la pantalla de pedidos"}: ${a.link}`,
  ];
  return { to: to.email, subject: `${a.business}: ${title.toLowerCase()} #${a.number}`, text: lines.join("\n") };
}

export type OrderCustomerKind = "ready" | "cancelled";

/**
 * Aviso al cliente cuando su pedido queda listo o el negocio lo cancela, en su idioma. Sin correo del cliente
 * no hay aviso (devuelve null).
 */
export function orderCustomerEmail(
  kind: OrderCustomerKind,
  notice: { email: string | null; locale: string; name?: string | null },
  o: OrderNoticeFields & { cancelReason?: string | null },
): EmailMessage | null {
  if (!notice.email) return null;
  const en = notice.locale === "en";
  const name = oneLine(notice.name);
  const hello = name ? (en ? `Hi ${name},` : `Hola, ${name}:`) : en ? "Hi," : "Hola:";
  const n = `#${o.number}`;
  const body: string[] =
    kind === "ready"
      ? [
          en ? `Your order ${n} at ${o.business} is ready.` : `Tu pedido ${n} en ${o.business} está listo.`,
          ...(o.type === "pickup"
            ? [en ? "You can come pick it up." : "Puedes pasar a retirarlo."]
            : o.type === "dine_in"
              ? [en ? `It goes to your table${o.tableName ? ` (${o.tableName})` : ""}.` : `Va a tu mesa${o.tableName ? ` (${o.tableName})` : ""}.`]
              : [en ? "It is on its way to your address." : "Sale en camino a tu dirección."]),
        ]
      : [
          en ? `${o.business} cancelled your order ${n}.` : `${o.business} canceló tu pedido ${n}.`,
          ...(o.cancelReason ? [`${en ? "Reason" : "Motivo"}: ${oneLine(o.cancelReason)}`] : []),
        ];
  const footer = en ? "If you have questions, reply through the business chat." : "Si tienes dudas, escríbele al negocio por su chat.";
  const subject = kind === "ready" ? (en ? "Your order is ready" : "Tu pedido está listo") : en ? "Order cancelled" : "Pedido cancelado";
  return {
    to: notice.email,
    subject: `${subject} ${n} — ${o.business}`,
    text: [hello, ...body, "", ...o.items.map(itemLine), `Total: ${o.total}`, "", footer].join("\n"),
  };
}
