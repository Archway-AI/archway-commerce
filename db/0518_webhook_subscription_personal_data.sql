-- 0530 (lane CORRECT4, rewritten in CORRECT5; not applied to any database yet, and not on m1/v1): whether a webhook subscription may be sent customers' personal data. Applied once, after 0514;
-- never edit it after it is applied. Additive: code that does not know the column neither reads nor writes it. Deploy order: run this file, then deploy.
--
--   * cm__webhook_subscriptions.personal_data   true when the key that made the subscription may read customers' personal data (a person, or an agent holding the customer_pii scope; an
--     app's subscription follows its read_customers scope). False: each delivery is sent with the personal fields emptied (src/governance/pii.ts redactWebhookPayload).
--
-- A subscription that already exists is set to false when an agent key without customer_pii made it or changed where it goes:
--   * the executed cm.webhook.subscribe by such a key: matched on the subscription's id when the request's recorded outcome names one (exact, and it holds after the address is moved; an
--     outcome that names another subscription, one since removed, says nothing about this one), and only when the outcome names none, on the topic AND the address as the server stores it (a mixed-case host, ":443", a "#fragment" and a missing "/" are all the same address, which is how checkCallbackUrl in
--     src/events/webhooks.ts reads it; the match is an approximation of that parser: dot segments, IDN hosts and encoded characters are not folded), so an owner's subscription on another
--     topic at the same address is left alone;
--   * the executed cm.webhook.update by such a key that sets callbackUrl or the filter (the update path reads no other address field), matched on the subscription it changed, whatever the address is now.
-- The bodies already stored for those subscriptions' deliveries are emptied, so a delivery that has not gone out, or is retried, is made again from the current rules.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__webhook_subscriptions
  ADD COLUMN IF NOT EXISTS personal_data boolean NOT NULL DEFAULT true;

-- The address as the server stores it (new URL(...).toString() with the fragment cleared): scheme and host in lower case, the scheme's own port dropped, "/" for an empty path.
CREATE OR REPLACE FUNCTION pg_temp.webhook_address(u text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN m IS NULL THEN btrim(u) ELSE
    lower(m[1]) || '://' ||
    regexp_replace(lower(m[2]), CASE WHEN lower(m[1]) = 'https' THEN ':443$' WHEN lower(m[1]) = 'http' THEN ':80$' ELSE '^$' END, '') ||
    CASE WHEN m[3] = '' THEN '/' WHEN left(m[3], 1) = '?' THEN '/' || m[3] ELSE m[3] END
  END
  FROM (SELECT regexp_match(split_part(btrim(u), '#', 1), '^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)(.*)$') AS m) x
$$;
-- A topic as an agent may have written it: "orders/create", "ORDERS_CREATE" and "Orders/Create" are one topic.
CREATE OR REPLACE FUNCTION pg_temp.webhook_topic(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT regexp_replace(lower(coalesce(t, '')), '[/_]', '', 'g') $$;

CREATE TEMP TABLE changed_subscriptions ON COMMIT DROP AS
SELECT DISTINCT s.org_id, s.id
FROM base.cm__webhook_subscriptions s
WHERE s.installation_id IS NULL AND (
  EXISTS (
    SELECT 1 FROM base.cm__gov_requests r JOIN base.cm__gov_keys k ON k.org_id = r.org_id AND k.id::text = r.requester_id
    WHERE r.org_id = s.org_id AND r.action = 'cm.webhook.subscribe' AND r.status = 'executed'
      AND k.kind = 'agent' AND NOT ('customer_pii' = ANY (k.scopes))
      AND CASE WHEN r.outcome #>> '{detail,body,webhookSubscription,uuid}' IS NOT NULL
        THEN r.outcome #>> '{detail,body,webhookSubscription,uuid}' = s.id::text
        ELSE pg_temp.webhook_topic(r.params #>> '{body,topic}') = pg_temp.webhook_topic(s.topic)
          AND pg_temp.webhook_address(coalesce(r.params #>> '{body,webhookSubscription,uri}', r.params #>> '{body,webhookSubscription,callbackUrl}', '')) = pg_temp.webhook_address(s.callback_url)
        END)
  OR EXISTS (
    SELECT 1 FROM base.cm__gov_requests r JOIN base.cm__gov_keys k ON k.org_id = r.org_id AND k.id::text = r.requester_id
    WHERE r.org_id = s.org_id AND r.action = 'cm.webhook.update' AND r.status = 'executed'
      AND k.kind = 'agent' AND NOT ('customer_pii' = ANY (k.scopes))
      AND r.params ->> 'id' = s.id::text
      AND (r.params #> '{body,webhookSubscription}') ?| array['callbackUrl', 'filter']));

UPDATE base.cm__webhook_subscriptions s SET personal_data = false
FROM changed_subscriptions c WHERE c.org_id = s.org_id AND c.id = s.id AND s.personal_data;

UPDATE base.cm__webhook_deliveries d SET body = NULL
FROM changed_subscriptions c WHERE c.org_id = d.org_id AND c.id = d.subscription_id AND d.body IS NOT NULL;
COMMIT;
