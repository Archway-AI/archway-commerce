-- Cross-row money invariants that need columns m1/v1 does not have yet, written for the schema of lane mq7f2 (db/0710 refund_lines.tax_minor, db/0713 cm__gov_requests.return_line_amounts).
-- NOT read by src/checkout/invariants.ts and not valid on m1/v1: run it by hand against a database that has those migrations,
--   psql "$DATABASE_URL" -f scripts/check-invariants-mq7f2.sql
-- or let src/checkout/invariants-cross-row-mq7f2.test.ts run it (that test skips itself on a database without the columns). When mq7f2 lands, move each rule
-- into scripts/check-invariants.sql, after the three cross-row rules, and delete this file. Same columns as the main script: invariant, ref, detail.
--
-- The three rules of the main script (refund_line_within_line_value, tax_reversed_within_tax_collected, unit_refunded_or_returned_once) run unchanged on this schema.
-- What m1/v1 cannot say, and this schema can:
--   1. tax reversed per line: cm__refund_lines.tax_minor against the line's own tax (m1/v1 stores reversed tax per refund only);
--      An order can carry its tax only at order level (a session that listed no line taxes: its lines have tax 0 and refunds of them draw on the order's goods tax, the tax less
--      the tax on shipping). Such tax is added to a line's allowance, and refund_line_tax_within_order_goods_tax holds the order as a whole to its goods tax.
--      (First run on lane mq7f2's pressure and refund suites found exactly that shape in src/orders/refund-lines.test.ts: a line with tax 0 and 84 of tax reversed on it.
--      The order had 84 of goods tax and no line had it, so that is not a double refund, and the rule was given the order-level pool instead of left to flag it.)
--   2. money assigned to a line by a return's refund: a return's refund keeps no refund lines, it keeps what each returned line was credited in the request's
--      return_line_amounts (gross, tax included), so a line's money is those credits plus the line refunds that are not a return's own. A credit counts only for the part
--      of the request that is paid: the request's refund rows that are succeeded or pending, as a share of the amount asked (the lane's own reading, shareCredit in
--      orders/return-refund-balance.ts), so a return whose refund failed credits its lines nothing and one that Stripe paid in part credits the share it paid.
--   3. a refund of units an order edit had already taken off the order (unit_refunded_after_an_edit_removed_it). It counts only refunds written after the edit, in the order of
--      cm__refunds.write_seq and cm__order_edits.write_seq (db/0517), so it needs that file too.
--
-- Overlaps. return_refunds_within_money_for_goods_back (scripts/check-invariants.sql) judges the order as a whole, and only an order with an exchange, no tax, no edit and no
-- refund that did not come through a return; the rules here judge one line at a time and skip nothing for those reasons. They share the return link and no rule is the same twice.

with return_refunds as (
  -- Same link as the main script: the refund rows of a cm.payment.refund request that names a return. The request is kept, to read what its credits are worth.
  select q.org_id, q.id as request_id, r.id as refund_id
  from base.cm__gov_requests q
  join base.cm__refunds r on r.org_id = q.org_id and r.id = q.id
  where q.action = 'cm.payment.refund' and q.params ? 'returnId'
  union
  select q.org_id, q.id, r.id
  from base.cm__gov_requests q
  join base.cm__payment_transactions pt on pt.org_id = q.org_id and pt.provider_event_id = q.id::text and pt.kind = 'refund'
  join base.cm__refunds r on r.org_id = pt.org_id and r.gift_transaction_id = pt.id
  where q.action = 'cm.payment.refund' and q.params ? 'returnId'
  union
  select q.org_id, q.id, (leg ->> 'refundId')::uuid
  from base.cm__gov_requests q
  join base.cm__refund_plans p on p.org_id = q.org_id and p.request_id = q.id
  cross join lateral jsonb_array_elements(case when jsonb_typeof(p.result -> 'allocation') = 'array' then p.result -> 'allocation' else '[]'::jsonb end) leg
  where q.action = 'cm.payment.refund' and q.params ? 'returnId' and leg ->> 'refundId' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
), request_paid as (
  -- What a return refund request took back: its refund rows that are succeeded or pending (a failed row gave its money back to the order).
  select x.org_id, x.request_id, sum(f.amount_minor) as paid
  from (select distinct org_id, request_id, refund_id from return_refunds) x
  join base.cm__refunds f on f.org_id = x.org_id and f.id = x.refund_id and f.status in ('succeeded', 'pending')
  group by x.org_id, x.request_id
), return_credits as (
  -- What each order line was credited by the return refunds that took money back: the credits the executed request recorded, in the share of the amount asked that was paid.
  select ol.org_id, ol.id as order_line_id,
    sum(case when asked.amount is null then c.credit else (c.credit * least(p.paid, asked.amount)) / asked.amount end)::bigint as credited
  from base.cm__gov_requests q
  join request_paid p on p.org_id = q.org_id and p.request_id = q.id
  cross join lateral (select nullif((q.params ->> 'amountMinor')::bigint, 0) as amount) asked
  cross join lateral (select e.key as line_id, e.value::bigint as credit from jsonb_each_text(q.return_line_amounts) e) c
  join base.cm__order_lines ol on ol.org_id = q.org_id and ol.id::text = c.line_id
  where q.action = 'cm.payment.refund' and q.status = 'executed' and q.return_line_amounts is not null
  group by ol.org_id, ol.id
), line_value as (
  -- What an order line is worth before its tax: the greater of the line as sold and the line as an order edit left it, so an edit that raised the quantity (paid for) makes the line worth
  -- its new units (INV3, FABLE-INV2 B1, lesson 43: the same bound as scripts/check-invariants.sql refund_line_within_line_value and the unit rules). A cut does not lower it: a refund made
  -- before the cut was right. A raised line is worth what src/orders/edit.ts lineNetAt says: the units at their price, less the placed discount scaled to the new quantity (rounded down)
  -- and less the discount the edit gave the line.
  select ol.org_id, ol.id as order_line_id,
    greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor,
      case when ol.edited_quantity > ol.quantity and ol.quantity > 0
        then ol.unit_price_minor * ol.edited_quantity - (ol.discount_minor * ol.edited_quantity) / ol.quantity - ol.edit_discount_minor end) as net
  from base.cm__order_lines ol
), cut_edit as (
  -- The first order edit that cut a line (a change whose toQuantity is below its fromQuantity), in the order the writes happened: its write_seq (db/0517), null counted as 0 because a row from before that
  -- file was written before every numbered one. Nothing is read from created_at: a refund's is the transaction's start on the database clock and an edit's is the application's, so two of them cannot be ordered.
  -- The first, not the last (INV4, VINV3 finding 3): an order cut twice has given back what both cuts were worth (given_back adds every edit), so the refunds to set against it are all that came after the
  -- first cut. Counted from the last cut, a refund of the first cut's balance is left out of the loose money while its give-back stays in, and a line refund of the cut units hides in the gap.
  select e.org_id, e.order_id, min(coalesce(e.write_seq, 0)) as seq
  from base.cm__order_edits e
  where exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(e.changes) = 'array' then e.changes else '[]'::jsonb end) c
    where (c ->> 'toQuantity') ~ '^[0-9]+$' and (c ->> 'fromQuantity') ~ '^[0-9]+$' and (c ->> 'toQuantity')::int < (c ->> 'fromQuantity')::int)
  group by e.org_id, e.order_id
), order_unassigned_tax as (
  -- An order that came with only an order-level tax figure (no line has its share, as when the session listed no line taxes) has goods tax that sits on no line; refunds of its
  -- lines draw that tax from the order. This is the part of the goods tax (the order's tax less the tax on shipping) that its lines do not carry.
  select o.org_id, o.id as order_id,
    greatest(o.tax_minor - coalesce(o.shipping_tax_minor, 0) - (select coalesce(sum(l.tax_minor), 0) from base.cm__order_lines l where l.org_id = o.org_id and l.order_id = o.id), 0) as unassigned
  from base.cm__orders o
)
select 'refund_line_tax_within_line_tax' as invariant, '#' || o.number || ' line ' || ol.id as ref,
  format('line was taxed %s (and %s of the order''s tax is on no line) but refund lines reversed %s of it', ol.tax_minor, u.unassigned, t.reversed) as detail
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (select unassigned from order_unassigned_tax x where x.org_id = o.org_id and x.order_id = o.id) u
cross join lateral (
  select coalesce(sum(rl.tax_minor), 0) as reversed
  from base.cm__refund_lines rl
  join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status in ('succeeded', 'pending')
) t
where t.reversed > ol.tax_minor + u.unassigned

union all
-- The tax that refund lines reverse and the tax that return refunds credited, over all of an order's lines, stays within the tax the order charged on its goods (its tax less the tax on
-- shipping). This is the bound for an order that carries its tax only at order level (no line has its share), where the per-line rule above has no figure to hold a line to, and the
-- only bound that sees a return's credit: a return's refund keeps no refund lines and no tax figure, only a gross credit per line, so its tax is taken as the line's share of that
-- credit (the credit times the line's tax over what the line is worth with its tax, rounded down: a figure that is never above what was credited, so a row here is not a rounding).
select 'refund_line_tax_within_order_goods_tax', '#' || o.number,
  format('order charged %s tax on goods but refund lines reversed %s and return refunds credited at least %s of it', o.tax_minor - coalesce(o.shipping_tax_minor, 0), t.reversed, c.credited_tax)
from base.cm__orders o
cross join lateral (
  select coalesce(sum(rl.tax_minor), 0) as reversed
  from base.cm__order_lines l
  join base.cm__refund_lines rl on rl.org_id = l.org_id and rl.order_line_id = l.id
  join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where l.org_id = o.org_id and l.order_id = o.id and r.status in ('succeeded', 'pending')
    and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)
) t
cross join lateral (
  select coalesce(sum(case when v.total > 0 then (rc.credited * ol.tax_minor) / v.total else 0 end), 0) as credited_tax
  from base.cm__order_lines ol
  join return_credits rc on rc.org_id = ol.org_id and rc.order_line_id = ol.id
  join line_value lv on lv.org_id = ol.org_id and lv.order_line_id = ol.id
  cross join lateral (select lv.net + ol.tax_minor as total) v
  where ol.org_id = o.org_id and ol.order_id = o.id
) c
where t.reversed + c.credited_tax > o.tax_minor - coalesce(o.shipping_tax_minor, 0)

union all
-- A line's money out, in minor units with its tax: what line refunds took (amount and tax, a return's own refund left out) plus what executed return refunds credited it,
-- stays within what the line was sold for, net of its discount, with its tax. A request's credits count in the share of the amount asked that its refund rows paid (see return_credits):
-- a return refund that failed credits nothing, and one that Stripe took in part credits that share. A row here is still a lead to read in cm__gov_requests.return_line_amounts.
select 'line_money_incl_return_credits_within_line_value', '#' || o.number || ' line ' || ol.id,
  format('line is worth %s with its tax (and %s of the order''s tax is on no line), line refunds took %s and return refunds credited %s', lv.net + ol.tax_minor, u.unassigned, d.taken, c.credited)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
join line_value lv on lv.org_id = ol.org_id and lv.order_line_id = ol.id
cross join lateral (select unassigned from order_unassigned_tax x where x.org_id = o.org_id and x.order_id = o.id) u
cross join lateral (
  select coalesce(sum(rl.amount_minor + rl.tax_minor), 0) as taken
  from base.cm__refund_lines rl
  join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status in ('succeeded', 'pending')
    and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)
) d
cross join lateral (select coalesce((select rc.credited from return_credits rc where rc.org_id = ol.org_id and rc.order_line_id = ol.id), 0) as credited) c
where d.taken + c.credited > lv.net + ol.tax_minor + u.unassigned

union all
-- A unit is not both exchanged and paid back. The main script counts a return's units only once that return has been refunded, because a return that nothing has paid back
-- takes no money. A return that is an exchange is paid by the exchange instead (the units it received are credited to the exchange, there is no cm.payment.refund request to
-- find), so its received units count here, beside the line refunds that are not a return's own. Needs db/0700 (cm__return_exchange_lines), which the lane has before db/0710.
select 'unit_exchanged_or_refunded_once', '#' || o.number || ' line ' || ol.id,
  format('%s sold (%s after edits), %s received on exchange returns and %s on refunds that are not a return''s own', ol.quantity, coalesce(ol.edited_quantity, ol.quantity), ret.units, dir.units)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (
  select coalesce(sum(rl.received_quantity), 0) as units from base.cm__return_lines rl
  join base.cm__returns r on r.org_id = rl.org_id and r.id = rl.return_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status not in ('declined', 'canceled')
    and exists (select 1 from base.cm__return_exchange_lines x where x.org_id = r.org_id and x.return_id = r.id)
) ret
cross join lateral (
  select coalesce(sum(f.quantity), 0) as units from base.cm__refund_lines f
  join base.cm__refunds r on r.org_id = f.org_id and r.id = f.refund_id
  where f.org_id = ol.org_id and f.order_line_id = ol.id and r.status in ('succeeded', 'pending')
    and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)
) dir
where ret.units > 0 and ret.units + dir.units > greatest(ol.quantity, coalesce(ol.edited_quantity, ol.quantity))

union all
-- A refund of units that an order edit had already taken off the order, when the edit's own money has been paid back another way. An edit that cuts a line gives back what the cut units were
-- worth (the order's balance turns to refundable), and a person settles it with a refund: by amount, or by refund lines naming the cut units. Either pays the cut units once. Refund lines
-- that take more than the units left on the line are worth, after the money the edit gave back has gone out as refunds that name no line, pay the cut units a second time: an edit that cuts 3
-- units to 1 and refunds 2000 by amount, and then a line refund of all 3 units, paid 2000 for the two units that no longer exist (the unit rule of the main script cannot see it: 3 units
-- are no more than the 3 sold).
-- Only refunds written after the edit are counted, both the refund lines and the refunds that name no line (INV3, FABLE-INV2 B2): a refund made before the cut paid the units, and the edit
-- then found nothing more to give back, so a goodwill refund before the cut, or lines that refunded two units before the cut took them off, are not named. After and before are the order of
-- write_seq (db/0517), the number both tables take from one sequence when a row is inserted, which for one order is the order of its lock: the edit commit and the refund's first step both
-- insert while they hold the order's lock. created_at cannot say it (a refund's is the transaction's start, an edit's is the application's clock; lesson 39), and a refund's id is the governed
-- request's, made before the lock and for a held request hours before it. The edit is the first one that cut a line (cut_edit). A row written before db/0517 has no number and counts as the lowest,
-- so an order whose refunds and edit all pre-date that file is not judged (nothing in it can be placed against the edit), and an old edit with a numbered refund after it is.
-- Read as a lead: a refund by amount that the shop meant as goodwill, and not as the edit's balance, is counted as the balance when it came after the edit, since no row says which it was.
-- Money: the edit gave back what the order was charged less what it is charged now (captured less the placed total, the exchange balances and every edit's difference). Loose money is what live
-- refunds written after the edit paid beyond the shipping they refunded, the lines they name and the return refunds (which are assigned to lines).
select 'unit_refunded_after_an_edit_removed_it', '#' || o.number,
  format('an order edit gave back %s, refunds written after it that name no line took %s of it, and refund lines written after it took %s more than the units left on the cut lines are worth', rel.given_back, loose.amount, e.excess)
from base.cm__orders o
join cut_edit ce on ce.org_id = o.org_id and ce.order_id = o.id
cross join lateral (
  select greatest(o.captured_minor - (o.total_minor + o.exchange_paid_minor + coalesce((select sum(x.price_difference_minor) from base.cm__order_edits x where x.org_id = o.org_id and x.order_id = o.id), 0)), 0) as given_back
) rel
cross join lateral (
  select coalesce(sum(greatest(taken.amount - ((greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor + ol.tax_minor, 0) * ol.edited_quantity * 2 + ol.quantity) / (2 * ol.quantity)), 0)), 0) as excess
  from base.cm__order_lines ol
  cross join lateral (
    select coalesce(sum(rl.amount_minor + rl.tax_minor), 0) as amount
    from base.cm__refund_lines rl join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
    where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status in ('succeeded', 'pending') and coalesce(r.write_seq, 0) > ce.seq
      and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)
  ) taken
  where ol.org_id = o.org_id and ol.order_id = o.id and ol.quantity > 0 and ol.edited_quantity is not null and ol.edited_quantity < ol.quantity
) e
cross join lateral (
  select greatest(
    coalesce((select sum(r.amount_minor - r.shipping_minor) from base.cm__refunds r where r.org_id = o.org_id and r.order_id = o.id and r.status in ('succeeded', 'pending') and coalesce(r.write_seq, 0) > ce.seq
        and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)), 0)
    - coalesce((select sum(rl.amount_minor + rl.tax_minor) from base.cm__order_lines l
        join base.cm__refund_lines rl on rl.org_id = l.org_id and rl.order_line_id = l.id
        join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
        where l.org_id = o.org_id and l.order_id = o.id and r.status in ('succeeded', 'pending') and coalesce(r.write_seq, 0) > ce.seq
          and not exists (select 1 from return_refunds x where x.org_id = r.org_id and x.refund_id = r.id)), 0), 0) as amount
) loose
where e.excess > greatest(rel.given_back - loose.amount, 0)

order by 1, 2;
