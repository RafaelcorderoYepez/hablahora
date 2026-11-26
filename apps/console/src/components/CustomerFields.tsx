import { useQuery } from "@tanstack/react-query";
import { COUNTRIES, type CustomerSearchResult } from "@hablahora/contracts";
import { Button, Field, Input } from "@hablahora/ui";
import { useState } from "react";
import { useI18n } from "../i18n.js";
import { businessQuery, customersQuery } from "../queries.js";

export type CustomerChoice = CustomerSearchResult["items"][number];

/** Quién reserva: un cliente que ya existe (búsqueda) o uno nuevo con su contacto. */
export function useCustomerChoice() {
  const { t } = useI18n();
  const a = t.agenda;
  const [mode, setMode] = useState<"search" | "new">("search");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<CustomerChoice | null>(null);
  const [contact, setContact] = useState({ name: "", phone: "", email: "" });
  const found = useQuery(customersQuery(query.trim()));
  return {
    mode,
    setMode,
    query,
    setQuery,
    picked,
    setPicked,
    contact,
    setContact,
    found,
    /** errores por campo (vacío si está bien) */
    problems(): Record<string, string> {
      const next: Record<string, string> = {};
      if (mode === "search" && !picked) next.customer = a.pickCustomer;
      if (mode === "new") {
        if (!contact.name.trim()) next.name = a.nameRequired;
        if (!contact.phone.trim() && !contact.email.trim()) next.phone = a.contactRequired;
      }
      return next;
    },
    /** el cliente tal como lo recibe la API */
    body() {
      return mode === "search" && picked
        ? { id: picked.id }
        : { name: contact.name.trim(), phone: contact.phone.trim() || null, email: contact.email.trim() || null };
    },
  };
}

export type CustomerChoiceState = ReturnType<typeof useCustomerChoice>;

/** Buscar o crear al cliente de una reserva hecha por el equipo. */
export function CustomerFields({ choice, errors }: { choice: CustomerChoiceState; errors: Record<string, string> }) {
  const { t, locale } = useI18n();
  const a = t.agenda;
  const country = useQuery(businessQuery).data?.country;
  const phoneHint = country ? a.phoneHint.replace("{country}", COUNTRIES[country][locale]) : a.phoneHintGeneric;
  const { mode, setMode, query, setQuery, picked, setPicked, contact, setContact, found } = choice;
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-sm font-semibold">{a.customer}</legend>
      {mode === "search" ? (
        picked ? (
          <div className="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{picked.name ?? "—"}</span>
              <span className="block truncate text-sm text-muted">{[picked.phone, picked.email].filter(Boolean).join(" · ")}</span>
            </span>
            <Button variant="outline" size="sm" onClick={() => setPicked(null)}>
              {a.change}
            </Button>
          </div>
        ) : (
          <>
            <Field id="new-customer-search" label={a.searchCustomer} hint={a.searchHint} error={errors.customer}>
              <Input id="new-customer-search" type="search" autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)} />
            </Field>
            {query.trim().length >= 2 && found.data ? (
              found.data.items.length ? (
                <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
                  {found.data.items.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="w-full px-3 py-2 text-left hover:bg-bg focus-visible:outline-2 focus-visible:outline-accent"
                        onClick={() => setPicked(c)}
                      >
                        <span className="block font-semibold">{c.name ?? "—"}</span>
                        <span className="block truncate text-sm text-muted">{[c.phone, c.email].filter(Boolean).join(" · ")}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted">{a.noMatches}</p>
              )
            ) : null}
            <Button variant="outline" size="sm" className="self-start" onClick={() => setMode("new")}>
              {a.newCustomer}
            </Button>
          </>
        )
      ) : (
        <>
          <Field id="new-name" label={a.name} error={errors.name}>
            <Input id="new-name" autoComplete="off" value={contact.name} onChange={(e) => setContact({ ...contact, name: e.target.value })} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="new-phone" label={a.phone} hint={phoneHint} error={errors.phone}>
              <Input id="new-phone" type="tel" autoComplete="off" value={contact.phone} onChange={(e) => setContact({ ...contact, phone: e.target.value })} />
            </Field>
            <Field id="new-email" label={a.email}>
              <Input id="new-email" type="email" autoComplete="off" value={contact.email} onChange={(e) => setContact({ ...contact, email: e.target.value })} />
            </Field>
          </div>
          <Button variant="outline" size="sm" className="self-start" onClick={() => setMode("search")}>
            {a.existingCustomer}
          </Button>
        </>
      )}
    </fieldset>
  );
}
