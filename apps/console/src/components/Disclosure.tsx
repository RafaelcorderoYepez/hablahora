import { cn } from "@hablahora/ui";
import { AlertTriangle, ChevronDown, CircleCheck, CircleDashed } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

export type DisclosureMark = "ok" | "attention" | "none";

/**
 * Sección plegable: el encabezado es un botón real (`aria-expanded`, `aria-controls`) dentro de un `h2`, y el panel una región
 * etiquetada por ese botón. Varias pueden estar abiertas a la vez. Cerrada, el panel queda montado pero oculto (`hidden`), así
 * no se pierde lo que se escribió en un formulario al plegarla. Se abre sola cuando `forceOpen` pasa a verdadero (el regreso de
 * un proveedor o un estado que pide atención); después manda la persona.
 *
 * Se eligió un componente propio con botón y no `<details>`: `packages/ui` no trae un acordeón, y `<summary>` no admite
 * `aria-controls` ni un `h2` con un botón de verdad, que es lo que prueban los tests y los lectores de pantalla.
 */
export function Disclosure({
  name,
  summary,
  mark,
  forceOpen = false,
  children,
}: {
  name: string;
  summary: string;
  mark: DisclosureMark;
  forceOpen?: boolean;
  children: ReactNode;
}) {
  const uid = useId();
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  const Icon = mark === "ok" ? CircleCheck : mark === "attention" ? AlertTriangle : CircleDashed;
  return (
    <section className="rounded-2xl border border-line bg-surface">
      <h2 className="text-base font-semibold">
        <button
          type="button"
          id={`${uid}-header`}
          aria-expanded={open}
          aria-controls={`${uid}-panel`}
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 rounded-2xl px-5 py-4 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:px-6"
        >
          <Icon className={cn("h-5 w-5 flex-none", mark === "ok" ? "text-success" : mark === "attention" ? "text-danger" : "text-muted")} aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {name}{" "}
            <span className="ml-0.5 font-normal text-muted">· {summary}</span>
          </span>
          <ChevronDown className={cn("h-5 w-5 flex-none text-muted transition-transform", open && "rotate-180")} aria-hidden="true" />
        </button>
      </h2>
      <div id={`${uid}-panel`} role="region" aria-labelledby={`${uid}-header`} hidden={!open} className="flex flex-col gap-6 border-t border-line p-5 sm:p-6">
        {children}
      </div>
    </section>
  );
}

/** Cuántos sitios funcionan y cuántos piden reconectar, para el resumen de una sección por sitio. */
export function siteCounts(states: ("none" | "ok" | "expired" | "error" | "disabled")[]) {
  return { n: states.length, ok: states.filter((x) => x === "ok").length, attention: states.filter((x) => x !== "ok" && x !== "none").length };
}
