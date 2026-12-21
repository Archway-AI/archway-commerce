-- 0706 (0370 on lane FNH): Wasm function host compatible with Shopify Functions (first slice: Discount Function API).
-- Additive: creates base.cm__functions (stored Wasm module bytes, content hash, GraphQL input query, discount classes,
-- combination settings, and enabled state per shop) and base.cm__function_runs (execution logs matching Shopify's
-- function run logs). Existing code neither reads nor writes these tables. Deploy order: run this file, then deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__functions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9]+(?:[-_][a-z0-9]+)*$'),
  title text NOT NULL CHECK (title <> ''),
  api_type text NOT NULL CHECK (api_type IN ('discounts')),
  api_version text NOT NULL CHECK (api_version <> ''),
  target text NOT NULL CHECK (target IN ('cart.lines.discounts.generate.run')),
  export_name text NOT NULL DEFAULT '_start' CHECK (export_name <> ''),
  input_query text NOT NULL CHECK (octet_length(input_query) > 0 AND octet_length(input_query) <= 3000),
  wasm_bytes bytea NOT NULL CHECK (octet_length(wasm_bytes) > 0 AND octet_length(wasm_bytes) <= 262144),
  wasm_sha256 text NOT NULL CHECK (wasm_sha256 ~ '^[0-9a-f]{64}$'),
  wasm_size_bytes integer NOT NULL CHECK (wasm_size_bytes > 0 AND wasm_size_bytes <= 262144),
  discount_classes text[] NOT NULL DEFAULT '{PRODUCT}' CHECK (cardinality(discount_classes) > 0 AND discount_classes <@ ARRAY['PRODUCT', 'ORDER']::text[]),
  combines_with_product boolean NOT NULL DEFAULT false,
  combines_with_order boolean NOT NULL DEFAULT false,
  combines_with_shipping boolean NOT NULL DEFAULT false,
  configuration jsonb,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE INDEX IF NOT EXISTS cm__functions_enabled_ix ON base.cm__functions (org_id, target) WHERE enabled;

CREATE TABLE IF NOT EXISTS base.cm__function_runs (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  function_id uuid NOT NULL,
  target text NOT NULL,
  status text NOT NULL CHECK (status IN ('success', 'failure')),
  error_code text,
  error_message text,
  fuel_used bigint NOT NULL DEFAULT 0 CHECK (fuel_used >= 0),
  fuel_limit bigint NOT NULL CHECK (fuel_limit > 0),
  memory_bytes bigint NOT NULL DEFAULT 0 CHECK (memory_bytes >= 0),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  input_json jsonb,
  output_json jsonb,
  logs text NOT NULL DEFAULT '',
  cart_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, function_id) REFERENCES base.cm__functions (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__function_runs_fn_ix ON base.cm__function_runs (org_id, function_id, created_at DESC);

COMMIT;
