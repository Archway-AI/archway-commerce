-- 0524 (MQ7B4): the back-fill of cm__fulfillment_order_lines for databases that already hold orders, moved out of 0522 so it runs in a
-- transaction of its own. It takes ACCESS SHARE on the tables it reads and ROW EXCLUSIVE on the one it writes: checkout, fulfilment and edits go on.
-- Set-based: what each order line shipped is summed once, in one pass over cm__fulfillment_lines, not once per order line.
--
-- Shipped units go to the fulfilment order that shipped them, what is left to the order's oldest fulfilment order. Orders without one are given
-- theirs the next time something touches them. Why the oldest, and not "where the stock is held": before 0522 a fulfilment order was made at the
-- location a fulfilment was created from (or the default), so the remainder has no location of its own to be matched to, and the stock ledger is
-- not read here. Nothing in the ledger depends on the choice: shipping takes stock from where the order holds it (the fulfilment order's location
-- first), and cancel, edit and move release or transfer what the ledger holds, never what an assignment says. The only effect is which fulfilment
-- order's card and packing slip lists the units until a person moves them. src/fulfillment/orders.test.ts proves the ledger stays whole.
-- Idempotent: a row that is already there is kept (ON CONFLICT DO NOTHING).
-- MQ7B6: a statement that cannot get its table lock in 5 seconds gives up (the runner's default is 30s) and the file can be run again.
SET LOCAL lock_timeout = '5s';
INSERT INTO base.cm__fulfillment_order_lines (org_id, fulfillment_order_id, order_id, order_line_id, quantity)
WITH shipped AS (
  SELECT fl.org_id, f.fulfillment_order_id, fl.order_id, fl.order_line_id, sum(fl.quantity) AS quantity
  FROM base.cm__fulfillment_lines fl
  JOIN base.cm__fulfillments f ON f.org_id = fl.org_id AND f.id = fl.fulfillment_id
  WHERE f.status IN ('pending','open','success')
  GROUP BY fl.org_id, f.fulfillment_order_id, fl.order_id, fl.order_line_id
), shipped_per_line AS (
  SELECT org_id, order_line_id, sum(quantity) AS quantity FROM shipped GROUP BY org_id, order_line_id
), first_fo AS (
  SELECT DISTINCT ON (org_id, order_id) org_id, order_id, id FROM base.cm__fulfillment_orders ORDER BY org_id, order_id, created_at, id
)
SELECT org_id, fulfillment_order_id, order_id, order_line_id, sum(quantity)::integer FROM (
  SELECT org_id, fulfillment_order_id, order_id, order_line_id, quantity FROM shipped WHERE fulfillment_order_id IS NOT NULL
  UNION ALL
  SELECT l.org_id, ff.id, l.order_id, l.id, greatest(0, coalesce(l.edited_quantity, l.quantity) - coalesce(sl.quantity, 0))
  FROM base.cm__order_lines l
  JOIN base.cm__orders o ON o.org_id = l.org_id AND o.id = l.order_id AND o.status <> 'cancelled'
  JOIN first_fo ff ON ff.org_id = l.org_id AND ff.order_id = l.order_id
  LEFT JOIN shipped_per_line sl ON sl.org_id = l.org_id AND sl.order_line_id = l.id
) x
GROUP BY org_id, fulfillment_order_id, order_id, order_line_id
HAVING sum(quantity) > 0
ON CONFLICT (org_id, fulfillment_order_id, order_line_id) DO NOTHING;
