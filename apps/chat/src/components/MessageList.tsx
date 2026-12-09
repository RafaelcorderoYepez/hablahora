import { cn } from "@hablahora/ui";
import { useEffect, useRef, type ReactNode } from "react";
import type { Messages } from "../i18n.js";
import type { ChatMessage } from "../useChat.js";

export function MessageList(props: {
  welcome: string;
  messages: ChatMessage[];
  working: string | null;
  t: Messages;
}) {
  const { messages, working, t } = props;
  const end = useRef<HTMLDivElement>(null);
  const last = messages.at(-1);

  // seguir el texto a medida que llega
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end", behavior: "smooth" });
  }, [messages.length, last?.text, working]);

  const label = working ? (working === "thinking" ? t.thinking : (t.tools[working] ?? t.thinking)) : null;

  return (
    <div
      role="log"
      aria-live="polite"
      aria-busy={working !== null}
      className="flex flex-1 flex-col gap-2 overflow-y-auto px-4 py-4"
    >
      <Bubble role="agent" t={t}>
        {props.welcome}
      </Bubble>
      {messages.map((m) => (
        <Bubble key={m.id} role={m.role} failed={m.failed} t={t}>
          {m.text}
        </Bubble>
      ))}
      {label ? (
        // con píldora propia: sobre un fondo teñido, el texto secundario no llega al contraste mínimo
        <div className="flex items-center gap-2 self-start rounded-full bg-raised px-2.5 py-1 text-xs text-muted" role="status">
          <span aria-hidden="true" className="flex gap-[3px]">
            {[0, 150, 300].map((delay) => (
              <i
                key={delay}
                className="h-[5px] w-[5px] rounded-full bg-muted motion-safe:animate-pulse"
                style={{ animationDelay: `${delay}ms` }}
              />
            ))}
          </span>
          {label}
        </div>
      ) : null}
      <div ref={end} />
    </div>
  );
}

const URL_RE = /https:\/\/[^\s<>"'()]+/g;

/** Texto con los enlaces https como enlaces de verdad; solo https, sin usuario ni clave. Lo demás es texto plano. */
const IMAGE_PATH = /\.(?:jpe?g|png|webp|gif|avif)$/i;
// sitios donde se guardan fotos y cuyas direcciones no terminan en un archivo (Drive, Fotos de Google, Imgur, Dropbox, Cloudinary)
const PHOTO_HOSTS = ["drive.google.com", "photos.google.com", "photos.app.goo.gl", "lh3.googleusercontent.com", "imgur.com", "dropbox.com", "res.cloudinary.com"];

function isPhotoUrl(u: URL): boolean {
  if (IMAGE_PATH.test(u.pathname)) return true;
  const host = u.hostname.toLowerCase();
  if (host === "drive.google.com") return u.pathname.startsWith("/file/") || u.pathname === "/open" || u.pathname === "/uc";
  return PHOTO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Las direcciones de imagen se muestran como "Foto 1", "Foto 2"... (numeradas dentro del mensaje); el resto, con su dirección. */
export function linkify(text: string, photoLabel = "Foto"): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let photos = 0;
  for (const m of text.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    // la puntuación final de la frase no es parte del enlace
    const raw = m[0].replace(/[.,;:!?]+$/, "");
    let ok = false;
    try {
      const u = new URL(raw);
      ok = u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".");
    } catch {
      ok = false;
    }
    if (!ok) continue;
    const isPhoto = isPhotoUrl(new URL(raw));
    let before = text.slice(last, start);
    if (isPhoto) {
      // una línea que es solo "1. ", "1) ", "- ", "* " o "• " y UNA foto: la numeración sobra ("Foto N" ya numera)
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = text.indexOf("\n", start + raw.length);
      const rest = text.slice(start + raw.length, lineEnd === -1 ? undefined : lineEnd);
      const marker = /^([ \t]*)(?:\d{1,3}[.)]|[-*•])[ \t]+$/.exec(text.slice(lineStart, start));
      if (marker && lineStart >= last && rest.trim() === "") before = text.slice(last, lineStart) + marker[1];
    }
    if (before) out.push(before);
    out.push(
      <a key={start} href={raw} title={raw} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2 break-all font-medium">
        {isPhoto ? `${photoLabel} ${++photos}` : raw}
      </a>,
    );
    last = start + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Bubble(props: { role: ChatMessage["role"]; failed?: boolean; t: Messages; children: string }) {
  const mine = props.role === "customer";
  return (
    <div className={cn("flex max-w-[85%] flex-col gap-0.5", mine ? "items-end self-end" : "items-start self-start")}>
      <span className="sr-only">{mine ? props.t.you : props.role === "staff" ? props.t.team : props.t.assistant}:</span>
      {props.role === "staff" ? <span className="px-1 text-[0.7rem] font-semibold text-info">{props.t.team}</span> : null}
      <p
        className={cn(
          "rounded-2xl px-3.5 py-2.5 text-[0.9375rem] leading-normal break-words whitespace-pre-wrap",
          mine ? "rounded-br-md bg-accent text-white" : "rounded-bl-md border border-line bg-raised",
          props.failed && "opacity-60",
        )}
      >
        {mine ? props.children : linkify(props.children, props.t.photo)}
      </p>
      {props.failed ? <span className="px-1 text-[0.7rem] text-danger">{props.t.notSent}</span> : null}
    </div>
  );
}
