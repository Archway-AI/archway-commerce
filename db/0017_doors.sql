-- 0017: doors for apps and agents (sprint A11). Applied once, after 0016; never edit it after it is applied. Additive: code that does not know
-- these tables neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * cm__webhook_subscriptions: an app's subscription to one outbox topic (Shopify's webhookSubscription: topic, callback URL, format, field filter);
--   * cm__webhook_deliveries: one row per subscription and outbox row it matched, with the retry state (attempts, next attempt, delivered at).
--     A row is made for an outbox row created after the subscription, so a new subscription never replays history.
BEGIN;

CREATE TABLE IF NOT EXISTS base.cm__webhook_subscriptions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  topic text NOT NULL,
  callback_url text NOT NULL,
  format text NOT NULL DEFAULT 'JSON' CHECK (format = 'JSON'),
  include_fields text[] NOT NULL DEFAULT '{}',
  metafield_namespaces text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  -- Shopify refuses a second subscription of one topic to one address.
  UNIQUE (org_id, topic, callback_url),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE IF NOT EXISTS base.cm__webhook_deliveries (
  org_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  outbox_id uuid NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, subscription_id, outbox_id),
  FOREIGN KEY (org_id, subscription_id) REFERENCES base.cm__webhook_subscriptions (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__webhook_deliveries_due_ix ON base.cm__webhook_deliveries (next_attempt_at) WHERE delivered_at IS NULL;

COMMIT;
