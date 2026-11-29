import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MAX_CSV_BYTES, type VehicleCsvMode, type VehicleCsvPreviewOut, type VehicleCsvResultOut } from "@hablahora/contracts";
import { Button, Field } from "@hablahora/ui";
import { Download } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ApiError, api, errorText } from "../api.js";
import { Card } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { VEHICLES_KEY } from "../queries.js";
import { useCurrency } from "../currency.js";

const BOM = "﻿";

/** Plantilla de ejemplo (una usada y una nueva); los títulos son los que el motor reconoce primero. */
function templateCsv(currency: "CLP" | "USD"): string {
  const money = currency === "CLP" ? ["12.990.000", "21.490.000"] : ["18500.00", "29900.00"];
  return (
    BOM +
    [
      "codigo;marca;modelo;version;ano;condicion;carroceria;combustible;transmision;kilometraje;color;precio;nota_precio;sucursal;fotos;descripcion;descripcion_en",
      `A-101;Toyota;Corolla;XLi;2020;usado;sedán;bencina;automática;45000;Blanco;${money[0]};precio contado;;https://cdn.ejemplo.cl/a101-1.jpg | https://cdn.ejemplo.cl/a101-2.jpg;Único dueño;One owner`,
      `A-102;Kia;Sportage;EX;2025;nuevo;suv;híbrido;automática;;Gris;${money[1]};;;;Garantía de fábrica;Factory warranty`,
    ].join("\r\n") +
    "\r\n"
  );
}

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file, "utf-8");
  });
}

/**
 * Importar y exportar el inventario por CSV. El archivo se lee en el navegador y viaja como texto: primero se
 * previsualiza (no guarda nada) y solo después se aplica, con el mismo contenido que se previsualizó.
 */
export function VehicleImport({ canEdit }: { canEdit: boolean }) {
  const { t } = useI18n();
  const m = t.vehicles.importer;
  const currency = useCurrency();
  const queryClient = useQueryClient();
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const [mode, setMode] = useState<VehicleCsvMode>("all_or_nothing");
  // la vista previa recuerda de qué contenido es: aplicar solo vale para ese mismo texto
  const [preview, setPreview] = useState<(VehicleCsvPreviewOut & { forCsv: string }) | null>(null);
  const [result, setResult] = useState<VehicleCsvResultOut | null>(null);

  const explain = (err: unknown) => toast.error(errorText(err, t.cfg.errors, t.common.genericError));

  const previewMut = useMutation({
    mutationFn: (text: string) => api<VehicleCsvPreviewOut>("/api/merchant/vehicles/import/preview", { method: "POST", json: { csv: text } }).then((p) => ({ ...p, forCsv: text })),
    onSuccess: (p) => setPreview(p),
    onError: explain,
  });
  const applyMut = useMutation({
    mutationFn: (x: { text: string; mode: VehicleCsvMode }) =>
      api<VehicleCsvResultOut>("/api/merchant/vehicles/import/apply", { method: "POST", json: { csv: x.text, mode: x.mode } }),
    onSuccess: async (r) => {
      setResult(r);
      setPreview(null);
      if (r.applied) await queryClient.invalidateQueries({ queryKey: VEHICLES_KEY });
    },
    onError: explain,
  });

  const pick = async (file: File | undefined) => {
    setPreview(null);
    setResult(null);
    setCsv(null);
    setFileError(null);
    setFileName("");
    if (!file) return;
    // se rechaza aquí, antes de enviar nada
    if (file.size > MAX_CSV_BYTES) {
      setFileError(m.fileTooLarge);
      return;
    }
    try {
      setCsv(await readText(file));
      setFileName(file.name);
    } catch {
      setFileError(m.fileUnreadable);
    }
  };

  const exportCsv = async () => {
    try {
      const res = await fetch("/api/merchant/vehicles/export.csv", { credentials: "same-origin" });
      if (!res.ok) throw new ApiError(res.status, "export", "", (await res.json().catch(() => ({}))).reason);
      download("inventario-vehiculos.csv", await res.blob());
    } catch (err) {
      toast.error(err instanceof ApiError && err.reason && t.cfg.errors[err.reason] ? t.cfg.errors[err.reason]! : m.exportFailed);
    }
  };

  const current = preview && csv !== null && preview.forCsv === csv ? preview : null;
  const blocked = !current
    ? m.applyNeedsPreview
    : current.valid === 0
      ? m.applyNothing
      : mode === "all_or_nothing" && current.errorCount > 0
        ? m.applyBlockedAll
        : null;

  return (
    <div className="flex flex-col gap-6">
      <Card title={m.title} hint={m.hint}>
        <Field id="veh-csv" label={m.file} hint={fileError ? undefined : m.fileHint} error={fileError ?? undefined}>
          <input
            id="veh-csv"
            type="file"
            accept=".csv,text/csv,text/plain"
            disabled={!canEdit}
            aria-invalid={!!fileError}
            className="w-full cursor-pointer rounded-md border border-dashed border-[var(--ui-line)] p-2 text-sm file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-[var(--ui-accent)] file:bg-[var(--ui-accent)] file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-white hover:bg-[var(--ui-mist)] disabled:cursor-not-allowed disabled:opacity-50"
            onChange={(e) => void pick(e.target.files?.[0])}
          />
        </Field>
        <fieldset className="flex flex-col gap-2" disabled={!canEdit}>
          <legend className="text-sm font-semibold">{m.mode}</legend>
          {(
            [
              ["all_or_nothing", m.modeAll, m.modeAllHint],
              ["valid_only", m.modeValid, m.modeValidHint],
            ] as const
          ).map(([value, label, hint]) => (
            <label key={value} className="flex items-start gap-2 text-sm">
              <input type="radio" name="veh-mode" className="mt-1 accent-[var(--ui-accent)]" checked={mode === value} onChange={() => setMode(value)} />
              <span>
                <span className="font-semibold">{label}</span>
                <span className="block text-muted">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={!canEdit || csv === null || previewMut.isPending} onClick={() => csv !== null && previewMut.mutate(csv)}>
            {m.preview}
          </Button>
          <Button
            variant="brand"
            disabled={!canEdit || blocked !== null || applyMut.isPending}
            aria-describedby="veh-apply-why"
            onClick={() => csv !== null && applyMut.mutate({ text: csv, mode })}
          >
            {m.apply}
          </Button>
          {csv !== null && blocked ? (
            <p id="veh-apply-why" className="text-sm text-muted">
              {blocked}
            </p>
          ) : null}
        </div>
        {fileName ? <p className="sr-only">{fileName}</p> : null}

        {current ? <PreviewView preview={current} /> : null}
        {result ? (
          <div role="status" className="flex flex-col gap-1 rounded-lg bg-info-bg px-4 py-3 text-sm text-info">
            <p className="font-semibold">{result.applied ? m.resultApplied(result.created, result.updated) : m.resultNothing}</p>
            {result.applied && result.errorCount > 0 ? <p>{m.resultErrors(result.errorCount)}</p> : null}
            {!result.applied && result.errors.length ? <ErrorsTable errors={result.errors} total={result.errorCount} /> : null}
          </div>
        ) : null}
      </Card>

      <Card title={m.templateTitle} hint={m.templateHint}>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => download("plantilla-inventario.csv", new Blob([templateCsv(currency)], { type: "text/csv;charset=utf-8" }))}>
            <Download className="h-4 w-4" aria-hidden="true" />
            {m.template}
          </Button>
          <Button variant="outline" onClick={() => void exportCsv()}>
            <Download className="h-4 w-4" aria-hidden="true" />
            {m.export}
          </Button>
        </div>
      </Card>
    </div>
  );
}

function PreviewView({ preview }: { preview: VehicleCsvPreviewOut }) {
  const { t } = useI18n();
  const m = t.vehicles.importer;
  const counts: [string, number][] = [
    [m.counts.total, preview.total],
    [m.counts.valid, preview.valid],
    [m.counts.create, preview.toCreate],
    [m.counts.update, preview.toUpdate],
    [m.counts.errors, preview.errorCount],
  ];
  return (
    <section aria-labelledby="veh-preview-title" className="flex flex-col gap-3 rounded-xl border border-line p-4">
      <h3 id="veh-preview-title" className="font-semibold">
        {m.previewTitle}
      </h3>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {counts.map(([label, n]) => (
          <div key={label}>
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="text-xl font-semibold tabular-nums">{n}</dd>
          </div>
        ))}
      </dl>
      {preview.ignoredColumns.length ? <p className="text-sm text-muted">{m.ignored(preview.ignoredColumns.join(", "))}</p> : null}
      {preview.errors.length ? <ErrorsTable errors={preview.errors} total={preview.errorCount} /> : null}
    </section>
  );
}

function ErrorsTable({ errors, total }: { errors: VehicleCsvPreviewOut["errors"]; total: number }) {
  const { t } = useI18n();
  const m = t.vehicles.importer;
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-sm font-semibold">{m.errorsTitle}</h4>
      <div className="max-h-72 overflow-auto rounded-lg border border-line">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{m.errorsTable}</caption>
          <thead className="text-muted">
            <tr>
              <th scope="col" className="px-3 py-1.5 font-semibold">{m.row}</th>
              <th scope="col" className="px-3 py-1.5 font-semibold">{m.field}</th>
              <th scope="col" className="px-3 py-1.5 font-semibold">{m.message}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {errors.map((e, i) => (
              <tr key={`${e.row}-${e.field}-${i}`}>
                <td className="px-3 py-1.5 tabular-nums">{e.row}</td>
                <td className="px-3 py-1.5">{e.field}</td>
                <td className="px-3 py-1.5">{e.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > errors.length ? <p className="text-sm text-muted">{m.errorsShown(errors.length, total)}</p> : null}
    </div>
  );
}
