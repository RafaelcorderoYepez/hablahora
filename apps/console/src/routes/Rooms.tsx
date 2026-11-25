import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Room, RoomPatchResult, Service } from "@hablahora/contracts";
import { Badge, Button, Field, Input, Sheet, SwitchField } from "@hablahora/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PageHeader, useSite } from "../components/AppShell.js";
import { Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { roomsQuery, servicesQuery, write } from "../queries.js";
import { useSave } from "./save.js";

/** Habitaciones del alojamiento (modelo de estadías): equivalente a Mesas, con su capacidad en huéspedes. */
export function RoomsPage() {
  const { t } = useI18n();
  const c = t.stay.rooms;
  const canEdit = useCanEdit();
  const rooms = useQuery(roomsQuery);
  const services = useQuery(servicesQuery);
  const { items: sites } = useSite();
  const multi = sites.length > 1;
  const [editing, setEditing] = useState<Room | "new" | null>(null);

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={t.nav.rooms} subtitle={c.subtitle} />
        {canEdit ? (
          <Button variant="brand" onClick={() => setEditing("new")}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {c.add}
          </Button>
        ) : null}
      </div>
      <ReadOnlyNote />
      <Loaded query={rooms}>
        {(list) =>
          list.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{c.empty}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-surface">
              {list.map((m) => {
                const names = (services.data ?? []).filter((s) => m.serviceIds.includes(s.id)).map((s) => s.name);
                const at = sites.filter((l) => m.locationIds.includes(l.id)).map((l) => l.name);
                return (
                  <li key={m.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="flex flex-wrap items-center gap-2 font-semibold">
                        {m.name}
                        {!m.active ? <Badge>{t.cfg.common.inactive}</Badge> : null}
                      </p>
                      <p className="text-sm">{c.capacityLabel(m.capacity)}</p>
                      {multi ? (
                        <p className="text-sm">
                          {t.sites.serves}: {at.join(", ")}
                        </p>
                      ) : null}
                      <p className="text-sm text-muted">{names.length ? names.join(", ") : c.noTypes}</p>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => setEditing(m)}>
                      {canEdit ? t.cfg.common.edit : t.cfg.common.open}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )
        }
      </Loaded>
      <Sheet open={editing !== null} onOpenChange={(open) => !open && setEditing(null)} title={editing === "new" ? c.newTitle : c.editTitle}>
        {editing ? (
          <RoomForm
            key={editing === "new" ? "new" : editing.id}
            room={editing === "new" ? null : editing}
            services={services.data ?? []}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </Sheet>
    </>
  );
}

const validCapacity = (v: string) => /^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 20;

function RoomForm({ room, services, onDone }: { room: Room | null; services: Service[]; onDone: () => void }) {
  const { t } = useI18n();
  const c = t.stay.rooms;
  const canEdit = useCanEdit();
  const queryClient = useQueryClient();
  const { items: sites, current } = useSite();
  const multi = sites.length > 1;
  const [locationIds, setLocationIds] = useState<string[]>(room?.locationIds ?? (current ? [current.id] : []));
  const atCurrent = !current || locationIds.includes(current.id);
  const [name, setName] = useState(room?.name ?? "");
  const [capacity, setCapacity] = useState(String(room?.capacity ?? 2));
  const [serviceIds, setServiceIds] = useState<string[]>(room?.serviceIds ?? []);
  const [active, setActive] = useState(room?.active ?? true);
  const [errors, setErrors] = useState<{ name?: string; capacity?: string }>({});

  const save = useSave({
    mutation: () => {
      // fuera del sitio elegido no tiene tipos de él
      const body = {
        name: name.trim(),
        capacity: Number(capacity),
        active,
        serviceIds: atCurrent ? serviceIds : [],
        ...(multi ? { locationIds } : {}),
      };
      return room ? write<RoomPatchResult>("PATCH", `/api/merchant/rooms/${room.id}`, body) : write<Room>("POST", "/api/merchant/rooms", body);
    },
    invalidates: [roomsQuery.queryKey, servicesQuery.queryKey, ["stays-calendar"]],
    successText: room ? undefined : c.created,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    if (!name.trim()) next.name = c.nameRequired;
    if (!validCapacity(capacity)) next.capacity = c.capacityRange;
    setErrors(next);
    if (Object.keys(next).length) return;
    if (multi && locationIds.length === 0) return toast.error(c.sitesRequired);
    save.mutate(undefined, {
      onSuccess: (result) => {
        // al desactivar: avisos de lo que quedó (no se cancela nada)
        if ("futureBookings" in result) {
          const r = result as RoomPatchResult;
          if (r.futureBookings > 0) toast.warning(c.futureBookings(r.futureBookings));
          if (r.servicesWithoutRooms.length) toast.warning(c.orphanTypes(r.servicesWithoutRooms.join(", ")));
        }
        void queryClient.invalidateQueries({ queryKey: servicesQuery.queryKey });
        onDone();
      },
    });
  };

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={!canEdit} className="flex flex-col gap-5">
        <Field id="room-name" label={c.name} error={errors.name}>
          <Input id="room-name" value={name} aria-invalid={!!errors.name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field id="room-capacity" label={c.capacity} error={errors.capacity}>
          <Input id="room-capacity" inputMode="numeric" className="sm:w-40" value={capacity} aria-invalid={!!errors.capacity} onChange={(e) => setCapacity(e.target.value)} />
        </Field>
        {multi ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-semibold">{c.sites}</legend>
            <p className="text-sm text-muted">{c.sitesHint}</p>
            <div className="flex flex-wrap gap-2">
              {sites.map((l) => (
                <label key={l.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    className="accent-[var(--ui-accent)]"
                    checked={locationIds.includes(l.id)}
                    onChange={(e) => setLocationIds(e.target.checked ? [...locationIds, l.id] : locationIds.filter((id) => id !== l.id))}
                  />
                  {l.name}
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        <fieldset className="flex flex-col gap-2" disabled={!atCurrent}>
          <legend className="text-sm font-semibold">{multi && current ? c.typesAt(current.name) : c.types}</legend>
          {!atCurrent && current ? <p className="text-sm text-muted">{c.notAtSite(current.name)}</p> : null}
          <div className="flex flex-wrap gap-2">
            {services.map((s) => (
              <label key={s.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-[var(--ui-accent)]"
                  checked={atCurrent && serviceIds.includes(s.id)}
                  onChange={(e) => setServiceIds(e.target.checked ? [...serviceIds, s.id] : serviceIds.filter((id) => id !== s.id))}
                />
                {s.name}
              </label>
            ))}
          </div>
        </fieldset>
        <SwitchField id="room-active" label={c.active} checked={active} onCheckedChange={setActive} disabled={!canEdit} />
        {canEdit ? (
          <div className="flex gap-2">
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {t.cfg.common.save}
            </Button>
            <Button variant="outline" onClick={onDone}>
              {t.common.cancel}
            </Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}
