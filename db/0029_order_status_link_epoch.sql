-- 0029: an expiry and a link epoch for emailed order-status links (L1). Applied once, after 0028; never edit it after it is applied. (Lane SF2 named it 0025.)
-- L1: an emailed order-status link carries an expiry and the order's link epoch in its signature. Raising the epoch (cm.order.revoke_status_links)
-- ends every link already sent for that one order. Additive; every existing order starts at 0.
BEGIN;
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS status_link_epoch integer NOT NULL DEFAULT 0 CHECK (status_link_epoch >= 0);
COMMIT;
