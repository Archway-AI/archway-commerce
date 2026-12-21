-- Add checkout form and post-purchase settings without changing existing shops' choices or versions.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__checkout_settings
  ADD COLUMN IF NOT EXISTS contact_method text NOT NULL DEFAULT 'EMAIL' CHECK (contact_method IN ('EMAIL', 'PHONE_OR_EMAIL')),
  ADD COLUMN IF NOT EXISTS full_name_requirement text NOT NULL DEFAULT 'FIRST_AND_LAST' CHECK (full_name_requirement IN ('FIRST_AND_LAST', 'LAST_ONLY')),
  ADD COLUMN IF NOT EXISTS company_field text NOT NULL DEFAULT 'DONT_INCLUDE' CHECK (company_field IN ('DONT_INCLUDE', 'OPTIONAL', 'REQUIRED')),
  ADD COLUMN IF NOT EXISTS address_line2_field text NOT NULL DEFAULT 'OPTIONAL' CHECK (address_line2_field IN ('DONT_INCLUDE', 'OPTIONAL', 'REQUIRED')),
  ADD COLUMN IF NOT EXISTS email_marketing_preselect_countries text[] NOT NULL DEFAULT '{}' CHECK (cardinality(email_marketing_preselect_countries) <= 256),
  ADD COLUMN IF NOT EXISTS email_marketing_label text NOT NULL DEFAULT 'Email me with news and offers' CHECK (length(email_marketing_label) BETWEEN 1 AND 280),
  ADD COLUMN IF NOT EXISTS sms_marketing_mode text NOT NULL DEFAULT 'DONT_SHOW' CHECK (sms_marketing_mode IN ('DONT_SHOW', 'CHECKOUT_ONLY')),
  ADD COLUMN IF NOT EXISTS sms_marketing_label text NOT NULL DEFAULT 'Text me with news and offers' CHECK (length(sms_marketing_label) BETWEEN 1 AND 280),
  ADD COLUMN IF NOT EXISTS tipping_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS order_actions jsonb NOT NULL DEFAULT '{"buyAgain":false,"return":false,"cancel":false}' CHECK (
    jsonb_typeof(order_actions) = 'object'
    AND order_actions ?& ARRAY['buyAgain','return','cancel']
    AND order_actions - ARRAY['buyAgain','return','cancel'] = '{}'::jsonb
    AND jsonb_typeof(order_actions->'buyAgain') = 'boolean'
    AND jsonb_typeof(order_actions->'return') = 'boolean'
    AND jsonb_typeof(order_actions->'cancel') = 'boolean'
  ),
  ADD COLUMN IF NOT EXISTS add_to_cart_limit_enabled boolean NOT NULL DEFAULT true;

COMMIT;
