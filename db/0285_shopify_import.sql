ALTER TABLE base.cm__products ADD COLUMN IF NOT EXISTS shopify_id text;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS shopify_id text;
-- Customer tags, note and tax_exempt come from db/0091 (lane GAP); lane IMP's copy of them was removed when MQ6 merged it.
ALTER TABLE base.cm__customers
  ADD COLUMN IF NOT EXISTS shopify_id text,
  ADD COLUMN IF NOT EXISTS sms_marketing_consent jsonb;
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS shopify_history jsonb;
ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS shopify_line_position integer;
CREATE UNIQUE INDEX IF NOT EXISTS cm__products_shopify_id ON base.cm__products (org_id, shopify_id) WHERE shopify_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__variants_shopify_id ON base.cm__variants (org_id, shopify_id) WHERE shopify_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__customers_shopify_id ON base.cm__customers (org_id, shopify_id) WHERE shopify_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS base.cm__shopify_import_records (
  org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
  kind text NOT NULL,
  source_id text NOT NULL,
  record_id uuid NOT NULL,
  PRIMARY KEY (org_id, kind, source_id)
);
