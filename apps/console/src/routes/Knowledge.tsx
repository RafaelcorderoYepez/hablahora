import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { KnowledgeKind, KnowledgeSource } from "@hablahora/contracts";
import { Badge, Button, cn, ConfirmDialog, Field, Input, Select, Sheet, SwitchField, Textarea } from "@hablahora/ui";
import { FileText, Link2, StickyNote } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { errorText, upload } from "../api.js";
import { PageHeader, useSite } from "../components/AppShell.js";
import { Card, Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n, type Locale } from "../i18n.js";
import { knowledgeNoteTextQuery, knowledgeQuery, knowledgeTextQuery, locationsQuery, readinessQuery, write } from "../queries.js";

// Límites de la API (los mismos de packages/contracts/src/knowledge.ts; aquí van sin Zod para no cargarlo en el navegador).
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CHARS = 400_000;
const MAX_TITLE = 160;
const MAX_URL = 2048;

/** extensión → tipo con el que se sube (el navegador no siempre lo sabe, p. ej. con .md) */
const FILE_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
};
const ACCEPT = Object.keys(FILE_TYPES).map((e) => `.${e}`).join(",");

const extension = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");

/** http o https, con servidor y sin usuario ni clave (como en la API). */
function validUrl(value: string): boolean {
  const v = value.trim();
  if (!v || v.length > MAX_URL) return false;
  try {
    const u = new URL(v);
    return (u.protocol === "https:" || u.protocol === "http:") && u.username === "" && u.password === "" && u.hostname !== "";
  } catch {
    return false;
  }
}

const dateTime = (iso: string, locale: Locale) =>
  new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

const KIND_ICON: Record<KnowledgeKind, typeof FileText> = { file: FileText, link: Link2, note: StickyNote };

export function KnowledgePage() {
  const { t } = useI18n();
  const list = useQuery(knowledgeQuery);
  return (
    <>
      <PageHeader title={t.knowledge.title} subtitle={t.knowledge.subtitle} />
      <ReadOnlyNote />
      <Loaded query={list}>{({ items, maxSources }) => <Sources items={items} maxSources={maxSources} />}</Loaded>
    </>
  );
}

/** Mutaciones de la página: avisan, explican el error en el idioma de la consola y recargan la lista. */
function useKnowledgeMutation<TInput, TResult = unknown>(mutationFn: (input: TInput) => Promise<TResult>, success: string, onDone?: (r: TResult) => void) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: async (result) => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["knowledge"] }), queryClient.invalidateQueries({ queryKey: readinessQuery.queryKey })]);
      toast.success(success);
      onDone?.(result);
    },
    onError: (err) => {
      toast.error(errorText(err, t.cfg.errors, t.common.genericError));
      // un 409/404 deja la lista desactualizada
      void queryClient.invalidateQueries({ queryKey: ["knowledge"] });
    },
  });
}

function Sources({ items, maxSources }: { items: KnowledgeSource[]; maxSources: number | null }) {
  const { t } = useI18n();
  const k = t.knowledge;
  const canEdit = useCanEdit();
  const sites = useQuery(locationsQuery).data?.items ?? [];
  const [filter, setFilter] = useState("");
  const atLimit = maxSources != null && items.length >= maxSources;
  const siteName = (id: string | null) => (id ? (sites.find((s) => s.id === id)?.name ?? "") : k.allSites);
  // como en la API: con un sitio, las suyas y las de toda la empresa
  const shown = filter ? items.filter((s) => s.locationId === null || s.locationId === filter) : items;

  return (
    <div className="flex flex-col gap-6">
      {canEdit ? <AddSource sites={sites} disabled={atLimit} /> : null}
      <section aria-labelledby="knowledge-list" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div>
            <h2 id="knowledge-list" className="text-lg font-semibold">
              {k.title}
            </h2>
            <p className="text-sm text-muted" aria-live="polite">
              {k.usage(items.length, maxSources)}
            </p>
          </div>
          {sites.length > 1 ? (
            <Field id="knowledge-filter" label={k.filterLabel} className="min-w-48">
              <Select id="knowledge-filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
                <option value="">{k.allSites}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
        </div>
        {atLimit ? (
          <p role="status" className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning">
            {k.limitReached}
          </p>
        ) : null}
        {shown.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-line px-4 py-8 text-center text-muted">{k.empty}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
            {shown.map((s) => (
              <SourceRow key={s.id} source={s} scope={siteName(s.locationId)} sites={sites} multiSite={sites.length > 1} canEdit={canEdit} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ---------- agregar ----------

type Tab = "file" | "link" | "note";

function AddSource({ sites, disabled }: { sites: { id: string; name: string }[]; disabled: boolean }) {
  const { t } = useI18n();
  const k = t.knowledge;
  const { chosen } = useSite();
  const uid = useId();
  const [tab, setTab] = useState<Tab>("file");
  // el sitio elegido en la consola, si hay; si no, toda la empresa
  const [scope, setScope] = useState(() => chosen ?? "");
  const tabs: [Tab, string][] = [
    ["file", k.tabFile],
    ["link", k.tabLink],
    ["note", k.tabNote],
  ];
  const panelProps = { sites, scope, disabled };
  return (
    <Card title={k.addTitle} hint={k.addHint}>
      <div role="tablist" aria-label={k.tabsLabel} className="flex gap-1 border-b border-line">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            id={`${uid}-tab-${key}`}
            type="button"
            role="tab"
            aria-selected={tab === key}
            aria-controls={`${uid}-panel-${key}`}
            onClick={() => setTab(key)}
            className={cn(
              "-mb-px border-b-2 px-3 py-1.5 text-sm font-semibold",
              tab === key ? "border-brand text-ink" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {sites.length > 1 ? (
        <Field id={`${uid}-scope`} label={k.scopeLabel} hint={k.scopeHint} className="max-w-sm">
          <Select id={`${uid}-scope`} value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">{k.allSites}</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <div id={`${uid}-panel-${tab}`} role="tabpanel" aria-labelledby={`${uid}-tab-${tab}`}>
        {tab === "file" ? <FileForm {...panelProps} /> : tab === "link" ? <LinkForm {...panelProps} /> : <NoteForm {...panelProps} />}
      </div>
    </Card>
  );
}

interface PanelProps {
  scope: string;
  disabled: boolean;
}

function FileForm({ scope, disabled }: PanelProps) {
  const { t } = useI18n();
  const k = t.knowledge;
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const send = useKnowledgeMutation(
    (f: File) => {
      const qs = new URLSearchParams({ filename: f.name });
      if (title.trim()) qs.set("title", title.trim());
      if (scope) qs.set("locationId", scope);
      const typed = new File([f], f.name, { type: FILE_TYPES[extension(f.name)] });
      return upload(`/api/merchant/knowledge/files?${qs}`, typed, "POST");
    },
    k.uploaded,
    () => {
      setFile(null);
      setTitle("");
      setInputKey((n) => n + 1);
    },
  );
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    setFile(f);
    setError(!f ? "" : !FILE_TYPES[extension(f.name)] ? k.fileBadType : f.size > MAX_FILE_BYTES ? k.fileTooLarge : "");
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return setError(k.fileMissing);
    if (error) return;
    send.mutate(file);
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <Field id="knowledge-file" label={k.fileLabel} hint={k.fileHint} error={error}>
        <Input key={inputKey} id="knowledge-file" type="file" accept={ACCEPT} onChange={pick} disabled={disabled || send.isPending} aria-invalid={!!error} className="h-auto py-1.5" />
      </Field>
      <Field id="knowledge-file-title" label={k.titleOptional} hint={k.titleHint} className="max-w-md">
        <Input id="knowledge-file-title" value={title} maxLength={MAX_TITLE} onChange={(e) => setTitle(e.target.value)} disabled={disabled || send.isPending} />
      </Field>
      <div>
        <Button type="submit" variant="brand" disabled={disabled || send.isPending}>
          {send.isPending ? k.uploading : k.upload}
        </Button>
      </div>
    </form>
  );
}

function LinkForm({ scope, disabled }: PanelProps) {
  const { t } = useI18n();
  const k = t.knowledge;
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [error, setError] = useState("");
  const send = useKnowledgeMutation(
    () =>
      write("POST", "/api/merchant/knowledge/links", {
        url: url.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(scope ? { locationId: scope } : {}),
        autoSync,
      }),
    k.linkAdded,
    () => {
      setUrl("");
      setTitle("");
    },
  );
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!validUrl(url)) return setError(k.urlInvalid);
    setError("");
    send.mutate(undefined);
  };
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <Field id="knowledge-url" label={k.urlLabel} hint={k.urlHint} error={error}>
        <Input id="knowledge-url" type="url" inputMode="url" value={url} maxLength={MAX_URL} placeholder="https://" aria-invalid={!!error} onChange={(e) => setUrl(e.target.value)} disabled={disabled || send.isPending} />
      </Field>
      <Field id="knowledge-link-title" label={k.titleOptional} hint={k.titleHint} className="max-w-md">
        <Input id="knowledge-link-title" value={title} maxLength={MAX_TITLE} onChange={(e) => setTitle(e.target.value)} disabled={disabled || send.isPending} />
      </Field>
      <SwitchField id="knowledge-autosync" label={k.autoSync} checked={autoSync} onCheckedChange={setAutoSync} disabled={disabled || send.isPending} />
      <div>
        <Button type="submit" variant="brand" disabled={disabled || send.isPending}>
          {k.addLink}
        </Button>
      </div>
    </form>
  );
}

function NoteForm({ scope, disabled }: PanelProps) {
  const { t } = useI18n();
  const k = t.knowledge;
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<{ title?: string; text?: string }>({});
  const send = useKnowledgeMutation(
    () => write("POST", "/api/merchant/knowledge/notes", { title: title.trim(), text, ...(scope ? { locationId: scope } : {}) }),
    k.noteAdded,
    () => {
      setTitle("");
      setText("");
    },
  );
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next = { title: title.trim() ? undefined : k.titleMissing, text: text.trim() ? undefined : k.noteMissing };
    setErrors(next);
    if (next.title || next.text) return;
    send.mutate(undefined);
  };
  const busy = disabled || send.isPending;
  return (
    <form noValidate className="flex flex-col gap-4" onSubmit={submit}>
      <Field id="knowledge-note-title" label={k.titleLabel} hint={k.titleHint} error={errors.title} className="max-w-md">
        <Input id="knowledge-note-title" value={title} maxLength={MAX_TITLE} aria-invalid={!!errors.title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
      </Field>
      <Field id="knowledge-note-text" label={k.noteLabel} error={errors.text}>
        <Textarea id="knowledge-note-text" rows={8} value={text} maxLength={MAX_CHARS} aria-invalid={!!errors.text} aria-describedby="knowledge-note-counter" onChange={(e) => setText(e.target.value)} disabled={busy} />
        <p id="knowledge-note-counter" className="text-right text-xs text-muted tabular-nums">
          {k.noteCounter(text.length, MAX_CHARS)}
        </p>
      </Field>
      <div>
        <Button type="submit" variant="brand" disabled={busy}>
          {k.addNote}
        </Button>
      </div>
    </form>
  );
}

// ---------- una fuente ----------

function SourceRow({ source: s, scope, sites, multiSite, canEdit }: { source: KnowledgeSource; scope: string; sites: { id: string; name: string }[]; multiSite: boolean; canEdit: boolean }) {
  const { t, locale } = useI18n();
  const k = t.knowledge;
  const [viewing, setViewing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const Icon = KIND_ICON[s.kind];
  const processing = s.status === "processing";
  const keepsOld = s.status === "failed" && s.kind === "link" && s.chunkCount > 0;
  const resync = useKnowledgeMutation(() => write("POST", `/api/merchant/knowledge/${s.id}/resync`), k.resyncStarted);
  const remove = useKnowledgeMutation(() => write<void>("DELETE", `/api/merchant/knowledge/${s.id}`), k.deleted);

  return (
    <li className="flex flex-col gap-3 px-4 py-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <p className="flex flex-wrap items-center gap-2 font-semibold">
            <Icon className="h-4 w-4 flex-none text-muted" aria-hidden="true" />
            <span className="break-words">{s.title}</span>
            <span className="text-xs font-normal text-muted">{k.kind[s.kind]}</span>
          </p>
          {s.url ? <p className="truncate text-sm text-muted">{s.url}</p> : s.filename ? <p className="truncate text-sm text-muted">{s.filename}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={processing ? "info" : s.status === "ready" ? "success" : keepsOld ? "warning" : "danger"}>
            {k.status[s.status]}
          </Badge>
        </div>
      </div>
      {s.status === "failed" ? (
        <p className="text-sm text-danger">
          {s.error ?? ""} {keepsOld ? k.keepsOld : k.failedNoText}
        </p>
      ) : null}
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted">
        <Meta label={k.scope}>{scope}</Meta>
        <Meta label={k.chars(s.charCount)} />
        <Meta label={k.chunks(s.chunkCount)} />
        <Meta label={s.lastSyncedAt ? k.lastSync(dateTime(s.lastSyncedAt, locale)) : k.neverSynced} />
        {s.kind === "link" ? <Meta label={s.autoSync ? k.autoSyncOn : k.autoSyncOff} /> : null}
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => setViewing(true)}>
          {k.view}
        </Button>
        {canEdit ? (
          <>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              {k.edit}
            </Button>
            {s.kind === "link" ? (
              <Button variant="outline" size="sm" disabled={processing || resync.isPending} onClick={() => resync.mutate(undefined)}>
                {k.resync}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" className="text-danger" onClick={() => setDeleting(true)}>
              {k.delete}
            </Button>
          </>
        ) : null}
      </div>
      {viewing ? <TextSheet source={s} onClose={() => setViewing(false)} /> : null}
      {editing ? <EditSheet source={s} sites={sites} multiSite={multiSite} onClose={() => setEditing(false)} /> : null}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={k.deleteTitle(s.title)}
        description={k.deleteBody}
        confirmLabel={k.delete}
        cancelLabel={t.common.cancel}
        onConfirm={() => remove.mutate(undefined)}
      />
    </li>
  );
}

function Meta({ label, children }: { label: string; children?: ReactNode }) {
  return children ? (
    <div className="flex gap-1">
      <dt>{label}:</dt>
      <dd className="font-semibold text-ink">{children}</dd>
    </div>
  ) : (
    <div>
      <dd>{label}</dd>
    </div>
  );
}

/** El texto extraído, por páginas: lo que el agente va a leer. */
function TextSheet({ source, onClose }: { source: KnowledgeSource; onClose: () => void }) {
  const { t } = useI18n();
  const k = t.knowledge;
  const q = useInfiniteQuery(knowledgeTextQuery(source.id));
  const pages = q.data?.pages ?? [];
  const text = pages.map((p) => p.text.text).join("");
  const total = pages[0]?.text.total ?? 0;
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()} title={k.viewTitle(source.title)}>
      <div className="flex flex-col gap-4">
        <p className="rounded-lg bg-info-bg px-4 py-3 text-sm text-info">{k.viewNote}</p>
        <Loaded query={q}>
          {() =>
            total === 0 ? (
              <p className="text-muted">{k.noText}</p>
            ) : (
              <>
                <p className="text-sm text-muted" aria-live="polite">
                  {k.viewProgress(text.length, total)}
                </p>
                <pre tabIndex={0} aria-label={k.viewTitle(source.title)} className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-bg p-3 font-sans text-sm">
                  {text}
                </pre>
                {q.hasNextPage ? (
                  <div>
                    <Button variant="outline" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                      {k.loadMore}
                    </Button>
                  </div>
                ) : null}
              </>
            )
          }
        </Loaded>
      </div>
    </Sheet>
  );
}

function EditSheet({ source, sites, multiSite, onClose }: { source: KnowledgeSource; sites: { id: string; name: string }[]; multiSite: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const k = t.knowledge;
  const [title, setTitle] = useState(source.title);
  const [scope, setScope] = useState(source.locationId ?? "");
  const [error, setError] = useState("");
  const isNote = source.kind === "note";
  // el texto vigente de una nota; `draft` es lo que el negocio escribió (null = sin tocar)
  const current = useQuery({ ...knowledgeNoteTextQuery(source.id), enabled: isNote });
  const [draft, setDraft] = useState<string | null>(null);
  const [textError, setTextError] = useState("");
  const loaded = current.data?.text;
  const text = draft ?? loaded ?? "";
  const textChanged = isNote && loaded !== undefined && draft !== null && draft !== loaded;
  const titleChanged = title.trim() !== source.title;
  const scopeChanged = (scope || null) !== source.locationId;
  const save = useKnowledgeMutation(
    () =>
      write("PATCH", `/api/merchant/knowledge/${source.id}`, {
        ...(titleChanged ? { title: title.trim() } : {}),
        ...(scopeChanged ? { locationId: scope || null } : {}),
        ...(textChanged ? { text } : {}),
      }),
    k.saved,
    onClose,
  );
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()} title={k.editTitle}>
      <form
        noValidate
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim()) return setError(k.titleMissing);
          setError("");
          if (isNote && textChanged && !text.trim()) return setTextError(k.noteMissing);
          setTextError("");
          if (!titleChanged && !scopeChanged && !textChanged) return onClose();
          save.mutate(undefined);
        }}
      >
        <Field id="knowledge-edit-title" label={k.titleLabel} error={error}>
          <Input id="knowledge-edit-title" value={title} maxLength={MAX_TITLE} aria-invalid={!!error} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        {isNote ? (
          current.isPending ? (
            <p className="text-sm text-muted" role="status">
              {k.editTextLoading}
            </p>
          ) : current.isError ? (
            <p className="text-sm text-danger" role="alert">
              {k.editTextError}
            </p>
          ) : (
            <Field id="knowledge-edit-text" label={k.noteLabel} hint={k.editTextHint} error={textError}>
              <Textarea id="knowledge-edit-text" rows={10} value={text} maxLength={MAX_CHARS} aria-invalid={!!textError} aria-describedby="knowledge-edit-counter" onChange={(e) => setDraft(e.target.value)} />
              <p id="knowledge-edit-counter" className="text-right text-xs text-muted tabular-nums">
                {k.noteCounter(text.length, MAX_CHARS)}
              </p>
            </Field>
          )
        ) : null}
        {multiSite ? (
          <Field id="knowledge-edit-scope" label={k.scopeLabel} hint={k.scopeHint}>
            <Select id="knowledge-edit-scope" value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="">{k.allSites}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <div>
          <Button type="submit" variant="brand" disabled={save.isPending || (isNote && current.isPending)}>
            {k.save}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
