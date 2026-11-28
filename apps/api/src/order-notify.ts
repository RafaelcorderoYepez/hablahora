import { formatMoney, type CurrencyCode } from "@hablahora/contracts";
import { orderAlertEmail, orderCustomerEmail, withTenant, type Db, type EmailSender, type OrderChange, type OrderNoticeFields } from "@hablahora/core";
import type pg from "pg";
import { organizationAdmins } from "./organization-admins.js";

/**
 * Avisos de pedidos (después de la transacción, sin romperla si fallan):
 * - pedido recibido (`placed`) o cancelado por el cliente: correo a los administradores, cada uno en su idioma,
 *   con el pedido y el enlace a la pantalla de pedidos;
 * - el equipo lo deja listo (`ready`) o lo cancela: correo al cliente, en su idioma, solo si dejó su correo.
 * Los borradores no avisan a nadie (no son pedidos). Lo demás (preparando, completado) no se avisa.
 */
export function orderNotifier(deps: { db: Db; authDb: pg.Pool; email: EmailSender; consoleURL: string; log?: Pick<Console, "warn"> }) {
  return async (change: OrderChange): Promise<void> => {
    try {
      const customerKind = change.kind === "status_changed" && change.by === "staff" && (change.to === "ready" || change.to === "cancelled") ? change.to : null;
      const adminKind = change.kind === "placed" ? "placed" : change.kind === "status_changed" && change.by === "customer" && change.to === "cancelled" ? "cancelled" : null;
      if (!customerKind && !adminKind) return;

      const data = await withTenant(deps.db, change.tenantId, async (tx) => {
        const { rows } = await tx.query(
          `SELECT o.*, t.name AS business, t.auth_organization_id, t.currency AS tenant_currency, l.default_locale, l.timezone,
                  c.locale AS conversation_locale,
                  cu.name AS customer_name, cu.phone_e164 AS customer_phone, cu.email AS customer_email
             FROM orders o
             JOIN tenants t ON t.id = o.tenant_id
             JOIN locations l ON l.id = o.location_id
             LEFT JOIN conversations c ON c.id = o.conversation_id
             LEFT JOIN customers cu ON cu.id = o.customer_id
            WHERE o.id = $1 AND o.status <> 'draft'`,
          [change.orderId],
        );
        if (!rows[0]) return null;
        const items = await tx.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY position", [change.orderId]);
        return { ...rows[0], lines: items.rows as any[] };
      });
      if (!data) return;

      const cur = data.currency as CurrencyCode;
      const fields = (en: boolean): OrderNoticeFields => ({
        business: data.business,
        number: data.number,
        type: data.type,
        items: data.lines.map((i: any) => ({
          quantity: i.quantity,
          name: en && i.name_en ? i.name_en : i.name,
          options: (i.options as any[]).map((o) => (en && o.nameEn ? o.nameEn : o.name)),
          total: formatMoney(i.line_total, cur),
          notes: i.notes,
        })),
        subtotal: formatMoney(data.subtotal, cur),
        deliveryFee: data.type === "delivery" ? formatMoney(data.delivery_fee, cur) : null,
        total: formatMoney(data.total, cur),
        tableName: data.table_name,
        address: data.delivery_address,
        deliveryNotes: data.delivery_notes,
        requestedFor: data.requested_for
          ? new Intl.DateTimeFormat(en ? "en-US" : "es-CL", { dateStyle: "full", timeStyle: "short", timeZone: data.timezone }).format(data.requested_for)
          : null,
        notes: data.notes,
      });

      if (adminKind) {
        if (!data.auth_organization_id) return;
        const link = `${deps.consoleURL.replace(/\/+$/, "")}/pedidos`;
        for (const a of await organizationAdmins(deps.authDb, data.auth_organization_id)) {
          const locale = a.locale ?? data.default_locale;
          await deps.email.send(
            orderAlertEmail(
              {
                ...fields(locale === "en"),
                kind: adminKind,
                customer: { name: data.contact_name ?? data.customer_name, phone: data.contact_phone ?? data.customer_phone, email: data.contact_email ?? data.customer_email },
                cancelReason: null,
                link,
              },
              { email: a.email, locale },
            ),
          );
        }
        return;
      }

      const locale: string = data.conversation_locale ?? data.default_locale;
      const message = orderCustomerEmail(
        customerKind!,
        { email: data.contact_email ?? data.customer_email, locale, name: data.contact_name ?? data.customer_name },
        { ...fields(locale === "en"), cancelReason: data.cancel_reason },
      );
      if (message) await deps.email.send(message);
    } catch (err) {
      // el aviso no debe romper nada: el cambio ya quedó hecho
      deps.log?.warn("[pedidos] no se pudo enviar el aviso", err);
    }
  };
}
