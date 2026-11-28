import { useQuery } from "@tanstack/react-query";
import {
  MAX_MENU_PRICE,
  type MenuItem,
  type MenuOption,
  type MenuOptionGroup,
  type MenuTree,
} from "@hablahora/contracts";
import { formatMoney, formatMoneyInput, parseMoney, type CurrencyCode } from "@hablahora/contracts/browser";
import { Badge, Button, ConfirmDialog, Field, Input, Select, Sheet, SwitchField, Textarea } from "@hablahora/ui";
import { Plus } from "lucide-react";
import { useState } from "react";
import { PageHeader } from "../components/AppShell.js";
import { Loaded, ReadOnlyNote, useCanEdit } from "../components/common.js";
import { useI18n } from "../i18n.js";
import { businessQuery, meQuery, menuQuery, write } from "../queries.js";
import { useSave } from "./save.js";

type Category = MenuTree["categories"][number];
type Panel =
  | { kind: "category"; id: string | "new" }
  | { kind: "item"; id: string }
  | { kind: "newItem"; categoryId: string }
  | null;
interface Ask {
  title: string;
  description: string;
  run: () => void;
}

const PRICE_EXAMPLE: Record<CurrencyCode, string> = { CLP: "8.500", USD: "8.50" };
const SORT = /^\d+$/;
const validSort = (v: string) => SORT.test(v.trim()) && Number(v) <= 100_000;

/** Moneda del negocio (CLP si todavía no carga: es la del mercado inicial). */
function useCurrency(): CurrencyCode {
  const c = useQuery(businessQuery).data?.currency;
  return c === "USD" ? "USD" : "CLP";
}

/**
 * Menú del sitio: categorías, productos y sus grupos de opciones. Lo edita el administrador; el equipo
 * lo ve y solo marca productos como "agotado hoy".
 */
export function MenuPage() {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const menu = useQuery(menuQuery);
  const currency = useCurrency();
  const [panel, setPanel] = useState<Panel>(null);
  const [ask, setAsk] = useState<Ask | null>(null);

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title={m.title} subtitle={m.subtitle} perSite />
        {canEdit ? (
          <Button variant="brand" onClick={() => setPanel({ kind: "category", id: "new" })}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {m.addCategory}
          </Button>
        ) : null}
      </div>
      {!canEdit ? <p className="mb-6 rounded-lg bg-info-bg px-4 py-3 text-sm text-info">{m.readOnly}</p> : <ReadOnlyNote />}
      <Loaded query={menu}>
        {(tree) =>
          tree.categories.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-line p-8 text-muted">{m.empty}</p>
          ) : (
            <div className="flex flex-col gap-6">
              {tree.categories.map((cat) => (
                <CategorySection
                  key={cat.id}
                  category={cat}
                  currency={currency}
                  canEdit={canEdit}
                  onEditCategory={() => setPanel({ kind: "category", id: cat.id })}
                  onAddItem={() => setPanel({ kind: "newItem", categoryId: cat.id })}
                  onEditItem={(id) => setPanel({ kind: "item", id })}
                />
              ))}
            </div>
          )
        }
      </Loaded>

      <Sheet
        open={panel !== null}
        onOpenChange={(open) => !open && setPanel(null)}
        title={
          panel?.kind === "category" ? (panel.id === "new" ? m.newCategory : m.editCategory) : panel?.kind === "newItem" ? m.newItem : m.editItem
        }
      >
        {menu.data && panel ? (
          panel.kind === "category" ? (
            <CategoryForm
              key={panel.id}
              category={menu.data.categories.find((c) => c.id === panel.id) ?? null}
              ask={setAsk}
              onDone={() => setPanel(null)}
            />
          ) : (
            <ItemPanel
              key={panel.kind === "item" ? panel.id : `new-${panel.categoryId}`}
              tree={menu.data}
              itemId={panel.kind === "item" ? panel.id : null}
              categoryId={panel.kind === "newItem" ? panel.categoryId : undefined}
              currency={currency}
              ask={setAsk}
              onCreated={(id) => setPanel({ kind: "item", id })}
              onDone={() => setPanel(null)}
            />
          )
        ) : null}
      </Sheet>
      <ConfirmDialog
        open={ask !== null}
        onOpenChange={(open) => !open && setAsk(null)}
        title={ask?.title ?? ""}
        description={ask?.description ?? ""}
        confirmLabel={m.delete}
        cancelLabel={t.common.cancel}
        onConfirm={() => {
          ask?.run();
          setAsk(null);
        }}
      />
    </>
  );
}

function CategorySection(props: {
  category: Category;
  currency: CurrencyCode;
  canEdit: boolean;
  onEditCategory: () => void;
  onAddItem: () => void;
  onEditItem: (id: string) => void;
}) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const { category: cat, currency, canEdit } = props;
  const me = useQuery(meQuery).data;
  // "agotado hoy" lo marca también el equipo, mientras el negocio esté activo
  const canToggle = me?.business?.status === "active";
  const soldOut = useSave({
    mutation: (v: { id: string; soldOut: boolean }) => write<MenuItem>("POST", `/api/merchant/menu/items/${v.id}/sold-out`, { soldOut: v.soldOut }),
    invalidates: [menuQuery.queryKey],
  });
  const titleId = `cat-${cat.id}`;
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={titleId} className="min-w-0 text-lg font-semibold">
          {cat.name}
          {cat.nameEn ? <span className="font-normal text-muted"> · {cat.nameEn}</span> : null}
        </h2>
        {!cat.isActive ? <Badge>{m.inactive}</Badge> : null}
        <div className="ml-auto flex gap-2">
          {canEdit ? (
            <>
              <Button variant="outline" size="sm" onClick={props.onAddItem}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {m.addItem}
              </Button>
              <Button variant="outline" size="sm" onClick={props.onEditCategory} aria-label={`${m.editCategory}: ${cat.name}`}>
                {t.cfg.common.edit}
              </Button>
            </>
          ) : null}
        </div>
      </div>
      {cat.items.length === 0 ? (
        <p className="text-sm text-muted">{m.noItems}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {cat.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  {item.name}
                  {!item.isActive ? <Badge>{m.inactive}</Badge> : null}
                  {item.soldOut ? <Badge tone="warning">{m.soldOutBadge}</Badge> : null}
                </p>
                {item.description ? <p className="text-sm text-muted">{item.description}</p> : null}
                <p className="text-sm tabular-nums">
                  {formatMoney(item.price, currency)}
                  {item.optionGroups.length ? <span className="text-muted"> · {m.groupsCount(item.optionGroups.length)}</span> : null}
                </p>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-[var(--ui-accent)]"
                  aria-label={m.soldOutOf(item.name)}
                  checked={item.soldOut}
                  disabled={!canToggle || soldOut.isPending}
                  onChange={(e) => soldOut.mutate({ id: item.id, soldOut: e.target.checked })}
                />
                {m.soldOut}
              </label>
              <Button variant="outline" size="sm" onClick={() => props.onEditItem(item.id)} aria-label={`${canEdit ? m.editItem : t.cfg.common.open}: ${item.name}`}>
                {canEdit ? t.cfg.common.edit : t.cfg.common.open}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- categoría ----------

function CategoryForm({ category, ask, onDone }: { category: Category | null; ask: (a: Ask) => void; onDone: () => void }) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const [name, setName] = useState(category?.name ?? "");
  const [nameEn, setNameEn] = useState(category?.nameEn ?? "");
  const [order, setOrder] = useState(String(category?.sortOrder ?? 0));
  const [active, setActive] = useState(category?.isActive ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useSave({
    mutation: (body: object) =>
      category ? write<Category>("PATCH", `/api/merchant/menu/categories/${category.id}`, body) : write<Category>("POST", "/api/merchant/menu/categories", body),
    invalidates: [menuQuery.queryKey],
    successText: category ? undefined : m.created,
  });
  const remove = useSave({
    mutation: () => write("DELETE", `/api/merchant/menu/categories/${category!.id}`),
    invalidates: [menuQuery.queryKey],
    successText: m.deleted,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = m.nameRequired;
    else if (name.trim().length > 80) next.name = m.tooLong(80);
    if (nameEn.trim().length > 80) next.nameEn = m.tooLong(80);
    if (!validSort(order)) next.order = m.orderInvalid;
    setErrors(next);
    if (Object.keys(next).length) return;
    save.mutate({ name: name.trim(), nameEn: nameEn.trim() || null, sortOrder: Number(order), isActive: active }, { onSuccess: onDone });
  };

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={!canEdit} className="flex flex-col gap-5">
        <Field id="cat-name" label={m.name} error={errors.name}>
          <Input id="cat-name" value={name} aria-invalid={!!errors.name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field id="cat-name-en" label={m.nameEn} error={errors.nameEn}>
          <Input id="cat-name-en" value={nameEn} aria-invalid={!!errors.nameEn} onChange={(e) => setNameEn(e.target.value)} />
        </Field>
        <Field id="cat-order" label={m.order} hint={m.orderHint} error={errors.order}>
          <Input id="cat-order" inputMode="numeric" className="sm:w-32" value={order} aria-invalid={!!errors.order} onChange={(e) => setOrder(e.target.value)} />
        </Field>
        <SwitchField id="cat-active" label={m.active} hint={m.activeHint} checked={active} onCheckedChange={setActive} disabled={!canEdit} />
        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {t.cfg.common.save}
            </Button>
            <Button type="button" variant="outline" onClick={onDone}>
              {t.common.cancel}
            </Button>
            {category ? (
              <Button
                type="button"
                variant="ghost"
                className="ml-auto text-danger"
                onClick={() =>
                  ask({ title: m.deleteCategoryTitle(category.name), description: m.deleteCategoryBody, run: () => remove.mutate(undefined, { onSuccess: onDone }) })
                }
              >
                {m.deleteCategory}
              </Button>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}

// ---------- producto ----------

function ItemPanel(props: {
  tree: MenuTree;
  itemId: string | null;
  categoryId?: string;
  currency: CurrencyCode;
  ask: (a: Ask) => void;
  onCreated: (id: string) => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const found = props.itemId ? props.tree.categories.flatMap((c) => c.items).find((i) => i.id === props.itemId) : undefined;
  if (props.itemId && !found) return <p className="text-muted">{t.cfg.errors.not_found}</p>;
  return (
    <div className="flex flex-col gap-8">
      <ItemForm {...props} item={found ?? null} />
      {found ? (
        <GroupsSection item={found} currency={props.currency} ask={props.ask} />
      ) : (
        <p className="text-sm text-muted">{m.groupsAfterSave}</p>
      )}
    </div>
  );
}

function ItemForm({
  tree,
  item,
  categoryId,
  currency,
  ask,
  onCreated,
  onDone,
}: {
  tree: MenuTree;
  item: MenuItem | null;
  categoryId?: string;
  currency: CurrencyCode;
  ask: (a: Ask) => void;
  onCreated: (id: string) => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const [category, setCategory] = useState(item?.categoryId ?? categoryId ?? tree.categories[0]?.id ?? "");
  const [name, setName] = useState(item?.name ?? "");
  const [nameEn, setNameEn] = useState(item?.nameEn ?? "");
  const [description, setDescription] = useState(item?.description ?? "");
  const [descriptionEn, setDescriptionEn] = useState(item?.descriptionEn ?? "");
  const [price, setPrice] = useState(formatMoneyInput(item?.price ?? null, currency));
  const [order, setOrder] = useState(String(item?.sortOrder ?? 0));
  const [active, setActive] = useState(item?.isActive ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useSave({
    mutation: (body: object) =>
      item ? write<MenuItem>("PATCH", `/api/merchant/menu/items/${item.id}`, body) : write<MenuItem>("POST", "/api/merchant/menu/items", body),
    invalidates: [menuQuery.queryKey],
    successText: item ? undefined : m.created,
  });
  const remove = useSave({
    mutation: () => write("DELETE", `/api/merchant/menu/items/${item!.id}`),
    invalidates: [menuQuery.queryKey],
    successText: m.deleted,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = m.nameRequired;
    else if (name.trim().length > 120) next.name = m.tooLong(120);
    if (nameEn.trim().length > 120) next.nameEn = m.tooLong(120);
    if (description.trim().length > 500) next.description = m.tooLong(500);
    if (descriptionEn.trim().length > 500) next.descriptionEn = m.tooLong(500);
    const p = parseMoney(price, currency);
    if (p === null) next.price = m.priceRequired;
    else if (p === undefined) next.price = m.priceInvalid(PRICE_EXAMPLE[currency]);
    else if (p > MAX_MENU_PRICE) next.price = m.priceTooHigh(formatMoney(MAX_MENU_PRICE, currency));
    if (!validSort(order)) next.order = m.orderInvalid;
    setErrors(next);
    if (Object.keys(next).length) return;
    save.mutate(
      {
        categoryId: category,
        name: name.trim(),
        nameEn: nameEn.trim() || null,
        description: description.trim() || null,
        descriptionEn: descriptionEn.trim() || null,
        price: p,
        isActive: active,
        sortOrder: Number(order),
      },
      { onSuccess: (r) => (item ? onDone() : onCreated(r.id)) },
    );
  };

  return (
    <form onSubmit={submit} noValidate aria-label={item ? `${m.editItem}: ${item.name}` : m.newItem}>
      <fieldset disabled={!canEdit} className="flex flex-col gap-5">
        <Field id="item-category" label={m.category}>
          <Select id="item-category" value={category} onChange={(e) => setCategory(e.target.value)}>
            {tree.categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="item-name" label={m.name} error={errors.name}>
          <Input id="item-name" value={name} aria-invalid={!!errors.name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field id="item-name-en" label={m.nameEn} error={errors.nameEn}>
          <Input id="item-name-en" value={nameEn} aria-invalid={!!errors.nameEn} onChange={(e) => setNameEn(e.target.value)} />
        </Field>
        <Field id="item-description" label={m.description} error={errors.description}>
          <Textarea id="item-description" value={description} aria-invalid={!!errors.description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field id="item-description-en" label={m.descriptionEn} error={errors.descriptionEn}>
          <Textarea id="item-description-en" value={descriptionEn} aria-invalid={!!errors.descriptionEn} onChange={(e) => setDescriptionEn(e.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="item-price" label={m.price} error={errors.price}>
            <Input id="item-price" inputMode="decimal" value={price} aria-invalid={!!errors.price} onChange={(e) => setPrice(e.target.value)} />
          </Field>
          <Field id="item-order" label={m.order} hint={m.orderHint} error={errors.order}>
            <Input id="item-order" inputMode="numeric" value={order} aria-invalid={!!errors.order} onChange={(e) => setOrder(e.target.value)} />
          </Field>
        </div>
        <SwitchField id="item-active" label={m.active} hint={m.activeHint} checked={active} onCheckedChange={setActive} disabled={!canEdit} />
        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="brand" disabled={save.isPending}>
              {t.cfg.common.save}
            </Button>
            <Button type="button" variant="outline" onClick={onDone}>
              {t.common.cancel}
            </Button>
            {item ? (
              <Button
                type="button"
                variant="ghost"
                className="ml-auto text-danger"
                onClick={() => ask({ title: m.deleteItemTitle(item.name), description: m.deleteItemBody, run: () => remove.mutate(undefined, { onSuccess: onDone }) })}
              >
                {m.deleteItem}
              </Button>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}

// ---------- grupos de opciones y opciones ----------

function GroupsSection({ item, currency, ask }: { item: MenuItem; currency: CurrencyCode; ask: (a: Ask) => void }) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const [adding, setAdding] = useState(false);
  return (
    <section aria-labelledby="groups-title" className="flex flex-col gap-4 border-t border-line pt-6">
      <div>
        <h3 id="groups-title" className="text-lg font-semibold">
          {m.groups}
        </h3>
        <p className="text-sm text-muted">{m.groupsHint}</p>
      </div>
      {item.optionGroups.map((g) => (
        <GroupEditor key={g.id} itemId={item.id} group={g} currency={currency} ask={ask} />
      ))}
      {canEdit ? (
        adding ? (
          <GroupEditor itemId={item.id} group={null} currency={currency} ask={ask} onDone={() => setAdding(false)} />
        ) : (
          <Button variant="outline" size="sm" className="self-start" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {m.addGroup}
          </Button>
        )
      ) : null}
    </section>
  );
}

function GroupEditor({
  itemId,
  group,
  currency,
  ask,
  onDone,
}: {
  itemId: string;
  group: MenuOptionGroup | null;
  currency: CurrencyCode;
  ask: (a: Ask) => void;
  onDone?: () => void;
}) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const gid = group?.id ?? "new";
  const [name, setName] = useState(group?.name ?? "");
  const [nameEn, setNameEn] = useState(group?.nameEn ?? "");
  const [min, setMin] = useState(String(group?.minSelect ?? 0));
  const [max, setMax] = useState(String(group?.maxSelect ?? 1));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [addingOption, setAddingOption] = useState(false);

  const save = useSave({
    mutation: (body: object) =>
      group
        ? write<MenuOptionGroup>("PATCH", `/api/merchant/menu/option-groups/${group.id}`, body)
        : write<MenuOptionGroup>("POST", `/api/merchant/menu/items/${itemId}/option-groups`, body),
    invalidates: [menuQuery.queryKey],
    successText: m.groupSaved,
  });
  const remove = useSave({
    mutation: () => write("DELETE", `/api/merchant/menu/option-groups/${group!.id}`),
    invalidates: [menuQuery.queryKey],
    successText: m.deleted,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = m.nameRequired;
    else if (name.trim().length > 80) next.name = m.tooLong(80);
    if (nameEn.trim().length > 80) next.nameEn = m.tooLong(80);
    const lo = /^\d+$/.test(min.trim()) ? Number(min) : NaN;
    const hi = /^\d+$/.test(max.trim()) ? Number(max) : NaN;
    if (!(lo >= 0 && lo <= 20) || !(hi >= 1 && hi <= 20)) next.min = m.selectInvalid;
    else if (hi < lo) next.max = m.selectOrder;
    setErrors(next);
    if (Object.keys(next).length) return;
    save.mutate({ name: name.trim(), nameEn: nameEn.trim() || null, minSelect: lo, maxSelect: hi }, { onSuccess: () => onDone?.() });
  };

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-line p-4">
      <form onSubmit={submit} noValidate aria-label={`${m.group}: ${group?.name ?? m.newGroup}`}>
        <fieldset disabled={!canEdit} className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`g-${gid}-name`} label={m.groupName} error={errors.name}>
              <Input id={`g-${gid}-name`} value={name} aria-invalid={!!errors.name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field id={`g-${gid}-name-en`} label={m.groupNameEn} error={errors.nameEn}>
              <Input id={`g-${gid}-name-en`} value={nameEn} aria-invalid={!!errors.nameEn} onChange={(e) => setNameEn(e.target.value)} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`g-${gid}-min`} label={m.minSelect} hint={m.minHint} error={errors.min}>
              <Input id={`g-${gid}-min`} inputMode="numeric" value={min} aria-invalid={!!errors.min} onChange={(e) => setMin(e.target.value)} />
            </Field>
            <Field id={`g-${gid}-max`} label={m.maxSelect} error={errors.max}>
              <Input id={`g-${gid}-max`} inputMode="numeric" value={max} aria-invalid={!!errors.max} onChange={(e) => setMax(e.target.value)} />
            </Field>
          </div>
          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="brand" size="sm" disabled={save.isPending}>
                {m.saveGroup}
              </Button>
              {!group ? (
                <Button type="button" variant="outline" size="sm" onClick={onDone}>
                  {t.common.cancel}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-danger"
                  onClick={() => ask({ title: m.deleteGroupTitle(group.name), description: m.deleteGroupBody, run: () => remove.mutate(undefined) })}
                >
                  {m.delete}
                </Button>
              )}
            </div>
          ) : null}
        </fieldset>
      </form>
      {group ? (
        <div className="flex flex-col gap-3 border-t border-line pt-3">
          <h4 className="text-sm font-semibold">
            {m.options} <span className="font-normal text-muted">({m.selectRange(group.minSelect, group.maxSelect)})</span>
          </h4>
          {group.options.length === 0 && !addingOption ? <p className="text-sm text-muted">{m.noOptions}</p> : null}
          {group.options.map((o) => (
            <OptionRow key={o.id} groupId={group.id} option={o} currency={currency} ask={ask} />
          ))}
          {canEdit ? (
            addingOption ? (
              <OptionRow groupId={group.id} option={null} currency={currency} ask={ask} onDone={() => setAddingOption(false)} />
            ) : (
              <Button variant="outline" size="sm" className="self-start" onClick={() => setAddingOption(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                {m.addOption}
              </Button>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function OptionRow({
  groupId,
  option,
  currency,
  ask,
  onDone,
}: {
  groupId: string;
  option: MenuOption | null;
  currency: CurrencyCode;
  ask: (a: Ask) => void;
  onDone?: () => void;
}) {
  const { t } = useI18n();
  const m = t.orders.menu;
  const canEdit = useCanEdit();
  const oid = option?.id ?? `new-${groupId}`;
  const [name, setName] = useState(option?.name ?? "");
  const [nameEn, setNameEn] = useState(option?.nameEn ?? "");
  const [delta, setDelta] = useState(option && option.priceDelta ? formatMoneyInput(option.priceDelta, currency) : "");
  const [active, setActive] = useState(option?.isActive ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useSave({
    mutation: (body: object) =>
      option
        ? write<MenuOption>("PATCH", `/api/merchant/menu/options/${option.id}`, body)
        : write<MenuOption>("POST", `/api/merchant/menu/option-groups/${groupId}/options`, body),
    invalidates: [menuQuery.queryKey],
    successText: option ? undefined : m.created,
  });
  const remove = useSave({
    mutation: () => write("DELETE", `/api/merchant/menu/options/${option!.id}`),
    invalidates: [menuQuery.queryKey],
    successText: m.deleted,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = m.nameRequired;
    else if (name.trim().length > 80) next.name = m.tooLong(80);
    if (nameEn.trim().length > 80) next.nameEn = m.tooLong(80);
    const d = parseMoney(delta, currency);
    if (d === undefined) next.delta = m.priceInvalid(PRICE_EXAMPLE[currency]);
    else if (d !== null && d > MAX_MENU_PRICE) next.delta = m.priceTooHigh(formatMoney(MAX_MENU_PRICE, currency));
    setErrors(next);
    if (Object.keys(next).length) return;
    save.mutate(
      { name: name.trim(), nameEn: nameEn.trim() || null, priceDelta: d ?? 0, isActive: active },
      { onSuccess: () => onDone?.() },
    );
  };

  return (
    <form onSubmit={submit} noValidate aria-label={`${m.option}: ${option?.name ?? m.addOption}`} className="rounded-lg bg-bg p-3">
      <fieldset disabled={!canEdit} className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`o-${oid}-name`} label={m.optionName} error={errors.name}>
            <Input id={`o-${oid}-name`} value={name} aria-invalid={!!errors.name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field id={`o-${oid}-name-en`} label={m.optionNameEn} error={errors.nameEn}>
            <Input id={`o-${oid}-name-en`} value={nameEn} aria-invalid={!!errors.nameEn} onChange={(e) => setNameEn(e.target.value)} />
          </Field>
        </div>
        <div className="flex flex-wrap items-end gap-4">
          <Field id={`o-${oid}-delta`} label={m.priceDelta} hint={m.priceDeltaHint} error={errors.delta} className="w-40">
            <Input id={`o-${oid}-delta`} inputMode="decimal" value={delta} aria-invalid={!!errors.delta} onChange={(e) => setDelta(e.target.value)} />
          </Field>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" className="accent-[var(--ui-accent)]" checked={active} onChange={(e) => setActive(e.target.checked)} />
            {m.active}
          </label>
        </div>
        {canEdit ? (
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="brand" size="sm" disabled={save.isPending}>
              {m.saveOption}
            </Button>
            {!option ? (
              <Button type="button" variant="outline" size="sm" onClick={onDone}>
                {t.common.cancel}
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="ml-auto text-danger"
                onClick={() => ask({ title: m.deleteOptionTitle(option.name), description: m.deleteOptionBody, run: () => remove.mutate(undefined) })}
              >
                {m.delete}
              </Button>
            )}
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}
