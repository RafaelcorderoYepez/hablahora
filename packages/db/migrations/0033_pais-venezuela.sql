-- Venezuela como país de un negocio (precios en dólares). El país decide también el proveedor de IA:
-- en los países donde Anthropic no ofrece Claude (CLAUDE_UNSUPPORTED_COUNTRIES, contracts) el agente usa otro modelo.
ALTER TABLE tenants DROP CONSTRAINT tenants_country_currency;
ALTER TABLE tenants ADD CONSTRAINT tenants_country_currency CHECK (
  (country = 'CL' AND currency = 'CLP') OR (country IN ('US', 'VE') AND currency = 'USD')
);
