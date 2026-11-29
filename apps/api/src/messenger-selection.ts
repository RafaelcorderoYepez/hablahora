import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret, type FacebookPage } from "@hablahora/core";

/**
 * Selección pendiente de página de Messenger: cuando la persona autorizó VARIAS páginas, el callback guarda aquí la lista
 * (con el token de cada una) mientras ella elige. Solo en memoria (un proceso, como el `state` y KeyedQueue), acotada,
 * con vencimiento de 10 minutos y de un solo uso. La lista va cifrada con la clave de integraciones y el id de la
 * selección como AAD, así que ni un volcado de memoria con el mapa a la vista deja los tokens en claro. Queda ligada a
 * negocio, usuario y sitio: solo quien inició el flujo puede verla o consumirla. Nunca devuelve tokens al ver la lista.
 */

export const SELECTION_TTL_MS = 10 * 60_000;
export const SELECTION_MAX = 200;

interface Entry {
  tenantId: string;
  userId: string;
  locationId: string;
  blob: Buffer;
  expiresAt: number;
}

export interface SelectionOwner {
  tenantId: string;
  userId: string;
}

export class PendingSelections {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly key: string,
    private readonly clock: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** Guarda las páginas y devuelve el id de la selección (aleatorio, de un solo uso). */
  create(owner: SelectionOwner & { locationId: string }, pages: FacebookPage[]): string {
    const now = this.clock();
    this.sweep(now);
    // acotado: si está lleno se descarta la más antigua (el Map conserva el orden de inserción)
    while (this.entries.size >= SELECTION_MAX) this.entries.delete(this.entries.keys().next().value as string);
    const id = randomBytes(24).toString("base64url");
    this.entries.set(id, {
      tenantId: owner.tenantId,
      userId: owner.userId,
      locationId: owner.locationId,
      blob: encryptSecret(JSON.stringify(pages), this.key, id),
      expiresAt: now + SELECTION_TTL_MS,
    });
    return id;
  }

  /** El sitio y las páginas (solo id y nombre) para quien inició el flujo; null si no existe, venció o es de otro. */
  peek(id: string, owner: SelectionOwner): { locationId: string; pages: { id: string; name: string }[] } | null {
    const e = this.owned(id, owner);
    if (!e) return null;
    const pages = this.open(id, e);
    return pages ? { locationId: e.locationId, pages: pages.map((p) => ({ id: p.id, name: p.name })) } : null;
  }

  /**
   * Consume la selección con la página elegida (solo del dueño). Si la página no está en la lista no se consume (se puede
   * volver a elegir): `page_not_found`. Una selección ajena, vencida o ya usada es `not_found`, sin distinguir cuál.
   */
  take(id: string, owner: SelectionOwner, pageId: string): { ok: true; locationId: string; page: FacebookPage } | { ok: false; reason: "not_found" | "page_not_found" } {
    const e = this.owned(id, owner);
    const pages = e ? this.open(id, e) : null;
    if (!e || !pages) return { ok: false, reason: "not_found" };
    const page = pages.find((p) => p.id === pageId);
    if (!page) return { ok: false, reason: "page_not_found" };
    this.entries.delete(id);
    return { ok: true, locationId: e.locationId, page };
  }

  /** Descarta una selección (al cancelar), solo si es del dueño. */
  discard(id: string, owner: SelectionOwner): void {
    if (this.owned(id, owner)) this.entries.delete(id);
  }

  private owned(id: string, owner: SelectionOwner): Entry | null {
    const now = this.clock();
    this.sweep(now);
    const e = this.entries.get(id);
    if (!e || e.tenantId !== owner.tenantId || e.userId !== owner.userId) return null;
    return e;
  }

  private open(id: string, e: Entry): FacebookPage[] | null {
    try {
      const parsed = JSON.parse(decryptSecret(e.blob, this.key, id));
      return Array.isArray(parsed) ? (parsed as FacebookPage[]) : null;
    } catch {
      this.entries.delete(id);
      return null;
    }
  }

  private sweep(now: number) {
    for (const [id, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(id);
  }
}
