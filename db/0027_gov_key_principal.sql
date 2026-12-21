-- 0027: a stable principal id for each person, shared by all their keys (H4). Applied once, after 0026; never edit it after it is applied. (Lane SF2 named it 0023.)
-- H4: a key is not a person. Each person has a stable principal id, shared by every key issued to them (a rotation overlap, a second device),
-- and an agent carries the principal of the person it acts for. Four-eyes approval compares principals, so two keys of one person are one person.
-- Existing person keys are their own principal; agents take their person's.
BEGIN;
ALTER TABLE base.cm__gov_keys ADD COLUMN IF NOT EXISTS principal_id uuid;
UPDATE base.cm__gov_keys SET principal_id = id WHERE kind = 'person' AND principal_id IS NULL;
UPDATE base.cm__gov_keys a SET principal_id = p.principal_id
  FROM base.cm__gov_keys p WHERE a.principal_id IS NULL AND a.kind = 'agent' AND p.org_id = a.org_id AND p.id = a.on_behalf_of;
ALTER TABLE base.cm__gov_keys ALTER COLUMN principal_id SET NOT NULL;
COMMIT;
