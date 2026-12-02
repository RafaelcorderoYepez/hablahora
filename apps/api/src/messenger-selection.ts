import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret } from "@hablahora/core";

/**
 * Selección pendiente de cuenta (página de Messenger o cuenta de Instagram): cuando la persona autorizó VARIAS, el callback
 * guarda aquí la lista (con el token de cada una) mientras ella elige. Solo en memoria (un proceso, como el `state` y KeyedQueue), acotada,
 * con vencimiento de 10 minutos y de un solo uso. La lista va cifrada con la clave de integraciones y el id de la
 * selección como AAD, así que ni un volcado de memoria con el mapa a la vista deja los tokens en claro. Queda ligada a
 * negocio, usuario y sitio: solo quien inició el flujo puede verla o consumirla. Nunca devuelve tokens al ver la lista.
 *
 * Tope por negocio (`SELECTION_PER_TENANT`: crear otra descarta la más antigua de ESE negocio) y tope global
 * (`SELECTION_MAX`): lleno, `create` devuelve null (que la ruta convierte en "inténtalo más tarde") en vez de expulsar la
 * selección de otro negocio. Cada selección es de un proveedor (`provider`; `for()` da la vista de uno): una de Instagram
 * no se puede ver ni consumir como una de Messenger ni al revés (además entra en el AAD del cifrado), pero los topes se
 * comparten. Elegir una página la RESERVA (`take`) y solo se consume con `finish` tras conectar bien; si
 * falla, `release` la deja disponible hasta su vencimiento. Mientras está reservada, un segundo `take` no la ve.
 */

export const SELECTION_TTL_MS = 10 * 60_000;
export const SELECTION_MAX = 200;
export const SELECTION_PER_TENANT = 10;

/** Un elemento elegible: id y nombre visibles, token secreto (y vencimiento ISO opcional) que nunca sale por la API. */
export interface SelectionItem {
  id: string;
  name: string;
  token: string;
  expiresAt?: string | null;
}

export type SelectionProvider = "messenger" | "instagram";

interface Entry {
  provider: SelectionProvider;
  tenantId: string;
  userId: string;
  locationId: string;
  blob: Buffer;
  expiresAt: number;
  /** reservada por un `take` en curso (aún no consumida) */
  claimed: boolean;
}

export interface SelectionOwner {
  tenantId: string;
  userId: string;
}

export class PendingSelections {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly key: string,
    private readonly clock: () => number = Date.now,
    private readonly provider: SelectionProvider = "messenger",
  ) {}

  /** La vista de un proveedor: comparte almacén y topes con esta, pero solo ve y consume sus propias selecciones. */
  for(provider: SelectionProvider): PendingSelections {
    const view = new PendingSelections(this.key, this.clock, provider);
    view.entries = this.entries;
    return view;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Guarda las páginas y devuelve el id de la selección (aleatorio, de un solo uso); null si el servidor está lleno. */
  create(owner: SelectionOwner & { locationId: string }, pages: SelectionItem[]): string | null {
    const now = this.clock();
    this.sweep(now);
    // por negocio: se descarta la más antigua de ESE negocio (el Map conserva el orden de inserción), salvo la reservada
    const mine = [...this.entries].filter(([, e]) => e.tenantId === owner.tenantId);
    let count = mine.length;
    for (const [oldId, e] of mine) {
      if (count < SELECTION_PER_TENANT) break;
      if (e.claimed) continue;
      this.entries.delete(oldId);
      count--;
    }
    if (count >= SELECTION_PER_TENANT) return null;
    // global: nunca se expulsa a otro negocio
    if (this.entries.size >= SELECTION_MAX) return null;
    const id = randomBytes(24).toString("base64url");
    this.entries.set(id, {
      provider: this.provider,
      tenantId: owner.tenantId,
      userId: owner.userId,
      locationId: owner.locationId,
      blob: encryptSecret(JSON.stringify(pages), this.key, `${this.provider}:${id}`),
      expiresAt: now + SELECTION_TTL_MS,
      claimed: false,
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
   * Reserva la selección con la página elegida (solo del dueño); se consume con `finish` o se devuelve con `release`. Si la
   * página no está en la lista no se reserva (se puede volver a elegir): `page_not_found`. Una selección ajena, vencida,
   * ya usada o reservada por otra petición es `not_found`, sin distinguir cuál.
   */
  take(id: string, owner: SelectionOwner, pageId: string): { ok: true; locationId: string; page: SelectionItem } | { ok: false; reason: "not_found" | "page_not_found" } {
    const e = this.owned(id, owner);
    const pages = e ? this.open(id, e) : null;
    if (!e || !pages || e.claimed) return { ok: false, reason: "not_found" };
    const page = pages.find((p) => p.id === pageId);
    if (!page) return { ok: false, reason: "page_not_found" };
    e.claimed = true;
    return { ok: true, locationId: e.locationId, page };
  }

  /** La conexión salió bien: la selección se gasta. */
  finish(id: string, owner: SelectionOwner): void {
    if (this.owned(id, owner)) this.entries.delete(id);
  }

  /** La conexión falló: la selección vuelve a estar disponible (hasta su vencimiento) para elegir otra página o reintentar. */
  release(id: string, owner: SelectionOwner): void {
    const e = this.owned(id, owner);
    if (e) e.claimed = false;
  }

  /** Descarta una selección (al cancelar), solo si es del dueño. */
  discard(id: string, owner: SelectionOwner): void {
    if (this.owned(id, owner)) this.entries.delete(id);
  }

  private owned(id: string, owner: SelectionOwner): Entry | null {
    const now = this.clock();
    this.sweep(now);
    const e = this.entries.get(id);
    if (!e || e.provider !== this.provider || e.tenantId !== owner.tenantId || e.userId !== owner.userId) return null;
    return e;
  }

  private open(id: string, e: Entry): SelectionItem[] | null {
    try {
      const parsed = JSON.parse(decryptSecret(e.blob, this.key, `${e.provider}:${id}`));
      return Array.isArray(parsed) ? (parsed as SelectionItem[]) : null;
    } catch {
      this.entries.delete(id);
      return null;
    }
  }

  private sweep(now: number) {
    for (const [id, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(id);
  }
}
