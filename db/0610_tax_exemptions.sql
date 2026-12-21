-- 0582: per-region tax exemptions on a customer (lane CUS, unit 4). Applied once, after 0581; never edit it after it is applied.
-- Shopify's TaxExemption values (CA_BC_RESELLER_EXEMPTION, US_TX_RESELLER_EXEMPTION, EU_REVERSE_CHARGE_EXEMPTION_RULE, ...). They are stored and shown;
-- the boolean cm__customers.tax_exempt (0091) stays the one flag checkout reads. docs/customers-admin.md says which exemptions the tax path honours.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__customers ADD COLUMN IF NOT EXISTS tax_exemptions text[] NOT NULL DEFAULT '{}';
COMMIT;
