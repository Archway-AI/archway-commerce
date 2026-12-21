-- 0587: a customer merge may move consent history to the kept customer (lane CUS). Applied once, after 0586; never edit it after it is applied.
-- Rows of cm__customer_consents stay immutable in every column except the owner (customer_id), as the store credit rows do.
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TRIGGER IF EXISTS cm__customer_consents_immutable ON base.cm__customer_consents;
CREATE TRIGGER cm__customer_consents_immutable BEFORE UPDATE ON base.cm__customer_consents
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','channel','state','source','consented_at','opt_in_level');
COMMIT;
