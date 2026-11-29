import { useQuery } from "@tanstack/react-query";
import type { CurrencyCode } from "@hablahora/contracts/browser";
import { businessQuery } from "./queries.js";

/** Moneda del negocio (CLP si todavía no carga: es la del mercado inicial). */
export function useCurrency(): CurrencyCode {
  return useQuery(businessQuery).data?.currency === "USD" ? "USD" : "CLP";
}
