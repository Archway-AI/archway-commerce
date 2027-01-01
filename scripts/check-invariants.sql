-- Money and stock invariants of the commerce tables. One read-only SELECT: it returns one row per violation,
-- so an empty result means the database is healthy. Run it on any database that has db/*.sql loaded:
--   psql "$DATABASE_URL" -f scripts/check-invariants.sql        (or: node scripts/check-invariants.ts)
-- src/checkout/invariants.ts runs the same text from the pressure suite, after every scenario.
--
-- Columns: invariant (the rule that broke), ref (the row: order number, variant, cart or code), detail (the numbers).

-- ORDERS: money adds up ----------------------------------------------------------------------------------------------
with tender as (
  select org_id, order_id,
    sum(amount_minor) filter (where kind <> 'capture') as non_stripe_paid,
    sum(amount_minor) filter (where kind = 'capture') as provider_captured
  from base.cm__payment_transactions
  where status = 'succeeded' and (
    (provider in ('gift_card', 'store_credit') and kind = 'sale') or (provider = 'manual' and kind = 'manual')
    or (kind = 'capture' and provider not in ('gift_card', 'store_credit') and edit_allocations is null and provider_event_id not like 'exchange:%')
  )
  group by org_id, order_id
), cancelled_by_refund as (
  select rl.org_id, rl.order_line_id, sum(rl.quantity) as reserved_or_applied,
    coalesce(sum(rl.quantity) filter (where r.status <> 'pending'), 0) as applied
  from base.cm__refund_lines rl join base.cm__refunds r on (r.org_id, r.id) = (rl.org_id, rl.refund_id)
  left join base.cm__refund_plans p on (p.org_id, p.request_id) = (rl.org_id, rl.refund_id)
  where rl.restock_type = 'CANCEL' and (r.status <> 'failed' or p.restocked)
  group by rl.org_id, rl.order_line_id
), deferred_balance as (
  -- A pre-order's balance (db/0895): what checkout left to its schedules (scheduled, whatever became of them since), what they still have to collect
  -- (open), what they collected (paid), and what they never will or have not yet (uncollected: open, or closed by a cancel).
  select org_id, order_id, coalesce(sum(amount_minor), 0) as scheduled,
    coalesce(sum(amount_minor) filter (where status in ('pending', 'overdue')), 0) as open,
    coalesce(sum(amount_minor) filter (where status = 'paid'), 0) as paid,
    coalesce(sum(amount_minor) filter (where status <> 'paid'), 0) as uncollected
  from base.cm__order_payment_schedules group by org_id, order_id
), edit_paid as (
  -- What the customer paid for order edits (a payment link, or marked as paid): money beyond the placed order, recorded as sales on the order.
  select org_id, order_id, sum(paid_minor) as paid
  from base.cm__order_edits group by org_id, order_id
), edit_absorbed_live as (
  -- orders/paid-units.ts liveEdits: the units cuts took off each line that refunds by line had already paid back, counted while the refund line they stood on is live (not failed),
  -- and never beyond its quantity. The cut records the refund; no count outlives it.
  select x.org_id, x.order_id, x.edit_id, x.line_id, least(x.units, rl.quantity) as units, x.unit_minor
  from (
    select e.org_id, e.order_id, e.id as edit_id, (c ->> 'lineId')::uuid as line_id, (a ->> 'refundId')::uuid as refund_id,
      sum((a ->> 'units')::int) as units, max((a ->> 'unitMinor')::bigint) as unit_minor
    from base.cm__order_edits e cross join lateral jsonb_array_elements(e.changes) c cross join lateral jsonb_array_elements(c -> 'absorbed') a
    where c ? 'absorbed'
    group by e.org_id, e.order_id, e.id, (c ->> 'lineId')::uuid, (a ->> 'refundId')::uuid
  ) x
  join base.cm__refund_lines rl on rl.org_id = x.org_id and rl.refund_id = x.refund_id and rl.order_line_id = x.line_id
  join base.cm__refunds f on f.org_id = rl.org_id and f.id = rl.refund_id and f.status in ('succeeded', 'pending')
), edit_absorbed as (
  select org_id, line_id, sum(units) as units from edit_absorbed_live group by org_id, line_id
), edit_absorbed_value as (
  select org_id, edit_id, sum(units * unit_minor) as value from edit_absorbed_live group by org_id, edit_id
), edit_owed as (
  -- What the order's edits left owed: their price differences (a cut's credit for units a refund had already paid back is no credit) less what they were paid and what a manual payment took.
  select o.org_id, o.id as order_id, sum(e.price_difference_minor + coalesce(ab.value, 0) - e.paid_minor) - o.manual_paid_edit_minor as owed
  from base.cm__orders o join base.cm__order_edits e on e.org_id = o.org_id and e.order_id = o.id
  left join edit_absorbed_value ab on ab.org_id = e.org_id and ab.edit_id = e.id
  group by o.org_id, o.id, o.manual_paid_edit_minor having sum(e.price_difference_minor + coalesce(ab.value, 0) - e.paid_minor) - o.manual_paid_edit_minor > 0
), edit_raise as (
  select e.org_id, e.order_id, e.id as edit_id, e.paid_minor, sum((c ->> 'unitPriceMinor')::bigint * ((c ->> 'toQuantity')::int - (c ->> 'fromQuantity')::int)) as gross
  from base.cm__order_edits e cross join lateral jsonb_array_elements(e.changes) c
  where (c ->> 'toQuantity')::int > (c ->> 'fromQuantity')::int group by e.org_id, e.order_id, e.id, e.paid_minor
), edit_cover as (
  -- The raises still owed: while the order owes anything, the raises of every edit that did not pay for its own (the same rule as orders/paid-units.ts owedUnitsOf).
  select r.org_id, r.order_id, r.edit_id
  from edit_raise r join edit_owed w on w.org_id = r.org_id and w.order_id = r.order_id
  where r.gross > r.paid_minor
), paid_line_refunded as (
  -- Per line, the units refunded by line that have not failed (read from the refund rows alone).
  select rl.org_id, rl.order_line_id as line_id, sum(rl.quantity) as units
  from base.cm__refund_lines rl join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where r.status in ('succeeded', 'pending') group by rl.org_id, rl.order_line_id
), paid_line_returned as (
  select t.org_id, t.order_line_id as line_id, sum(t.quantity) as units
  from base.cm__return_lines t join base.cm__returns r on r.org_id = t.org_id and r.id = t.return_id
  where r.status not in ('declined', 'canceled') group by t.org_id, t.order_line_id
), paid_line_cut as (
  select e.org_id, (c ->> 'lineId')::uuid as line_id, sum(greatest((c ->> 'fromQuantity')::int - (c ->> 'toQuantity')::int, 0)) as units
  from base.cm__order_edits e cross join lateral jsonb_array_elements(e.changes) c group by e.org_id, (c ->> 'lineId')::uuid
), paid_order_refunded as (
  select org_id, order_id, sum(amount_minor) as goods
  from base.cm__refunds where status in ('succeeded', 'pending') group by org_id, order_id
), owed_line as (
  select e.org_id, (c ->> 'lineId')::uuid as line_id, sum((c ->> 'toQuantity')::int - (c ->> 'fromQuantity')::int) as units
  from edit_cover k join base.cm__order_edits e on e.org_id = k.org_id and e.id = k.edit_id
  cross join lateral jsonb_array_elements(e.changes) c
  where (c ->> 'toQuantity')::int > (c ->> 'fromQuantity')::int group by e.org_id, (c ->> 'lineId')::uuid
), return_refunds as (
  -- A return's own refund: the refund rows of a governed cm.payment.refund request that names a return (params.returnId). Nothing on the refund row says so
  -- (the link lives only in the request's JSON), so the rows are found from the request, the three ways orders/refund.ts writes them: the first Stripe leg has the
  -- request's id, a gift card or replacement card row has a transaction whose provider_event_id is the request's id, and a later Stripe leg is named in the plan's answer.
  select q.org_id, r.id as refund_id, (q.params ->> 'returnId') as return_id
  from base.cm__gov_requests q
  join base.cm__refunds r on r.org_id = q.org_id and r.id = q.id
  where q.action = 'cm.payment.refund' and q.params ? 'returnId'
  union
  select q.org_id, r.id, (q.params ->> 'returnId')
  from base.cm__gov_requests q
  join base.cm__payment_transactions pt on pt.org_id = q.org_id and pt.provider_event_id = q.id::text and pt.kind = 'refund'
  join base.cm__refunds r on r.org_id = pt.org_id and r.gift_transaction_id = pt.id
  where q.action = 'cm.payment.refund' and q.params ? 'returnId'
  union
  select q.org_id, (leg ->> 'refundId')::uuid, (q.params ->> 'returnId')
  from base.cm__gov_requests q
  join base.cm__refund_plans p on p.org_id = q.org_id and p.request_id = q.id
  cross join lateral jsonb_array_elements(case when jsonb_typeof(p.result -> 'allocation') = 'array' then p.result -> 'allocation' else '[]'::jsonb end) leg
  where q.action = 'cm.payment.refund' and q.params ? 'returnId' and leg ->> 'refundId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
), return_paid as (
  -- What a return's refund rows took back, in minor units: the rows that are succeeded or pending only (a failed row gave its money back to the order, as
  -- refunds_not_above_captured counts it). A return whose refund failed, or was not asked, has paid for nothing.
  select x.org_id, x.return_id, sum(f.amount_minor) as paid
  from (select distinct org_id, refund_id, return_id from return_refunds) x
  join base.cm__refunds f on f.org_id = x.org_id and f.id = x.refund_id and f.status in ('succeeded', 'pending')
  group by x.org_id, x.return_id
)
select 'checkout_total_adds_up' as invariant, 'checkout ' || c.id as ref,
  format('total %s <> subtotal %s - discount %s + shipping %s + tax %s + duty %s + import tax %s + customs fee %s + tip %s', c.total_minor, c.subtotal_minor, c.discount_minor,
    coalesce(c.shipping_minor, 0), coalesce(c.tax_minor, 0), c.duty_minor, c.import_tax_minor, c.customs_fee_minor, c.tip_minor) as detail
from base.cm__checkouts c
where c.total_minor is not null and c.total_minor <> c.subtotal_minor - c.discount_minor + coalesce(c.shipping_minor, 0) + coalesce(c.tax_minor, 0)
  + c.duty_minor + c.import_tax_minor + c.customs_fee_minor + c.tip_minor

union all
select 'order_total_adds_up' as invariant, '#' || o.number as ref,
  format('total %s <> subtotal %s - discount %s + shipping %s + tax %s + duty %s + import tax %s + customs fee %s + tip %s', o.total_minor, o.subtotal_minor, o.discount_minor,
    o.shipping_minor, o.tax_minor, o.duty_minor, o.import_tax_minor, o.customs_fee_minor, o.tip_minor) as detail
from base.cm__orders o
where o.total_minor <> o.subtotal_minor - o.discount_minor + o.shipping_minor + o.tax_minor + o.duty_minor + o.import_tax_minor + o.customs_fee_minor + o.tip_minor

union all
-- SPLIT SHIPPING (db/0893): an order's shipping lines add up to its shipping and its shipping tax, and a fulfilment order ships a shipment of its own order.
select 'order_shipping_lines_add_up', '#' || o.number,
  format('shipping %s <> shipping lines %s, or shipping tax %s <> shipping lines tax %s', o.shipping_minor, sl.price, coalesce(o.shipping_tax_minor, 0), sl.tax)
from base.cm__orders o
join (select org_id, order_id, sum(price_minor) as price, sum(tax_minor) as tax from base.cm__order_shipping_lines group by org_id, order_id) sl
  on (sl.org_id, sl.order_id) = (o.org_id, o.id)
where sl.price <> o.shipping_minor or (o.shipping_tax_minor is not null and o.shipping_tax_minor >= 0 and sl.tax <> o.shipping_tax_minor)

union all
select 'fulfillment_order_ships_own_shipment', '#' || o.number,
  format('fulfilment order %s is bound to shipping line %s of another order or group', f.id, f.shipping_line_id)
from base.cm__fulfillment_orders f
join base.cm__orders o on (o.org_id, o.id) = (f.org_id, f.order_id)
join base.cm__order_shipping_lines sl on (sl.org_id, sl.id) = (f.org_id, f.shipping_line_id)
where sl.order_id <> f.order_id or (f.shipment_group_key is not null and sl.group_key <> f.shipment_group_key)

union all
select 'order_taxes_included_from_checkout', '#' || o.number,
  format('order taxes_included %s differs from checkout %s (%s)', o.taxes_included, c.id, c.taxes_included)
from base.cm__orders o
join base.cm__checkouts c on (c.org_id, c.id) = (o.org_id, o.checkout_id)
where o.checkout_id is not null and o.taxes_included is distinct from c.taxes_included

union all
select 'order_included_tax_within_gross', '#' || o.number,
  case when o.shipping_minor < 0 then 'shipping tax exceeds gross shipping' else 'included line tax exceeds gross merchandise' end
from base.cm__orders o
where o.taxes_included and (o.shipping_minor < 0 or exists (
  select 1 from base.cm__order_lines l
  where (l.org_id, l.order_id) = (o.org_id, o.id)
    and (l.discount_minor::numeric + l.edit_discount_minor) > l.unit_price_minor::numeric * l.quantity
))

union all
select 'order_lines_add_up', '#' || o.number,
  format('subtotal %s / discount %s but the lines sum to %s / %s', o.subtotal_minor, o.discount_minor, l.gross, l.discount)
from base.cm__orders o
cross join lateral (
  -- The order as placed: a line an order edit or exchange return added is not part of it; the edit or return records its price difference.
  select coalesce(sum(ol.unit_price_minor * ol.quantity), 0) as gross, coalesce(sum(ol.discount_minor), 0) as discount
  from base.cm__order_lines ol where ol.org_id = o.org_id and ol.order_id = o.id and ol.added_by_edit_id is null and ol.added_by_return_id is null
) l
where o.subtotal_minor <> l.gross or o.discount_minor <> l.discount

union all
select 'order_discounts_add_up', '#' || o.number,
  format('discount %s but the discount rows sum to %s', o.discount_minor, d.total)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(od.amount_minor), 0) as total from base.cm__order_discounts od where od.org_id = o.org_id and od.order_id = o.id
) d
where o.discount_minor <> d.total

union all
-- An order that differs from Stripe must say so (attention_reason); silence is the failure.
select 'order_matches_stripe_or_is_flagged', '#' || o.number,
  format('stripe charged %s, order total %s, no attention reason', o.stripe_amount_total_minor, o.total_minor)
from base.cm__orders o
join base.cm__checkouts c on c.org_id=o.org_id and c.id=o.checkout_id
left join deferred_balance db on db.org_id=o.org_id and db.order_id=o.id
where o.stripe_amount_total_minor + c.gift_card_minor + c.store_credit_minor + coalesce(db.scheduled,0) <> o.total_minor and o.attention_reason is null

-- PAYMENTS: captured and refunded follow the transactions --------------------------------------------------------------
union all
select 'refunded_not_above_captured', '#' || o.number, format('refunded %s > captured %s', o.refunded_minor, o.captured_minor)
from base.cm__orders o
where o.refunded_minor > o.captured_minor

union all
select 'captured_equals_succeeded_sales', '#' || o.number, format('captured %s but succeeded sales sum to %s', o.captured_minor, t.total)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(pt.amount_minor), 0) as total from base.cm__payment_transactions pt
  where pt.org_id = o.org_id and pt.order_id = o.id and pt.kind in ('sale', 'capture', 'manual') and pt.status = 'succeeded'
) t
where o.captured_minor <> t.total

union all
select 'refunded_equals_succeeded_refunds', '#' || o.number, format('refunded %s but succeeded refunds sum to %s', o.refunded_minor, t.total)
from base.cm__orders o
cross join lateral (
  -- A refund counts once if its ledger has a succeeded row and its refund row (when there is one) still says succeeded: a refund
  -- that went back to pending or failed keeps its old succeeded row, because transactions are only ever added.
  select coalesce(sum(x.amount), 0) as total from (
    select distinct on (pt.provider, pt.provider_account_id, pt.merchant_account_id, coalesce(pt.provider_object_id, pt.stripe_object_id)) pt.amount_minor as amount
    from base.cm__payment_transactions pt
    left join base.cm__refunds r on r.org_id = pt.org_id and r.order_id = pt.order_id and (pt.stripe_object_id = r.stripe_refund_id or
      (pt.provider = r.payment_provider and pt.provider_account_id = r.provider_account_id
        and pt.merchant_account_id = r.merchant_account_id and pt.provider_object_id = r.provider_refund_id))
    where pt.org_id = o.org_id and pt.order_id = o.id and pt.kind = 'refund' and pt.status = 'succeeded' and (r.id is null or r.status = 'succeeded')
    order by pt.provider, pt.provider_account_id, pt.merchant_account_id, coalesce(pt.provider_object_id, pt.stripe_object_id)
  ) x
) t
where o.refunded_minor <> t.total

union all
select 'refund_rows_equal_refunded', '#' || o.number, format('refunded %s but its refund rows sum to %s', o.refunded_minor, t.total)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(r.amount_minor), 0) as total from base.cm__refunds r
  where r.org_id = o.org_id and r.order_id = o.id and r.status = 'succeeded'
) t
where o.refunded_minor <> t.total

union all
select 'refund_row_has_its_transaction', '#' || o.number, format('refund %s of %s (%s) has no refund transaction with that provider id, amount and status', coalesce(r.provider_refund_id, r.stripe_refund_id, 'without id'), r.amount_minor, r.status)
from base.cm__refunds r
join base.cm__orders o on o.org_id = r.org_id and o.id = r.order_id
where not exists (
  select 1 from base.cm__payment_transactions pt
  where pt.org_id = r.org_id and pt.order_id = r.order_id and pt.kind = 'refund' and pt.status = r.status
    and ((pt.stripe_object_id = r.stripe_refund_id or
      (pt.provider = r.payment_provider and pt.provider_account_id = r.provider_account_id
        and pt.merchant_account_id = r.merchant_account_id and pt.provider_object_id = r.provider_refund_id)) or pt.id = r.gift_transaction_id) and pt.amount_minor = r.amount_minor
)
  -- A governed refund's intent (pending, no Stripe id yet) is not a refund until Stripe's refund is adopted into it; the next rule holds it to its plan.
  and not (r.status = 'pending' and r.stripe_refund_id is null and r.provider_refund_id is null and r.gift_transaction_id is null)
  -- An imported refund whose fee kept all of it paid nothing: it gave units or freight back, and no money moved (cm__payment_transactions.amount_minor > 0).
  and not (r.amount_minor = 0 and r.stripe_refund_id like 'shopify:refund:%')

union all
select 'refund_intent_has_its_plan', '#' || o.number, format('pending refund of %s with no Stripe id has no refund plan for request %s', r.amount_minor, r.id)
from base.cm__refunds r
join base.cm__orders o on o.org_id = r.org_id and o.id = r.order_id
where r.status = 'pending' and r.stripe_refund_id is null and r.provider_refund_id is null and r.gift_transaction_id is null
  -- A plan holds one leg per payment intent: leg 0 is the request's own id (the plan's Stripe share is the sum of the legs), a later leg is named in the plan's answer.
  and not exists (select 1 from base.cm__refund_plans p where p.org_id = r.org_id and p.order_id = r.order_id and p.stripe_minor >= r.amount_minor and (
    (p.request_id = r.id and (p.stripe_minor = r.amount_minor or p.result -> 'allocation' @> jsonb_build_array(jsonb_build_object('tender', 'stripe')))) or
    p.result -> 'allocation' @> jsonb_build_array(jsonb_build_object('tender', 'stripe', 'refundId', r.id::text))))

-- Pending refunds are held against the captured amount too: succeeded and pending together may not pass it.
union all
select 'refunds_not_above_captured', '#' || o.number, format('succeeded and pending refunds sum to %s > captured %s', t.total, o.captured_minor)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(r.amount_minor), 0) as total from base.cm__refunds r
  where r.org_id = o.org_id and r.order_id = o.id and r.status in ('succeeded', 'pending')
) t
where t.total > o.captured_minor

-- Earlier code booked a refund from a charge's cumulative total under the id `total:<charge>:<amount>` when it could not list the charge's refunds. No
-- code makes these now; a complete refund list retires them (status failed). One that is still pending or succeeded is money no Stripe refund id names.
union all
select 'no_live_total_stand_in_refund', '#' || o.number, format('refund %s of %s (%s) was booked from a total and no complete refund list has replaced it', r.stripe_refund_id, r.amount_minor, r.status)
from base.cm__refunds r
join base.cm__orders o on o.org_id = r.org_id and o.id = r.order_id
where r.stripe_refund_id like 'total:%' and r.status <> 'failed'

-- A payment that does not match what Archway asked for keeps its capture but must be held, so no confirmation email is sent for it.
union all
select 'mismatched_payment_is_held', '#' || o.number, format('stripe charged %s, order total %s, no hold reason', o.stripe_amount_total_minor, o.total_minor)
from base.cm__orders o
join base.cm__checkouts c on c.org_id=o.org_id and c.id=o.checkout_id
left join deferred_balance db on db.org_id=o.org_id and db.order_id=o.id
where o.stripe_amount_total_minor + c.gift_card_minor + c.store_credit_minor + coalesce(db.scheduled,0) <> o.total_minor and o.hold_reason is null and o.hold_resolution is null

-- An imported order (source set) holds the money its source took: captured is the sum of Shopify's successful sale and capture transactions, never
-- its total. Its stripe_amount_total_minor is the order's total, as no Stripe charge exists, so the paid arm compares captured with
-- the total and would ask the importer to invent the cent an underpaid order still owes, or to hide what a payment took above the total. Such an
-- order is judged by every other arm and rule (refunds within captured, refunded below captured for partially_refunded); only the paid arm's
-- Stripe comparison is left out, for it alone.
union all
select 'financial_status_matches_money', '#' || o.number,
  format('status %s with captured %s, refunded %s, Stripe amount %s', o.financial_status, o.captured_minor, o.refunded_minor, o.stripe_amount_total_minor)
from base.cm__orders o
left join tender t on t.org_id=o.org_id and t.order_id=o.id
left join edit_paid ep on ep.org_id=o.org_id and ep.order_id=o.id
left join deferred_balance db on db.org_id=o.org_id and db.order_id=o.id
where case o.financial_status
  when 'pending' then o.captured_minor <> 0 or o.refunded_minor <> 0
  when 'authorized' then o.captured_minor <> 0 or o.refunded_minor <> 0 or o.authorized_minor <= 0
  when 'paid' then o.refunded_minor <> 0 or (o.source is null and o.captured_minor <>
    case when o.capture_method = 'automatic' then o.stripe_amount_total_minor else coalesce(t.provider_captured,0) end
    + coalesce(t.non_stripe_paid,0) + coalesce(ep.paid,0) + o.exchange_paid_minor + coalesce(db.paid,0))
  -- A pre-order's deposit is taken and its balance is still to collect: together they are the order's total.
  when 'partially_paid' then o.refunded_minor <> 0 or o.captured_minor <= 0 or coalesce(db.open,0) <= 0 or o.captured_minor + coalesce(db.open,0) <> o.total_minor
  when 'partially_refunded' then not (o.refunded_minor > 0 and o.refunded_minor < o.captured_minor)
  when 'refunded' then o.refunded_minor <> o.captured_minor or o.captured_minor = 0
  else false
end

-- FULFILMENT: what shipped fits what was ordered, and the order says so ---------------------------------------------------------------
union all
select 'shipped_not_above_ordered', '#' || o.number || ' line ' || ol.id, format('ordered %s (less %s cancelled by refund) but %s is on fulfilments that still count', coalesce(ol.edited_quantity, ol.quantity), coalesce(c.reserved_or_applied, 0), f.shipped)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (
  select coalesce(sum(fl.quantity), 0) as shipped from base.cm__fulfillment_lines fl
  join base.cm__fulfillments x on x.org_id = fl.org_id and x.id = fl.fulfillment_id
  where fl.org_id = ol.org_id and fl.order_line_id = ol.id and x.status in ('pending','open','success')
) f
left join cancelled_by_refund c on (c.org_id, c.order_line_id) = (ol.org_id, ol.id)
where f.shipped > greatest(0, coalesce(ol.edited_quantity, ol.quantity) - coalesce(c.reserved_or_applied, 0))

union all
select 'fulfillment_status_matches_fulfilments', '#' || o.number, format('status %s but %s of %s ordered units are on fulfilments that still count', o.fulfillment_status, t.shipped, t.ordered)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(greatest(0, coalesce(ol.edited_quantity, ol.quantity) - coalesce(c.applied, 0))), 0) as ordered,
    coalesce(sum((select coalesce(sum(fl.quantity), 0) from base.cm__fulfillment_lines fl join base.cm__fulfillments x on x.org_id = fl.org_id and x.id = fl.fulfillment_id
                  where fl.org_id = ol.org_id and fl.order_line_id = ol.id and x.status in ('pending','open','success'))), 0) as shipped
  from base.cm__order_lines ol left join cancelled_by_refund c on (c.org_id, c.order_line_id) = (ol.org_id, ol.id)
  where ol.org_id = o.org_id and ol.order_id = o.id
) t
where o.fulfillment_status <> case when t.shipped = 0 then 'unfulfilled' when t.shipped >= t.ordered then 'fulfilled' else 'partial' end
  and not (t.ordered = 0 and o.fulfillment_status = 'unfulfilled')

union all
-- The units a line can be refunded for are the units the customer paid for (orders/paid-units.ts): the quantity order edits left it at, less a raise still owed, plus the
-- units a cut took off that refunds by line had already paid back. A raise paid for is refundable by line; an edit cannot cut below what refunds cancelled.
select 'refund_line_quantity_within_ordered', '#' || o.number || ' line ' || ol.id,
  format('paid units %s, in refunds %s', case when ol.added_by_edit_id is null then greatest(coalesce(ol.edited_quantity, ol.quantity) - coalesce(wl.units, 0), 0) + coalesce(ab.units, 0) else 0 end, rl.qty)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
left join edit_absorbed ab on ab.org_id = ol.org_id and ab.line_id = ol.id
left join owed_line wl on wl.org_id = ol.org_id and wl.line_id = ol.id
cross join lateral (
  select coalesce(sum(x.quantity), 0) as qty from base.cm__refund_lines x
  join base.cm__refunds r on r.org_id = x.org_id and r.id = x.refund_id
  where x.org_id = ol.org_id and x.order_line_id = ol.id and r.status in ('succeeded','pending')
) rl
where rl.qty > case when ol.added_by_edit_id is null then greatest(coalesce(ol.edited_quantity, ol.quantity) - coalesce(wl.units, 0), 0) + coalesce(ab.units, 0) else 0 end

union all
-- No line is refunded merchandise for more than its paid units are worth: the net value of the units the customer paid for (orders/paid-units.ts paidValue, returns/exchange-budget.ts
-- lineValue), at the line's price now with the edits' discounts. Tax is left out: an order that was taxed in aggregate refunds its tax by share, not by line. A line an edit or an exchange
-- added is held to its own rules, above and in the exchange's budget.
select 'refund_line_amount_within_paid_value', '#' || o.number || ' line ' || ol.id, format('%s paid units worth %s, in refunds %s', b.k, v.cap, rl.paid)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
left join edit_absorbed ab on ab.org_id = ol.org_id and ab.line_id = ol.id
left join owed_line wl on wl.org_id = ol.org_id and wl.line_id = ol.id
cross join lateral (
  select coalesce(sum(case when x.subtotal_minor > 0 then x.subtotal_minor else x.amount_minor end), 0) as paid from base.cm__refund_lines x
  join base.cm__refunds r on r.org_id = x.org_id and r.id = x.refund_id
  where x.org_id = ol.org_id and x.order_line_id = ol.id and r.status in ('succeeded','pending')
) rl
cross join lateral (
  select case when coalesce(ol.edited_quantity, ol.quantity) > 0 then coalesce(ol.edited_quantity, ol.quantity) else ol.quantity end as now,
    case when coalesce(ol.edited_quantity, ol.quantity) > 0 then ol.edit_discount_minor else 0 end as ed,
    greatest(coalesce(ol.edited_quantity, ol.quantity) - coalesce(wl.units, 0), 0) + coalesce(ab.units, 0) as k
) b
cross join lateral (select ol.unit_price_minor * b.now - ol.discount_minor * b.now / ol.quantity - b.ed as total) t
cross join lateral (select case when t.total <= 0 then 0 else (t.total * b.k * 2 + b.now) / (2 * b.now) end as cap) v
where ol.added_by_edit_id is null and ol.added_by_return_id is null and rl.paid > v.cap

union all
-- Each active fulfilment deducts the stock it ships, even when a late payment left the order without a commitment.
-- For each variant on its plain lines that was tracked when it shipped, the fulfilment's own ledger entries take at least the shipped quantity out of on hand (a bundle line's parts are
-- not counted here: they follow the bundle's components). Which variants were tracked is the fulfilment's own record, cm__fulfillments.stock_variant_ids (db/0514), which the code that
-- takes the stock sets. The migration set it to the empty list on every fulfilment that existed (made by code that recorded nothing), so those are not judged, and neither is a variant
-- that was not tracked as it shipped, whatever its flag says today. A null record is a fulfilment made after the migration by code that did not record it, and is judged by
-- the variant's flag as it stands so the check catches shipments that skipped both the deduction and the record. An imported order (source set) shipped
-- before Archway saw it, and the importer records the empty list for its fulfilments.
select 'fulfilled_line_has_stock_movement', 'fulfilment ' || f.id || ' variant ' || s.variant_id, format('ships %s but its ledger entries took %s out of on hand', s.shipped, m.moved)
from base.cm__fulfillments f
join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id and o.source is null
cross join lateral (
  select ol.variant_id, sum(fl.quantity) as shipped
  from base.cm__fulfillment_lines fl
  join base.cm__order_lines ol on ol.org_id = fl.org_id and ol.id = fl.order_line_id and ol.variant_id is not null and jsonb_array_length(ol.components) = 0
  join base.cm__variants v on v.org_id = ol.org_id and v.id = ol.variant_id
  where fl.org_id = f.org_id and fl.fulfillment_id = f.id
    and (ol.variant_id = any(f.stock_variant_ids) or (f.stock_variant_ids is null and v.inventory_tracked))
  group by ol.variant_id
) s
cross join lateral (
  select coalesce(-sum(a.on_hand_delta), 0) as moved from base.cm__inventory_adjustments a
  where a.org_id = f.org_id and a.reason = 'order_fulfilled' and a.ref_id = f.id and a.variant_id = s.variant_id
) m
where f.status in ('pending', 'open', 'success') and m.moved < s.shipped

union all
select 'order_edit_totals_add_up', '#' || o.number, format('edits move the price by %s', e.total)
from base.cm__orders o
cross join lateral (select coalesce(sum(price_difference_minor), 0) as total from base.cm__order_edits x where x.org_id = o.org_id and x.order_id = o.id) e
-- The order's current total is what it was placed for plus the balances paid on exchanges (src/orders/edit.ts currentTotal): an edit can take an exchange item off.
where o.total_minor + o.exchange_paid_minor + e.total < 0

union all
select 'draft_order_completed_has_its_order', 'draft #D' || d.number, 'draft is completed but its order does not point back at it'
from base.cm__draft_orders d
where d.status = 'completed' and not exists (select 1 from base.cm__orders o where o.org_id = d.org_id and o.id = d.completed_order_id and o.draft_order_id = d.id)

-- STOCK: levels follow the ledger and the holds ------------------------------------------------------------------------
union all
select 'on_hand_equals_ledger', 'variant ' || l.variant_id || ' @ ' || l.location_id, format('on_hand %s but the ledger sums to %s', l.on_hand, s.on_hand)
from base.cm__inventory_levels l
cross join lateral (
  select coalesce(sum(a.on_hand_delta), 0) as on_hand from base.cm__inventory_adjustments a
  where a.org_id = l.org_id and a.variant_id = l.variant_id and a.location_id = l.location_id
) s
where l.on_hand <> s.on_hand

union all
-- Each unavailable state (damaged, quality_control, safety_stock, other_unavailable) is the sum of the ledger rows that name it.
select 'bucket_equals_ledger', 'variant ' || l.variant_id || ' @ ' || l.location_id || ' ' || b.name, format('%s %s but the ledger sums to %s', b.name, b.quantity, s.total)
from base.cm__inventory_levels l
cross join lateral (values ('damaged', l.damaged), ('quality_control', l.quality_control), ('safety_stock', l.safety_stock), ('other_unavailable', l.other_unavailable)) b(name, quantity)
cross join lateral (
  select coalesce(sum(a.unavailable_delta), 0) as total from base.cm__inventory_adjustments a
  where a.org_id = l.org_id and a.variant_id = l.variant_id and a.location_id = l.location_id and a.unavailable_name = b.name
) s
where b.quantity <> s.total

union all
select 'incoming_equals_ledger', 'variant ' || l.variant_id || ' @ ' || l.location_id, format('incoming %s but the ledger sums to %s', l.incoming, s.incoming)
from base.cm__inventory_levels l
cross join lateral (
  select coalesce(sum(a.incoming_delta), 0) as incoming from base.cm__inventory_adjustments a
  where a.org_id = l.org_id and a.variant_id = l.variant_id and a.location_id = l.location_id
) s
where l.incoming <> s.incoming

union all
-- A draft has shipped nothing and a finished transfer has nothing left on its way; stock in transit is counted once, as the destination's incoming.
select 'finished_transfer_owes_nothing', 'transfer #T' || t.number, format('%s outstanding on the lines of a transfer that is %s', x.outstanding, t.status)
from base.cm__inventory_transfers t
cross join lateral (
  select coalesce(sum(l.shipped_quantity - l.received_quantity - l.rejected_quantity), 0) as outstanding
  from base.cm__inventory_transfer_lines l where l.org_id = t.org_id and l.transfer_id = t.id
) x
where (t.status = 'transferred' AND x.outstanding <> 0) OR (t.status = 'draft' AND EXISTS (
  select 1 from base.cm__inventory_transfer_lines l where l.org_id = t.org_id and l.transfer_id = t.id and l.shipped_quantity <> 0))

union all
select 'bundle_holds_no_stock', 'variant ' || b.bundle_variant_id, 'a bundle variant has its own inventory level'
from (select distinct org_id, bundle_variant_id from base.cm__bundle_components) b
join base.cm__inventory_levels l on l.org_id = b.org_id and l.variant_id = b.bundle_variant_id

union all
select 'committed_equals_ledger', 'variant ' || l.variant_id || ' @ ' || l.location_id, format('committed %s but the ledger sums to %s', l.committed, s.committed)
from base.cm__inventory_levels l
cross join lateral (
  select coalesce(sum(a.committed_delta), 0) as committed from base.cm__inventory_adjustments a
  where a.org_id = l.org_id and a.variant_id = l.variant_id and a.location_id = l.location_id
) s
where l.committed <> s.committed

union all
select 'reserved_equals_active_reservations', 'variant ' || l.variant_id || ' @ ' || l.location_id, format('reserved %s but active reservations sum to %s', l.reserved, r.held)
from base.cm__inventory_levels l
cross join lateral (
  select coalesce(sum(holds.quantity), 0) as held from (
    select x.quantity from base.cm__inventory_reservations x
    where x.org_id = l.org_id and x.variant_id = l.variant_id and x.location_id = l.location_id and x.status = 'active'
    union all
    select line.quantity - line.shipped_quantity
    from base.cm__inventory_transfers t
    join base.cm__inventory_transfer_lines line on (line.org_id, line.transfer_id) = (t.org_id, t.id)
    where t.org_id = l.org_id and t.origin_location_id = l.location_id and line.variant_id = l.variant_id
      and t.ready_at is not null and t.status in ('draft', 'in_transit', 'in_progress')
  ) holds
) r
where l.reserved <> r.held

union all
select 'no_oversell', 'variant ' || l.variant_id || ' @ ' || l.location_id, format('on_hand %s - committed %s - reserved %s < 0', l.on_hand, l.committed, l.reserved)
from base.cm__inventory_levels l
where not l.allow_oversell and l.on_hand - l.committed - l.reserved < 0

union all
select 'active_hold_belongs_to_open_checkout', 'checkout ' || c.id, format('checkout is %s but still holds stock', c.status)
from base.cm__inventory_reservations x
join base.cm__checkouts c on c.org_id = x.org_id and c.id = x.checkout_id
where x.status = 'active' and c.status <> 'open'

union all
select 'consumed_hold_belongs_to_completed_checkout', 'checkout ' || c.id, format('checkout is %s but its hold was consumed', c.status)
from base.cm__inventory_reservations x
join base.cm__checkouts c on c.org_id = x.org_id and c.id = x.checkout_id
where x.status = 'consumed' and c.status <> 'completed'

-- CARTS, CHECKOUTS AND ORDERS: one outcome each -----------------------------------------------------------------------
union all
-- A paid cart may keep an open checkout only while Stripe has not yet confirmed that its session is over: the checkout is then marked
-- for closure (close_requested_at). A cart whose order is still processing (a delayed payment) displaces nothing, so it may keep one unmarked.
select 'completed_cart_has_no_open_checkout', 'cart ' || ca.id, 'cart is completed but a checkout of it is still open and not marked for closure'
from base.cm__carts ca
where ca.status = 'completed'
  and exists (select 1 from base.cm__checkouts c where c.org_id = ca.org_id and c.cart_id = ca.id and c.status = 'open' and c.close_requested_at is null)
  and not exists (select 1 from base.cm__checkouts c join base.cm__orders o on o.org_id = c.org_id and o.checkout_id = c.id
                  where c.org_id = ca.org_id and c.cart_id = ca.id and o.financial_status = 'pending' and o.status <> 'cancelled')

union all
select 'completed_cart_has_an_order', 'cart ' || ca.id, 'cart is completed but none of its checkouts has an order'
from base.cm__carts ca
where ca.status = 'completed'
  and not exists (select 1 from base.cm__checkouts c join base.cm__orders o on o.org_id = c.org_id and o.checkout_id = c.id
                  where c.org_id = ca.org_id and c.cart_id = ca.id)

union all
select 'checkout_status_matches_order', 'checkout ' || c.id, format('checkout is %s and has %s order(s)', c.status, n.orders)
from base.cm__checkouts c
cross join lateral (select count(*) as orders from base.cm__orders o where o.org_id = c.org_id and o.checkout_id = c.id) n
where (c.status = 'completed') <> (n.orders = 1) or n.orders > 1

union all
select 'checking_out_cart_has_one_open_checkout', 'cart ' || ca.id, format('cart is %s with %s open checkout(s)', ca.status, n.open)
from base.cm__carts ca
cross join lateral (select count(*) as open from base.cm__checkouts c where c.org_id = ca.org_id and c.cart_id = ca.id and c.status = 'open') n
where (ca.status = 'checking_out') <> (n.open = 1) and ca.status <> 'completed' or n.open > 1

union all
select 'order_number_below_counter', 'org ' || s.org_id, format('highest order number %s, but the next one is %s', m.top, s.next_order_number)
from base.cm__shop_counters s
cross join lateral (select max(o.number) as top from base.cm__orders o where o.org_id = s.org_id) m
where m.top >= s.next_order_number

-- DISCOUNTS: uses match the checkouts that hold them ------------------------------------------------------------------
union all
-- Every code of a discount: its first code (base + sharded uses, db/0878), and the codes added to it in bulk (db/0738). The discount's limit applies to each code.
select 'discount_within_limit', 'code ' || d.code, format('used %s of %s', d.used_count, d.usage_limit)
from (
  select c.org_id, c.code,
    c.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = c.org_id and s.discount_id = c.id), 0) as used_count,
    c.usage_limit
  from base.cm__discount_codes c where c.code is not null
  union all
  select r.org_id, r.code, r.used_count, c.usage_limit from base.cm__discount_redeem_codes r join base.cm__discount_codes c on c.org_id = r.org_id and c.id = r.discount_id
) d
where d.usage_limit is not null and d.used_count > d.usage_limit

union all
-- Sharded use rows exist only for uncapped codes: once a code has a usage_limit, all uses live on cm__discount_codes.used_count.
select 'discount_shards_only_when_uncapped', 'code ' || coalesce(c.code, c.id::text), format('capped code (limit %s) has %s sharded uses', c.usage_limit, sh.uses)
from base.cm__discount_codes c
join lateral (select sum(s.used_count)::int as uses from base.cm__discount_code_use_shards s where s.org_id = c.org_id and s.discount_id = c.id) sh on sh.uses > 0
where c.usage_limit is not null

union all
-- A checkout whose order was cancelled (its payment failed) has given its use back, so it no longer counts.
select 'discount_uses_equal_live_checkouts', 'code ' || d.code, format('used_count %s but %s open or completed checkout(s) carry it', d.used_count, n.live)
from (
  select c.org_id, c.code,
    c.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = c.org_id and s.discount_id = c.id), 0) as used_count,
    c.id
  from base.cm__discount_codes c
  union all
  -- A bulk code has no id of its own here: a contract takes a discount by its own code only, so contract uses count on the discount's row.
  select r.org_id, r.code, r.used_count, null from base.cm__discount_redeem_codes r
) d
cross join lateral (
  select count(*) as live from (
    select 1 from base.cm__checkouts c
    where c.org_id = d.org_id and d.code = any (c.discount_codes)
      and (c.status = 'open' or (c.status = 'completed' and not exists (select 1 from base.cm__orders o where o.org_id = c.org_id and o.checkout_id = c.id and o.status = 'cancelled')))
    union all
    -- A subscription contract's discount (db/0742): its draft's commit took one use, and a later removal gives none back.
    select 1 from base.cm__subscription_discounts s
    where s.org_id = d.org_id and s.discount_code_id = d.id and s.status <> 'pending'
  ) uses
) n
where d.used_count <> n.live

-- GIFT CARDS AND RETURNS (db/0011) --------------------------------------------------------------------------------------
union all
-- A card's balance is exactly what its ledger adds up to: the issue row and every redemption.
select 'gift_card_balance_equals_ledger', 'card ' || g.id, format('balance %s but the ledger adds up to %s', g.balance_minor, l.total)
from base.cm__gift_cards g
cross join lateral (select coalesce(sum(x.amount_minor), 0) as total from base.cm__gift_card_ledger x where x.org_id = g.org_id and x.gift_card_id = g.id) l
where g.balance_minor <> l.total

union all
-- Across the returns of an order that still claim units, no line is returned more than it was bought: at the quantity order edits left it
-- (a return takes shipped units, and an edit cannot cut below what shipped).
select 'return_quantity_within_bought', 'order line ' || ol.id, format('bought %s, in returns %s', coalesce(ol.edited_quantity, ol.quantity), t.n)
from base.cm__order_lines ol
cross join lateral (
  select coalesce(sum(rl.quantity), 0) as n from base.cm__return_lines rl
  join base.cm__returns r on r.org_id = rl.org_id and r.id = rl.return_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status not in ('declined', 'canceled')
) t
where t.n > coalesce(ol.edited_quantity, ol.quantity)

union all
-- An approved exchange return must have created its order line and fulfilment order for every exchange item.
select 'approved_exchange_has_fulfillment_order', 'exchange line ' || ex.id, format('return %s is %s but exchange line lacks order_line_id or fulfillment_order_id', r.id, r.status)
from base.cm__return_exchange_lines ex
join base.cm__returns r on r.org_id = ex.org_id and r.id = ex.return_id
where r.status in ('open', 'closed') and (ex.order_line_id is null or ex.fulfillment_order_id is null)

union all
-- A settled order with no payment discrepancy must be covered by its successful tenders. An imported order (source set) is left out: its payments are
-- its source's history as Shopify recorded them, which can be a cent short of the total (an underpaid order Shopify calls paid) or above it (a
-- sale of 100.00 on an 80.00 order, 20.00 refunded). The importer stores them as they were and neither invents a payment nor holds the order.
-- refunds_not_above_captured still bounds what was given back.
select 'paid_order_equals_payment_transactions', '#' || o.number,
  format('settled order total %s but successful payments sum to %s', o.total_minor + reduction.delta + o.manual_paid_edit_minor + coalesce(ep.paid,0) + o.exchange_paid_minor - coalesce(db.uncollected,0), p.paid)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(t.amount_minor),0) as paid from base.cm__payment_transactions t
  where t.org_id=o.org_id and t.order_id=o.id and t.kind in ('sale','capture','manual') and t.status='succeeded'
) p
cross join lateral (
  select coalesce(sum(e.price_difference_minor), 0) as delta
  from base.cm__order_edits e
  where o.capture_method <> 'automatic' and e.org_id = o.org_id and e.order_id = o.id
    and e.price_difference_minor < 0 and exists (
      select from base.cm__payment_transactions c where c.org_id = e.org_id and c.order_id = e.order_id
        and c.kind = 'capture' and c.status = 'succeeded' and c.provider_event_id like 'manual_capture:%'
        and c.amount_minor < o.authorized_minor and e.write_seq < c.write_seq
    )
) reduction
left join edit_paid ep on ep.org_id=o.org_id and ep.order_id=o.id
-- A pre-order (db/0895) settled with part of its balance never collected (cancelled, or refunded before it was due) took that much less.
left join deferred_balance db on db.org_id=o.org_id and db.order_id=o.id
where o.financial_status in ('paid','partially_refunded','refunded') and o.source is null
  and o.hold_reason is null and o.hold_resolution is null
  and o.total_minor + reduction.delta + o.manual_paid_edit_minor + coalesce(ep.paid,0) + o.exchange_paid_minor - coalesce(db.uncollected,0) <> p.paid

union all
-- What the order says its exchanges were paid (db/0719) is what its exchange charges took, each booked as a sale.
select 'exchange_paid_matches_charges', '#' || o.number, format('exchange_paid_minor %s but succeeded exchange charges sum to %s, booked as sales %s', o.exchange_paid_minor, coalesce(c.charged, 0), coalesce(c.booked, 0))
-- The charges are summed once, grouped by order, and joined: read per order, the settlements were scanned once for each order.
from base.cm__orders o
left join (
  select s.org_id, s.order_id, sum(s.amount_minor) as charged, coalesce(sum(s.amount_minor) filter (where t.provider_event_id is not null), 0) as booked
  from base.cm__return_settlements s
  left join (
    select distinct org_id, order_id, provider_event_id, amount_minor from base.cm__payment_transactions
    where provider_event_id like 'exchange:%' and kind = 'sale' and status = 'succeeded'
  ) t on t.org_id = s.org_id and t.order_id = s.order_id and t.provider_event_id = 'exchange:' || s.id and t.amount_minor = s.amount_minor
  where s.direction = 'charge' and s.status = 'succeeded'
  group by s.org_id, s.order_id
) c on c.org_id = o.org_id and c.order_id = o.id
where o.exchange_paid_minor <> coalesce(c.charged, 0) or coalesce(c.booked, 0) <> coalesce(c.charged, 0)

union all
select 'gift_card_balance_nonnegative', 'card ' || id, 'balance below zero'
from base.cm__gift_cards where balance_minor < 0

-- CROSS-ROW MONEY: one line, one order, one unit ---------------------------------
-- The rules above compare an order with its own sums. These compare rows that were written at different times by different actions, which is how a refund,
-- a return or a tax reversal each stayed inside its own check and still overspent a line, the order's tax or a unit. A refund counts while it is succeeded or
-- pending (a failed one gave its money back), as refunds_not_above_captured counts it.
union all
-- What refunds assigned to one order line (cm__refund_lines.amount_minor: before tax and shipping) stays within the line's value net of its discount, earlier refunds
-- included. The value is the greater of the line as sold and the line as an order edit left it: an edit that cut the quantity or added a discount is not subtracted, because a
-- refund made before it was right, and an edit that raised the quantity (the customer paid for the extra units) makes the line worth its new units, as the unit rule below
-- reads them (INV3, FABLE-INV2 B1, lesson 43: every rule that bounds a line by its sold quantity reads the greatest of sold and edited). A raised line is worth what src/orders/edit.ts
-- lineNetAt says: the units at their price, less the placed discount scaled to the new quantity (rounded down) and less the discount the edit gave the line.
-- No write path of m1/v1 fills cm__refund_lines, so this finds nothing on an m1/v1 database until one does (lane mq7f2 fills it, db/0710).
select 'refund_line_within_line_value', '#' || o.number || ' line ' || ol.id,
  format('line is worth %s (%s x %s less discount %s) but refunds assigned it %s', v.net, v.units, ol.unit_price_minor, ol.unit_price_minor * v.units - v.net, a.assigned)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (
  select greatest(ol.quantity, coalesce(ol.edited_quantity, ol.quantity)) as units,
    greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor,
      case when ol.edited_quantity > ol.quantity and ol.quantity > 0
        then ol.unit_price_minor * ol.edited_quantity - (ol.discount_minor * ol.edited_quantity) / ol.quantity - ol.edit_discount_minor end) as net
) v
cross join lateral (
  select coalesce(sum(rl.amount_minor), 0) as assigned
  from base.cm__refund_lines rl
  join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status in ('succeeded', 'pending')
) a
where a.assigned > v.net

union all
-- Tax reversed by refunds stays within the tax the order collected. Per order only: m1/v1 records no reversed tax per line (cm__refund_lines has no tax column), so the
-- per-line rule is in scripts/check-invariants-mq7f2.sql (and scripts/check-invariants-taxcalc.sql for the tax lane's own records). Nothing in m1/v1 writes cm__refunds.tax_minor yet either (the tax lanes do), so this is dormant there too.
select 'tax_reversed_within_tax_collected', '#' || o.number, format('refunds reversed %s of tax but the order collected %s', t.reversed, o.tax_minor)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(r.tax_minor), 0) as reversed from base.cm__refunds r
  where r.org_id = o.org_id and r.order_id = o.id and r.status in ('succeeded', 'pending')
) t
where t.reversed > o.tax_minor

union all
-- A unit is paid back once. The units of a line paid back by refund lines of refunds that no return asked for, plus the units received on returns whose refund took back at least what
-- those units were worth, stay within the units of the line. A return's own refund is counted through its return, not again through its refund lines, or every refunded return would be flagged.
-- This is a lead to read, not proof, and it is built to name no order that did nothing wrong. So it leaves out of the count everything that cannot be shown to have been paid:
--   - a return whose refund failed or was never asked, or declined (it took no money back, and a unit it received may still be refunded straight from the order: lane mq7f2 allows it);
--   - a return whose refund took back less than its received units were worth (a return of 2 refunded for one unit, and the other unit refunded straight from the order). No row of m1/v1
--     says which units a return's refund paid; lane mq7f2 keeps the money each returned line was credited, and line_money_incl_return_credits_within_line_value in
--     scripts/check-invariants-mq7f2.sql judges that by amounts.
-- The units of the line are the greatest of the units sold and the units after an order edit, so an edit that raised the quantity (the customer paid for the extra units, which can then be
-- returned) is not flagged. An edit that cut it is not subtracted: a refund made before the cut was right, and a refund made after it is the money rule's to judge (see
-- scripts/check-invariants-mq7f2.sql unit_refunded_after_an_edit_removed_it). Units as sold, as return_quantity_within_bought counts them. Return units are worth the line as sold,
-- its net after discount and its tax, shared out and rounded half up (src/returns/store.ts lineValue). The refund lines are dormant on m1/v1, as above.
select 'unit_refunded_or_returned_once', '#' || o.number || ' line ' || ol.id,
  format('%s sold (%s after edits), %s received on returns that were paid back and %s on refunds that are not a return''s own', ol.quantity, coalesce(ol.edited_quantity, ol.quantity), ret.units, dir.units)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (
  select coalesce(sum(rl.received_quantity), 0) as units from base.cm__return_lines rl
  join base.cm__returns r on r.org_id = rl.org_id and r.id = rl.return_id
  join return_paid p on p.org_id = r.org_id and p.return_id = r.id::text
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status not in ('declined', 'canceled')
    and p.paid >= (
      select coalesce(sum(case when l2.quantity > 0 then (greatest(l2.unit_price_minor * l2.quantity - l2.discount_minor + l2.tax_minor, 0) * least(l2.quantity, rl2.received_quantity) * 2 + l2.quantity) / (2 * l2.quantity) else 0 end), 0)
      from base.cm__return_lines rl2 join base.cm__order_lines l2 on l2.org_id = rl2.org_id and l2.id = rl2.order_line_id
      where rl2.org_id = r.org_id and rl2.return_id = r.id)
) ret
cross join lateral (
  select coalesce(sum(f.quantity), 0) as units from base.cm__refund_lines f
  join base.cm__refunds r on r.org_id = f.org_id and r.id = f.refund_id
  where f.org_id = ol.org_id and f.order_line_id = ol.id and r.status in ('succeeded', 'pending')
    and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)
) dir
where ret.units + dir.units > greatest(ol.quantity, coalesce(ol.edited_quantity, ol.quantity))

-- ORG ISOLATION (docs/multi-shop.md) -------------------------------------------------------------------------------------
union all
-- A foreign key between org-scoped tables carries org_id on both sides, so the database itself refuses a row that points into another org.
-- This reads the catalog: a new table or key that breaks the rule shows up here the day it is added. One key is exempt by name: a shop's app row
-- that installs a platform app (cm__apps.platform_app_id -> cm__platform_apps.id, db/0846). The platform's app catalogue has no org_id (checked
-- below): it belongs to no shop, so that row points into no other org. Any other key into it, or that key on another column, is reported.
select 'fk_can_cross_orgs', c.conrelid::regclass::text, format('%s does not tie org_id to org_id', c.conname)
from pg_constraint c
where c.contype = 'f' and c.connamespace = 'base'::regnamespace and c.confrelid <> 'base.orgs'::regclass
  and not (c.conrelid = to_regclass('base.cm__apps') and c.confrelid = to_regclass('base.cm__platform_apps')
    and c.conkey = array[(select attnum from pg_attribute where attrelid = c.conrelid and attname = 'platform_app_id' and not attisdropped)]::int2[]
    and c.confkey = array[(select attnum from pg_attribute where attrelid = c.confrelid and attname = 'id' and not attisdropped)]::int2[])
  and not exists (
    select 1 from generate_subscripts(c.conkey, 1) i
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[i]
    join pg_attribute b on b.attrelid = c.confrelid and b.attnum = c.confkey[i]
    where a.attname = 'org_id' and b.attname = 'org_id')

union all
-- The exemption above holds only while the platform's app catalogue belongs to no shop: it must never grow an org column.
select 'platform_apps_has_org_column', 'base.cm__platform_apps', format('column %s ties the platform catalogue to a shop', a.attname)
from pg_attribute a
where a.attrelid = to_regclass('base.cm__platform_apps') and a.attnum > 0 and not a.attisdropped
  and a.attname ~ '(^org(_|anization_)|^tenant_|_org_id$)'

union all
-- The references that have no foreign key (the target may be deleted, or is polymorphic): a row whose target exists only in another org.
select 'order_line_points_into_another_org', 'order line ' || ol.id, format('org %s, but %s is in another org', ol.org_id, case when v.id is null then 'its variant' else 'its product' end)
from base.cm__order_lines ol
left join base.cm__variants v on v.org_id = ol.org_id and v.id = ol.variant_id
left join base.cm__products p on p.org_id = ol.org_id and p.id = ol.product_id
where (ol.variant_id is not null and v.id is null and exists (select 1 from base.cm__variants x where x.id = ol.variant_id))
   or (ol.product_id is not null and p.id is null and exists (select 1 from base.cm__products x where x.id = ol.product_id))

union all
select 'order_line_edit_in_another_org', 'order line ' || ol.id, format('org %s, but the order edit that added it is in another org', ol.org_id)
from base.cm__order_lines ol
where ol.added_by_edit_id is not null
  and not exists (select 1 from base.cm__order_edits e where e.org_id = ol.org_id and e.id = ol.added_by_edit_id)
  and exists (select 1 from base.cm__order_edits e where e.id = ol.added_by_edit_id)

union all
select 'order_points_into_another_org', '#' || o.number, format('org %s, but its draft order is in another org', o.org_id)
from base.cm__orders o
where o.draft_order_id is not null
  and not exists (select 1 from base.cm__draft_orders d where d.org_id = o.org_id and d.id = o.draft_order_id)
  and exists (select 1 from base.cm__draft_orders d where d.id = o.draft_order_id)

union all
select 'delivery_points_into_another_org', d.kind || ' delivery of outbox row ' || d.outbox_id, format('org %s, but its outbox row is in another org', d.org_id)
from (
  select 'webhook' as kind, org_id, outbox_id from base.cm__webhook_deliveries
  union all select 'server event', org_id, outbox_id from base.cm__server_event_deliveries
) d
where d.outbox_id is not null
  and not exists (select 1 from base.cm__outbox ob where ob.org_id = d.org_id and ob.id = d.outbox_id)
  and exists (select 1 from base.cm__outbox ob where ob.id = d.outbox_id)

union all
-- A client_id is globally unique. Sign-in codes and sessions must refer to a client registered by their own shop.
select 'oauth_client_in_another_org', credential.kind || ' ' || credential.id, 'OAuth client belongs to another org'
from (
  select 'authorization code' as kind, org_id, id, client_id from base.cm__auth_codes
  union all select 'customer token', org_id, id, client_id from base.cm__customer_tokens
) credential
join base.cm__customer_account_clients client on client.client_id = credential.client_id and client.org_id <> credential.org_id

union all
-- RETURNS AND EXCHANGES: an order whose refunds all went through returns never paid back more than it collected for the goods that came back. A chain of exchanges once let the same money fund a cash refund and a later exchange's new item. What the customer still holds of the placed
-- items (units not received back) is not refundable by a return, nor is the shipping (a return refunds items). Checked where that reading is exact: an
-- order with an exchange, no tax (an exchange is refused on a taxed order), no order edit and no refund that did not come through a return.
select 'return_refunds_within_money_for_goods_back', '#' || o.number,
  format('refunded %s through returns, but captured %s less shipping %s less %s for placed items still held is %s', o.refunded_minor, o.captured_minor, o.shipping_minor, held.value, o.captured_minor - o.shipping_minor - held.value)
from base.cm__orders o
cross join lateral (
  -- A line's value for k units is its net total shared out and rounded half up (src/returns/store.ts lineValue); what is held is what the received units do not account for.
  select coalesce(sum(l.total - (l.total * least(l.quantity, l.received) * 2 + l.quantity) / (2 * l.quantity)), 0) as value
  from (
    select ol.quantity, greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor + ol.tax_minor, 0) as total,
      coalesce((select sum(rl.received_quantity) from base.cm__return_lines rl
        join base.cm__returns r on r.org_id = rl.org_id and r.id = rl.return_id
        where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status not in ('declined', 'canceled')), 0) as received
    from base.cm__order_lines ol
    where ol.org_id = o.org_id and ol.order_id = o.id and ol.added_by_edit_id is null and ol.added_by_return_id is null and ol.quantity > 0
  ) l
) held
where o.refunded_minor > 0 and o.tax_minor = 0
  and exists (select 1 from base.cm__order_lines x where x.org_id = o.org_id and x.order_id = o.id and x.added_by_return_id is not null)
  and not exists (select 1 from base.cm__order_edits e where e.org_id = o.org_id and e.order_id = o.id)
  and not exists (
    select 1 from base.cm__refunds f
    where f.org_id = o.org_id and f.order_id = o.id and f.status in ('succeeded', 'pending')
      and not exists (select 1 from base.cm__gov_requests g where g.org_id = f.org_id and g.id = f.id and g.action = 'cm.payment.refund' and g.params ? 'returnId'))
  and o.refunded_minor > o.captured_minor - o.shipping_minor - held.value

union all
-- What went back is within what was paid, from the order's totals only. It shares nothing with the paid-units model (no absorbed units, no owed raises), so a mistake
-- in that model cannot hide here. Two rules, on orders an edit changed:
--  (a) a line refunded for more units than it was sold with was refunded the units a raise added. A raise is funded by what the edits were paid (paid_minor), a manual payment, and the
--      units that cuts took off and no refund by line paid back (the cut's credit; a cut of units a line refund already paid is not a credit). The excess units, at their price, are at most that;
--  (b) what went back by unit (a refund by line, or a return's refund; a refund by amount is goodwill and counts here for nothing, FENCE1) is at most what was paid (captured) less the goods the customer still holds: each line's units now, up to the units it was sold with, less the units refunded on it
--      by line and the units its returns took, at the line's net price. Held goods are valued low (no tax, no raise); shipping is left in, since a refund of an amount may return it. An order refunded in full is left out of (b): giving the goods away is the shop's call.
select 'order_refunds_within_what_was_paid', '#' || o.number,
  format('refunded %s, paid %s, held goods %s; units refunded beyond those sold are worth %s of the %s that paid for raises',
    coalesce(pr.goods, 0), o.captured_minor, g.held, g.excess, o.manual_paid_edit_minor + coalesce(ep.paid, 0) + g.credit)
from base.cm__orders o
join (
  select ol.org_id, ol.order_id,
    sum(greatest(coalesce(lr.units, 0) - ol.quantity, 0) * ol.unit_price_minor) as excess,
    sum(greatest(least(coalesce(ol.edited_quantity, ol.quantity), ol.quantity) - coalesce(lr.units, 0) - coalesce(lt.units, 0), 0)
      * greatest((ol.unit_price_minor * coalesce(ol.edited_quantity, ol.quantity) - ol.discount_minor * coalesce(ol.edited_quantity, ol.quantity) / ol.quantity - ol.edit_discount_minor)
        / greatest(coalesce(ol.edited_quantity, ol.quantity), 1), 0)) as held,
    sum(greatest(coalesce(lc.units, 0) - coalesce(lr.units, 0), 0) * ol.unit_price_minor) as credit
  from base.cm__order_lines ol
  left join paid_line_refunded lr on lr.org_id = ol.org_id and lr.line_id = ol.id
  left join paid_line_returned lt on lt.org_id = ol.org_id and lt.line_id = ol.id
  left join paid_line_cut lc on lc.org_id = ol.org_id and lc.line_id = ol.id
  where ol.added_by_edit_id is null and ol.added_by_return_id is null and ol.quantity > 0
  group by ol.org_id, ol.order_id
) g on g.org_id = o.org_id and g.order_id = o.id
left join (
  -- FENCE1: a refund by amount is goodwill and consumes no unit, so only what went back BY UNIT counts against the goods held: refunds with refund lines,
  -- and a return's own refund (return_refunds, which names the rows of its request, later Stripe legs included).
  select f.org_id, f.order_id, sum(f.amount_minor) as goods
  from base.cm__refunds f
  where f.status in ('succeeded', 'pending')
    and (exists (select 1 from base.cm__refund_lines rl where rl.org_id = f.org_id and rl.refund_id = f.id)
      or exists (select 1 from return_refunds x where x.org_id = f.org_id and x.refund_id = f.id)
      or exists (select 1 from base.cm__refund_plans p where p.org_id = f.org_id and p.order_id = f.order_id and p.result ? 'refundLineItems'
        and (p.request_id = f.id or p.result -> 'allocation' @> jsonb_build_array(jsonb_build_object('refundId', f.id::text)))))
  group by f.org_id, f.order_id
) pr on pr.org_id = o.org_id and pr.order_id = o.id
left join edit_paid ep on ep.org_id = o.org_id and ep.order_id = o.id
where o.status <> 'cancelled' and ep.order_id is not null
  and (g.excess > o.manual_paid_edit_minor + coalesce(ep.paid, 0) + g.credit
    or (o.refunded_minor < o.captured_minor and coalesce(pr.goods, 0) > o.captured_minor - g.held))

union all
-- Fulfilment orders (db/0605): what active fulfilments shipped from a fulfilment order never exceeds what was assigned to it, and a live hold shows in its status.
select 'fulfillment_exceeds_assignment', '#' || o.number || ' line ' || sh.order_line_id, format('%s shipped from one fulfilment order, %s assigned', sh.shipped, coalesce(fol.quantity, 0))
from (
  select fl.org_id, f.fulfillment_order_id, fl.order_id, fl.order_line_id, sum(fl.quantity) as shipped
  from base.cm__fulfillment_lines fl
  join base.cm__fulfillments f on f.org_id = fl.org_id and f.id = fl.fulfillment_id
  where f.fulfillment_order_id is not null and f.status in ('pending', 'open', 'success')
  group by 1, 2, 3, 4
) sh
join base.cm__orders o on o.org_id = sh.org_id and o.id = sh.order_id
left join base.cm__fulfillment_order_lines fol on fol.org_id = sh.org_id and fol.fulfillment_order_id = sh.fulfillment_order_id and fol.order_line_id = sh.order_line_id
where sh.shipped > coalesce(fol.quantity, 0)

union all
select 'fulfillment_hold_not_in_status', '#' || o.number || ' fulfilment order ' || fo.id, format('has a live hold but its status is %s', fo.status)
from base.cm__fulfillment_orders fo
join base.cm__orders o on o.org_id = fo.org_id and o.id = fo.order_id
where fo.status not in ('on_hold', 'closed', 'cancelled')
  and exists (select 1 from base.cm__fulfillment_holds h where h.org_id = fo.org_id and h.fulfillment_order_id = fo.id and h.released_at is null)

union all
select 'landed_cost_partition', 'checkout ' || c.id,
  format('mode %s, tax %s, tax_mode %s, duty %s, import tax %s, customs fee %s', coalesce(c.landed_cost_mode, 'domestic'), coalesce(c.tax_minor, 0), c.tax_mode,
    c.duty_minor, c.import_tax_minor, c.customs_fee_minor)
from base.cm__checkouts c
where (c.landed_cost_mode = 'ddp' and (coalesce(c.tax_minor, 0) <> 0 or c.tax_mode <> 'none'))
   or (c.landed_cost_mode is distinct from 'ddp' and (c.duty_minor <> 0 or c.import_tax_minor <> 0 or c.customs_fee_minor <> 0))

union all
select 'landed_cost_partition', '#' || o.number,
  format('order mode %s, tax %s, duty %s, import tax %s, customs fee %s; checkout %s mode %s, tax %s, tax_mode %s', coalesce(o.landed_cost_mode, 'domestic'), o.tax_minor,
    o.duty_minor, o.import_tax_minor, o.customs_fee_minor, coalesce(c.id::text, 'none'), coalesce(c.landed_cost_mode, 'domestic'), coalesce(c.tax_minor, 0), coalesce(c.tax_mode, 'none'))
from base.cm__orders o
left join base.cm__checkouts c on c.org_id = o.org_id and c.id = o.checkout_id
where (o.landed_cost_mode = 'ddp'
    and (o.tax_minor <> 0 or c.id is null or c.landed_cost_mode is distinct from 'ddp' or c.tax_mode <> 'none' or coalesce(c.tax_minor, 0) <> 0))
   or (o.landed_cost_mode is distinct from 'ddp' and (o.duty_minor <> 0 or o.import_tax_minor <> 0 or o.customs_fee_minor <> 0))

union all
select 'landed_cost_refund_within_collected', '#' || o.number,
  format('refunds take duty %s / import tax %s / customs fee %s of collected %s / %s / %s', r.duty, r.import_tax, r.customs_fee, o.duty_minor, o.import_tax_minor, o.customs_fee_minor)
from base.cm__orders o
join (
  select org_id, order_id, sum(duty_minor) as duty, sum(import_tax_minor) as import_tax, sum(customs_fee_minor) as customs_fee
  from base.cm__refunds where status in ('succeeded', 'pending') group by org_id, order_id
) r on r.org_id = o.org_id and r.order_id = o.id
where r.duty > o.duty_minor or r.import_tax > o.import_tax_minor or r.customs_fee > o.customs_fee_minor

union all
select 'landed_cost_order_committed', '#' || o.number,
  format('paid DDP order placed %s has no provider order reference, no open commit and no waive', o.placed_at)
from base.cm__orders o
where o.landed_cost_mode = 'ddp' and o.financial_status in ('paid', 'partially_refunded', 'refunded') and o.status <> 'cancelled'
  and o.placed_at < now() - interval '1 hour' and o.landed_cost_order_ref is null
  and not exists (select 1 from base.cm__landed_cost_operations c
                  where c.org_id = o.org_id and c.order_id = o.id and c.operation = 'commit' and c.state in ('prepared', 'sent', 'unknown'))
  and not exists (select 1 from base.cm__landed_cost_operations w where w.org_id = o.org_id and w.order_id = o.id and w.operation = 'waive')

union all
select 'landed_cost_unconfirmed_not_shipped', '#' || o.number || ' fulfilment ' || f.id,
  format('fulfilment %s (%s) created %s with no confirmed landed-cost commit and no earlier refunded waive', f.id, f.status, f.created_at)
from base.cm__orders o
join base.cm__fulfillments f on f.org_id = o.org_id and f.order_id = o.id and f.status <> 'cancelled'
where o.landed_cost_mode = 'ddp'
  and not exists (select 1 from base.cm__landed_cost_operations c
                  where c.org_id = o.org_id and c.order_id = o.id and c.operation = 'commit' and c.state = 'confirmed')
  and not exists (select 1 from base.cm__landed_cost_operations w
                  join base.cm__refunds r on r.org_id = w.org_id and r.order_id = w.order_id and r.id = w.waive_refund_id
                  where w.org_id = o.org_id and w.order_id = o.id and w.operation = 'waive'
                    and r.status = 'succeeded' and w.created_at <= f.created_at)

union all
select 'landed_cost_gate_holds_present', '#' || o.number || ' fulfilment order ' || fo.id,
  format('fulfilment order %s is %s without a live landed_cost:%s hold', fo.id, fo.status, coalesce(o.landed_cost_provider, ''))
from base.cm__orders o
join base.cm__fulfillment_orders fo on fo.org_id = o.org_id and fo.order_id = o.id and fo.status not in ('closed', 'cancelled')
where o.landed_cost_mode = 'ddp'
  and not exists (select 1 from base.cm__landed_cost_operations g
                  where g.org_id = o.org_id and g.order_id = o.id and (g.operation = 'commit' and g.state = 'confirmed' or g.operation = 'waive'))
  and not exists (select 1 from base.cm__fulfillment_holds h
                  where h.org_id = fo.org_id and h.fulfillment_order_id = fo.id and h.released_at is null and h.handle = 'landed_cost:' || o.landed_cost_provider)

union all
select 'landed_cost_waive_refunded', '#' || o.number,
  format('waive %s, but succeeded refunds return duty %s / import tax %s / customs fee %s of collected %s / %s / %s', w.operation_key,
    coalesce(r.duty, 0), coalesce(r.import_tax, 0), coalesce(r.customs_fee, 0), o.duty_minor, o.import_tax_minor, o.customs_fee_minor)
from base.cm__landed_cost_operations w
join base.cm__orders o on o.org_id = w.org_id and o.id = w.order_id
left join (
  select org_id, order_id, sum(duty_minor) as duty, sum(import_tax_minor) as import_tax, sum(customs_fee_minor) as customs_fee
  from base.cm__refunds where status = 'succeeded' group by org_id, order_id
) r on r.org_id = o.org_id and r.order_id = o.id
where w.operation = 'waive'
  and (coalesce(r.duty, 0) < o.duty_minor or coalesce(r.import_tax, 0) < o.import_tax_minor or coalesce(r.customs_fee, 0) < o.customs_fee_minor)

union all
select 'fraud_gate_holds_present', '#' || o.number || ' fulfilment order ' || fo.id, format('fraud evaluation %s (%s, %s) holds, but no live %s hold', e.id, e.state, coalesce(e.decision, '-'), 'fraud:' || e.fraud_provider)
from base.cm__fraud_evaluations e
join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
join base.cm__fulfillment_orders fo on fo.org_id = e.org_id and fo.order_id = e.order_id
where o.status <> 'cancelled' and o.source is distinct from 'shopify' and fo.status not in ('closed', 'cancelled')
  and ((e.state in ('queued', 'submitted', 'failed') and e.hold_until_decision)
    or (e.state = 'decided' and (e.decision is null or e.decision = 'decline' or (e.decision = 'review' and e.hold_until_decision))))
  and not exists (select 1 from base.cm__fulfillment_holds h where h.org_id = fo.org_id and h.fulfillment_order_id = fo.id
    and h.handle = 'fraud:' || e.fraud_provider and h.released_at is null)

union all
select 'fraud_gate_not_auto_fulfilled', '#' || o.number || ' fulfilment ' || f.id, format('fulfilled at %s while fraud evaluation %s (%s, %s) held from %s', f.created_at, e.id, e.state, coalesce(e.decision, '-'),
  case when e.state = 'decided' then e.decided_at else e.created_at end)
from base.cm__fraud_evaluations e
join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
join base.cm__fulfillments f on f.org_id = e.org_id and f.order_id = e.order_id and f.status in ('pending', 'open', 'success')
where ((e.state in ('queued', 'submitted', 'failed') and e.hold_until_decision)
    or (e.state = 'decided' and (e.decision is null or e.decision = 'decline' or (e.decision = 'review' and e.hold_until_decision))))
  and f.created_at > case when e.state = 'decided' then e.decided_at else e.created_at end

union all
select 'order_single_settled_sale', t.org_id || '/' || t.order_id,
  format('%s settled provider sales on one order', count(*))
from base.cm__payment_transactions t
join base.cm__orders o on (o.org_id, o.id) = (t.org_id, t.order_id)
where (t.kind = 'sale' or (o.capture_method <> 'automatic' and o.source is null and t.kind = 'capture'))
  and t.status = 'succeeded' and t.provider <> 'gift_card' and t.edit_allocations is null
  and coalesce(t.provider_event_id, '') not like 'exchange:%'
  -- A pre-order's balance (db/0895) is a second sale by design: one per paid schedule, keyed balance:<schedule id>.
  and coalesce(t.provider_event_id, '') not like 'balance:%'
group by t.org_id, t.order_id
having count(*) > 1

union all
-- ORDER MONEY LEDGER (db/0723, LEDGER-DESIGN v3.2 section 2.3): every ledger rule, prefixed ledger:. It reads only orders the ledger
-- has touched; in step 1 nothing writes the ledger, so it returns no row.
select 'ledger:' || l.rule, '#' || o.number, l.detail::text
from base.cm_money_rule_rows(null, null) l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id

order by 1, 2;
