-- 0733: an order line says whether it sold a gift card (Shopify LineItem.isGiftCard). The reports leave a gift card line out of every sale
-- (src/reports/reports.ts giftCardLine); until now they knew one only through the line's product. An order imported from Shopify often has no
-- product to point at (the product was not imported, or its SKU is not unique), so its gift card lines counted as sales (oracle run 1, bug 2:
-- gift cards of 50.00 and 25.00 added 7500 to gross sales). The importer writes the flag where Shopify states it, true or false; NULL is a
-- line whose source did not say (a line sold here, a file without the field), and the reports judge it by its product, as before. A line Shopify
-- calls no gift card stays a sale when its SKU names a gift card product in this catalogue (Codex review IMPREV1 #6).
-- Additive: a nullable column with no default changes the catalogue only (no row is rewritten). Deploy order: run this file, then deploy;
-- the old code never names the column. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS is_gift_card boolean;
COMMIT;
