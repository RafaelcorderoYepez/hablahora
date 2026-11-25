import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MerchantBooking } from "@hablahora/contracts";
import { Badge } from "@hablahora/ui";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { errorText } from "../api.js";
import { useI18n, type Locale } from "../i18n.js";

// Lo que comparten el detalle, los formularios y el calendario de reservas.

type Tone = "neutral" | "success" | "warning" | "info" | "danger";

export const STATUS_TONE: Record<string, Tone> = {
  hold: "warning",
  pending: "warning",
  confirmed: "success",
  seated: "info",
  completed: "info",
  no_show: "danger",
  cancelled: "neutral",
  expired: "neutral",
};

/** Colores de una reserva en la agenda y el calendario, según su estado. */
export const BLOCK_TONE: Record<string, string> = {
  success: "bg-success-bg text-success border-success/40",
  warning: "bg-warning-bg text-warning border-warning/50 border-dashed",
  info: "bg-info-bg text-info border-info/40",
  danger: "bg-danger-bg text-danger border-danger/40",
  neutral: "bg-surface text-muted border-line",
};

/** A nombre de quién es: la persona para la que se reservó o, si no se indicó, el cliente. */
export function bookingName(b: Pick<MerchantBooking, "guestName" | "customer">): string | null {
  return b.guestName ?? b.customer?.name ?? null;
}

export function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n();
  return <Badge tone={STATUS_TONE[status] ?? "neutral"}>{t.agenda.status[status] ?? status}</Badge>;
}

/** "miércoles, 14 de octubre" en el idioma de la consola (la fecha ya es la local del negocio). */
export function formatDay(date: string, locale: Locale, opts: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long" }) {
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", { ...opts, timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
}

/** Acción sobre una reserva: aviso, errores en el idioma de la consola y la agenda y el listado al día. */
export function useBookingAction<TInput>(fn: (input: TInput) => Promise<MerchantBooking>, successText: string, onDone?: (b: MerchantBooking) => void) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (booking) => {
      await Promise.all(
        [["agenda"], ["bookings"], ["availability"], ["stays-calendar"]].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
      toast.success(successText);
      onDone?.(booking);
    },
    onError: (err) => toast.error(errorText(err, t.agenda.errors, t.common.genericError)),
  });
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-3 py-2.5">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}
