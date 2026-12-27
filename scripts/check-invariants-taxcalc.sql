-- Cross-row money invariants that need the tax columns of lane taxcalc (db/0725: cm__refunds.return_id and return_tax_credits, cm__return_lines.credit_minor and credit_tax_minor,
-- cm__order_lines.edited_tax_minor). NOT read by src/checkout/invariants.ts and not valid on m1/v1: run it by hand against a database that has db/0725,
--   psql "$DATABASE_URL" -f scripts/check-invariants-taxcalc.sql
-- or let src/checkout/invariants-cross-row-taxcalc.test.ts run it (that test skips itself on a database without the columns). When taxcalc lands, move each rule into
-- scripts/check-invariants.sql, after the three cross-row rules, and delete this file. Same columns as the main script: invariant, ref, detail.
--
-- The main script's three rules run unchanged on this schema. What m1/v1 cannot say, and this schema can: a return's refund records, per returned line, the net amount and the tax
-- it paid back (cm__refunds.return_tax_credits: [{id: return line id, amountMinor, taxMinor, ...}]), and each return line records its gross credit and the tax inside it.
-- The lane writes no refund lines (cm__refund_lines is empty and cm__refunds.tax_minor is 0 on its refunds): the tax it reverses is in cm__refunds.tax_reversal_legs, one entry per
-- Stripe tax transaction: {transaction, amountMinor (gross, as text), lines: [{reference, amountMinor (net), taxMinor}], reversalId?, needsReconciliation?, ...}, and cm__refunds.tax_reversal_id
-- names the last reversal Stripe booked ('not-recorded' when there was none to book). Rules 3 and 4 below read those legs. What is not here: a figure for tax owed back to a customer
-- (a "debt") that the lane's edit balance books wrongly; that waits for the ledger lane, whose money timeline can say what is owed (FABLE-INV1 P2-3).

select 'return_refund_within_return_line_credit' as invariant, '#' || o.number || ' return line ' || rl.id as ref,
  format('credit is %s with %s tax but refunds paid back %s with %s tax', rl.credit_minor, rl.credit_tax_minor, c.gross, c.tax) as detail
from (
  select r.org_id, (credit ->> 'id')::uuid as return_line_id,
    sum((credit ->> 'amountMinor')::bigint + (credit ->> 'taxMinor')::bigint) as gross, sum((credit ->> 'taxMinor')::bigint) as tax
  from base.cm__refunds r
  cross join lateral jsonb_array_elements(case when jsonb_typeof(r.return_tax_credits) = 'array' then r.return_tax_credits else '[]'::jsonb end) credit
  where r.status in ('succeeded', 'pending')
  group by r.org_id, (credit ->> 'id')::uuid
) c
join base.cm__return_lines rl on rl.org_id = c.org_id and rl.id = c.return_line_id
join base.cm__orders o on o.org_id = rl.org_id and o.id = rl.order_id
where rl.credit_minor is not null and (c.gross > rl.credit_minor or c.tax > rl.credit_tax_minor)

union all
-- Across the returns that stand, the tax credited on a line's returned units stays within the tax the line was sold with (or has after an edit).
select 'return_credit_tax_within_line_tax', '#' || o.number || ' line ' || ol.id, format('line was taxed %s (%s after edits) but returns credit %s of tax', ol.tax_minor, ol.edited_tax_minor, t.credited)
from base.cm__order_lines ol
join base.cm__orders o on o.org_id = ol.org_id and o.id = ol.order_id
cross join lateral (
  select coalesce(sum(rl.credit_tax_minor), 0) as credited
  from base.cm__return_lines rl
  join base.cm__returns r on r.org_id = rl.org_id and r.id = rl.return_id
  where rl.org_id = ol.org_id and rl.order_line_id = ol.id and r.status not in ('declined', 'canceled')
) t
where t.credited > greatest(ol.tax_minor, coalesce(ol.edited_tax_minor, 0))

union all
-- The tax legs of the refunds that stand stay within the line they name. A leg line names its order line by `reference` (the order line's tax_reference: the cart line id at checkout,
-- the line's own id for a line an edit added); the net and the tax reversed on all of a reference's legs, added together, may not pass what the line was sold for (net of discount, with
-- its tax), nor what an edit left it with. The sum is the bound, and not the net and the tax each: when the tax rate changed between a sale and an edit, the lane reverses part of a
-- line's money on the earlier sale, at the earlier rate, so a line sold for 2000 and 260 can have legs of 1000 + 210 and 929 + 121, 1929 net and 331 tax, which is the line's 2260 and
-- is right (rate-change-return-tax.test.ts, T8). A reference that several order lines of an order share is judged as one. A leg line whose reference is on no order line (the
-- shipping) is not judged. A refund that failed is not counted.
select 'refund_tax_legs_within_line_value', '#' || o.number || ' line reference ' || b.reference,
  format('lines with this reference were sold for %s with tax (%s after edits) but refund legs reversed %s net and %s tax, %s together', b.placed_net + b.placed_tax, b.edited_net + b.edited_tax, t.net, t.tax, t.net + t.tax)
from (
  select ol.org_id, ol.order_id, ol.tax_reference as reference,
    sum(greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor, 0)) as placed_net,
    sum(case when ol.edited_quantity is null or ol.quantity = 0 then greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor, 0)
        else (greatest(ol.unit_price_minor * ol.quantity - ol.discount_minor, 0) * ol.edited_quantity * 2 + ol.quantity) / (2 * ol.quantity) end) as edited_net,
    sum(ol.tax_minor) as placed_tax, sum(coalesce(ol.edited_tax_minor, ol.tax_minor)) as edited_tax
  from base.cm__order_lines ol
  where ol.tax_reference is not null
  group by ol.org_id, ol.order_id, ol.tax_reference
) b
join base.cm__orders o on o.org_id = b.org_id and o.id = b.order_id
cross join lateral (
  select coalesce(sum((l ->> 'amountMinor')::bigint), 0) as net, coalesce(sum((l ->> 'taxMinor')::bigint), 0) as tax
  from base.cm__refunds r
  cross join lateral jsonb_array_elements(case when jsonb_typeof(r.tax_reversal_legs) = 'array' then r.tax_reversal_legs else '[]'::jsonb end) leg
  cross join lateral jsonb_array_elements(case when jsonb_typeof(leg -> 'lines') = 'array' then leg -> 'lines' else '[]'::jsonb end) l
  where r.org_id = b.org_id and r.order_id = b.order_id and r.status in ('succeeded', 'pending') and l ->> 'reference' = b.reference
) t
where t.net + t.tax > greatest(b.placed_net + b.placed_tax, b.edited_net + b.edited_tax)

union all
-- A refund that took money back and recorded tax legs, and has no tax_reversal_id an hour after it was made, was never settled: the sweep that books the reversals with Stripe
-- (reverseRefundTax) gives every refund it finishes an id ('not-recorded' when Stripe was asked for none), so a row without one is one the sweep could not finish. This is how a
-- reversal that Stripe refuses on every try looks when nothing flags it (FABLE-TAXCALC6 T8 and T9: a return of an edit-added line after the tax rate changed). The hour is the grace
-- for the sweep that has not run yet, counted from when the refund was made (the table keeps no time for its change of status, so a refund that stayed pending past the hour and then
-- succeeded can be named for a sweep or two). A refund that is still pending is not owed a reversal. The lane flags a refusal on the order (needsReconciliation); the row is named all the same,
-- since the flag is one for a person and this is the check that nothing is left in that state.
select 'refund_tax_legs_unsettled', '#' || o.number || ' refund ' || r.id,
  format('refund of %s made %s minutes ago, succeeded, with %s tax legs and no tax reversal id%s', r.amount_minor, (extract(epoch from now() - r.created_at) / 60)::bigint,
    jsonb_array_length(r.tax_reversal_legs), case when exists (select 1 from jsonb_array_elements(r.tax_reversal_legs) leg where leg ->> 'needsReconciliation' = 'true') then ' (Stripe refused a leg)' else '' end)
from base.cm__refunds r
join base.cm__orders o on o.org_id = r.org_id and o.id = r.order_id
where r.status = 'succeeded' and r.tax_reversal_id is null and r.amount_minor <> 0
  and jsonb_typeof(r.tax_reversal_legs) = 'array' and jsonb_array_length(r.tax_reversal_legs) > 0
  and r.created_at < now() - interval '1 hour'

order by 1, 2;
