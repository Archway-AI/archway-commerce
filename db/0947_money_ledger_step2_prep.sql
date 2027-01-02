-- migrate: deploy=expand
-- 0947: Order money ledger Step 2A entry conditions (docs/money-ledger-step1.md):
--   1. Widen cm_ome_quantity on base.cm__order_money_entries so return-tied line reserve/unreserve/refund
--      cells carry claimed unit quantity (Entry Condition 5, allowing amount_minor = 0 for 100%-discounted units).
--   2. Update base.cm_money_rule_rows to add per-return unit overclaim accounting in P1d (Entry Condition 8)
--      and the three reverse-direction monitoring branches (P1b_edit_entry_without_edit,
--      P1c_refund_cells_without_refund, P1e_payment_entry_without_txn), preserving the P11_status
--      additions from db/0863 and db/0895 and pinning search_path = pg_catalog, pg_temp.
-- Replay-safe: drops and re-validates cm_ome_quantity atomically and replaces cm_money_rule_rows.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__order_money_entries
  DROP CONSTRAINT IF EXISTS cm_ome_quantity;
ALTER TABLE base.cm__order_money_entries
  ADD CONSTRAINT cm_ome_quantity CHECK ((quantity IS NOT NULL) = (target = 'line' AND (
    kind IN ('sale','edit_change','units_refunded','return_credit','expected_return_credit','exchange_line')
    OR (kind IN ('reserve','unreserve','refund') AND return_id IS NOT NULL)))) NOT VALID;
ALTER TABLE base.cm__order_money_entries
  VALIDATE CONSTRAINT cm_ome_quantity;

ALTER TABLE base.cm__money_commands
  ADD COLUMN IF NOT EXISTS shop_exchange_rate numeric(20,10),
  ADD COLUMN IF NOT EXISTS shop_anchor_total_minor bigint,
  ADD COLUMN IF NOT EXISTS shop_anchor_shop_minor bigint;
ALTER TABLE base.cm__money_commands
  DROP CONSTRAINT IF EXISTS cm_mc_shop_conversion;
ALTER TABLE base.cm__money_commands
  ADD CONSTRAINT cm_mc_shop_conversion CHECK (
    (shop_exchange_rate IS NULL OR shop_exchange_rate > 0)
    AND (shop_anchor_total_minor IS NULL) = (shop_anchor_shop_minor IS NULL)
    AND (shop_anchor_total_minor IS NULL OR (
      shop_anchor_total_minor <> 0 AND shop_anchor_shop_minor <> 0
      AND (shop_anchor_total_minor > 0) = (shop_anchor_shop_minor > 0)))
    AND NOT (shop_exchange_rate IS NOT NULL AND shop_anchor_total_minor IS NOT NULL)
  ) NOT VALID;
ALTER TABLE base.cm__money_commands
  VALIDATE CONSTRAINT cm_mc_shop_conversion;

CREATE OR REPLACE FUNCTION base.cm_money_rule_rows(p_org uuid, p_order uuid)
RETURNS TABLE (rule text, org_id uuid, order_id uuid, detail jsonb)
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $rules$
select v.rule, v.org_id, v.order_id, v.detail from (
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P8_command_row' as rule, e.org_id, e.order_id, e.group_seq
from base.cm_money_entries_of(p_org, p_order) e
left join base.cm__money_commands m on m.org_id = e.org_id and m.order_id = e.order_id and m.group_key = e.group_key
where e.seq = e.group_seq and (m.group_key is null or m.command_hash <> e.command_hash or m.first_seq is distinct from e.group_seq)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P8_command_without_group' as rule, m.org_id, m.order_id, m.group_key, m.first_seq
from base.cm__money_commands m
left join base.cm_money_entries_of(p_org, p_order) e on e.org_id = m.org_id and e.order_id = m.order_id and e.seq = m.first_seq
where (m.first_seq is null and exists (select 1 from base.cm_money_entries_of(p_org, p_order) x
                                       where x.org_id = m.org_id and x.order_id = m.order_id and x.group_key = m.group_key))
   or (m.first_seq is not null and (e.seq is null or e.group_seq <> e.seq or e.group_key <> m.group_key
                                    or e.command_hash <> m.command_hash))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1a_order_total' as rule, o.org_id, o.id as order_id, coalesce(sum(e.amount_minor), 0) as ledger, o.total_minor as stored
from base.cm__orders o left join e on e.org_id = o.org_id and e.order_id = o.id and e.kind in ('sale','edit_change','exchange_line')
where (exists (select 1 from e x where x.org_id = o.org_id and x.order_id = o.id)
       or exists (select 1 from base.cm__money_commands m where m.org_id = o.org_id and m.order_id = o.id))
  and (p_org is null or o.org_id = p_org) and (p_order is null or o.id = p_order)
group by o.org_id, o.id, o.total_minor having coalesce(sum(e.amount_minor), 0) <> o.total_minor
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1b_edit' as rule, d.org_id, d.order_id, d.id as edit_id, coalesce(sum(e.amount_minor), 0) as ledger, d.price_difference_minor as stored
from base.cm__order_edits d left join e on e.org_id = d.org_id and e.order_id = d.order_id and e.kind = 'edit_change'
                                        and e.source_kind = 'edit' and e.source_id = d.id::text
group by d.org_id, d.order_id, d.id, d.price_difference_minor having coalesce(sum(e.amount_minor), 0) <> d.price_difference_minor
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1b_edit_entry_without_edit' as rule, e.org_id, e.order_id, e.source_id
from e
where e.kind = 'edit_change' and e.source_kind = 'edit'
  and not exists (select 1 from base.cm__order_edits d where d.org_id = e.org_id and d.order_id = e.order_id and d.id::text = e.source_id)
group by e.org_id, e.order_id, e.source_id
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1c_refund' as rule, r.org_id, r.order_id, r.id as refund_id, coalesce(-sum(e.amount_minor), 0) as ledger, r.amount_minor as stored
from base.cm__refunds r left join e on e.org_id = r.org_id and e.order_id = r.order_id and e.kind = 'refund'
                                    and e.source_kind = 'refund' and e.source_id = r.id::text
where r.status = 'succeeded'
group by r.org_id, r.order_id, r.id, r.amount_minor having coalesce(-sum(e.amount_minor), 0) <> r.amount_minor
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1c_refund_cells_without_refund' as rule, e.org_id, e.order_id, e.source_id
from e
where e.kind = 'refund' and e.source_kind = 'refund'
group by e.org_id, e.order_id, e.source_id
having (sum(e.amount_minor) <> 0 or coalesce(sum(e.quantity), 0) <> 0)
  and not exists (
    select 1 from base.cm__refunds r
    where r.org_id = e.org_id and r.order_id = e.order_id and r.id::text = e.source_id
      and (r.status = 'succeeded'
           or (r.status = 'pending' and exists (
                 select 1 from e x
                 where x.org_id = e.org_id and x.order_id = e.order_id
                   and x.kind = 'reserve' and x.source_kind = 'refund'
                   and x.source_id = e.source_id
                   and not exists (select 1 from e u
                                   where u.org_id = x.org_id and u.order_id = x.order_id
                                     and u.reverses_seq = x.seq)))))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
u as (select * from e where kind = 'units_refunded' and target = 'line' and reverses_seq is null
        and not exists (select 1 from e x where x.org_id = e.org_id and x.order_id = e.order_id and x.reverses_seq = e.seq)),
l as (select rl.* from base.cm__refund_lines rl join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
      where r.status <> 'failed'),
-- cm__refund_lines holds the cash share and the value apart (refund.ts:606-616, 678-686): amount_minor is the merchandise net PAID and
-- tax_minor the tax paid with it, which a restocking fee or a partial payout leaves below the units' value; subtotal_minor is the units'
-- value net of tax (v). A line written before subtotal_minor existed (db/0710) holds 0 there: when amount_minor is positive, its
-- amount_minor stands for the value.
m as (select l.org_id, l.order_id, l.refund_id, l.order_line_id, l.quantity, l.amount_minor,
             case when l.subtotal_minor = 0 and l.amount_minor > 0 then l.amount_minor else l.subtotal_minor end as v, l.tax_minor as t,
             count(u.seq) as n,
             coalesce(-sum(u.quantity), 0) as q, coalesce(-sum(u.amount_minor - u.tax_minor - u.included_tax_minor), 0) as a
      from l left join u on u.org_id = l.org_id and u.order_id = l.order_id and u.source_id = l.refund_id::text
                        and u.line_id = l.order_line_id
      group by 1, 2, 3, 4, 5, 6, 7, 8),
-- the cash a refund has on a line, tax included: its refund cells (with their reversals) and its reservations not yet released or
-- booked. Gross, because a cell's tax part follows the tender's tax owner, not the line's tax (a manual payment carries none).
cs as (select c.org_id, c.order_id, c.source_id, c.line_id,
              sum(case when c.kind = 'refund' then -c.amount_minor else c.amount_minor end) as cash
       from e c where c.kind in ('refund','reserve','unreserve') and c.target = 'line'
       group by 1, 2, 3, 4),
-- the units each refund's return-tied cells claim per return (step 2A entry conditions 5 & 8)
rq as (select c.org_id, c.order_id, c.source_id, c.line_id, c.return_id,
              sum(case when c.kind = 'refund' then -c.quantity else c.quantity end) as units
       from e c where c.kind in ('refund','reserve','unreserve') and c.target = 'line' and c.return_id is not null
       group by 1, 2, 3, 4, 5),
rqs as (select org_id, order_id, source_id, line_id, sum(units) as units
        from rq group by 1, 2, 3, 4),
-- the returns a refund's cells on a line name
nr as (select distinct c.org_id, c.order_id, c.source_id, c.line_id, c.return_id
       from e c where c.kind in ('refund','reserve') and c.target = 'line' and c.return_id is not null),
-- amounts are net of tax: cm__refund_lines amounts are merchandise net (refund.ts paidLines, db/0712), as P1f compares shipping net
-- the return credit (units, amount) of the returns this refund's cells on the line name: the claimed remainder must fit in it (P5)
rc as (select m.org_id, m.order_id, m.refund_id, m.order_line_id,
              coalesce(-sum(x.quantity), 0) as units, coalesce(-sum(x.amount_minor - x.tax_minor - x.included_tax_minor), 0) as credit
       from m join e x on x.org_id = m.org_id and x.order_id = m.order_id and x.kind = 'return_credit' and x.line_id = m.order_line_id
                      and x.return_id in (select c.return_id from e c where c.org_id = m.org_id and c.order_id = m.order_id
                                          and c.kind in ('refund','reserve') and c.source_id = m.refund_id::text
                                          and c.target = 'line' and c.line_id = m.order_line_id and c.return_id is not null)
       group by 1, 2, 3, 4)
-- A refund line claims units: its ordinary units_refunded entry (at most one) and, for the rest, units a return received that the
-- refund's cells on the line name. The line is right when:
--   every claimed unit has a booked entry: the ordinary entry's units and value match the line's, or the units beyond it fit in the
--   units of the returns the cells name, and their value (v less the entry's) in those returns' credit, and the return-tied cells carry
--   quantity summing to the units beyond the ordinary entry (even when amount_minor is 0);
--   the amount paid matches the booked cash: amount_minor plus tax_minor equals the cash the refund has on the line;
--   the amount paid never exceeds the value of the claimed units: amount_minor <= v.
select 'P1d_refund_line_without_entry' as rule, m.org_id, m.order_id, m.refund_id, m.order_line_id, m.n as matches
from m left join cs on cs.org_id = m.org_id and cs.order_id = m.order_id and cs.source_id = m.refund_id::text and cs.line_id = m.order_line_id
left join rqs on rqs.org_id = m.org_id and rqs.order_id = m.order_id and rqs.source_id = m.refund_id::text and rqs.line_id = m.order_line_id
where not (m.n <= 1 and m.q <= m.quantity and m.amount_minor + m.t = coalesce(cs.cash, 0) and m.amount_minor <= m.v
           and m.quantity - m.q = coalesce(rqs.units, 0)
           and ((m.q = m.quantity and m.v = m.a)
                or (m.q < m.quantity and m.v - m.a >= 0
                    and exists (select 1 from rc where rc.org_id = m.org_id and rc.order_id = m.order_id and rc.refund_id = m.refund_id
                       and rc.order_line_id = m.order_line_id
                       and m.quantity - m.q <= rc.units and m.v - m.a <= rc.credit))))
union all
-- the claims of every refund of a line together fit in the line's return credit (units and net), not each refund's apart
select 'P1d_claims_beyond_return_credit', m.org_id, m.order_id, null, m.order_line_id, sum(greatest(m.quantity - m.q, 0))
from m
group by m.org_id, m.order_id, m.order_line_id
having sum(greatest(m.quantity - m.q, 0)) > (select coalesce(-sum(x.quantity), 0) from e x where x.org_id = m.org_id and x.order_id = m.order_id
                                             and x.kind = 'return_credit' and x.line_id = m.order_line_id)
    or sum(greatest(m.v - m.a, 0)) > (select coalesce(-sum(x.amount_minor - x.tax_minor - x.included_tax_minor), 0) from e x
                                                 where x.org_id = m.org_id and x.order_id = m.order_id
                                                   and x.kind = 'return_credit' and x.line_id = m.order_line_id)
union all
-- claims count against the returns the booked cells name, not every return of the line: for the returns one refund names on a line,
-- the claims of every refund whose cells name only those returns fit in their credit (units and value). Units claimed never exceed the
-- units the named returns received, though another return of the line received more.
select distinct 'P1d_claims_beyond_return_credit', a.org_id, a.order_id, null::uuid, a.order_line_id, k.units
from m a
cross join lateral (
  select sum(greatest(b.quantity - b.q, 0)) as units, sum(greatest(b.v - b.a, 0)) as value from m b
  where b.org_id = a.org_id and b.order_id = a.order_id and b.order_line_id = a.order_line_id
    and exists (select 1 from nr x where x.org_id = b.org_id and x.order_id = b.order_id and x.source_id = b.refund_id::text and x.line_id = b.order_line_id)
    and not exists (select 1 from nr x where x.org_id = b.org_id and x.order_id = b.order_id and x.source_id = b.refund_id::text and x.line_id = b.order_line_id
                      and x.return_id not in (select y.return_id from nr y where y.org_id = a.org_id and y.order_id = a.order_id
                                                and y.source_id = a.refund_id::text and y.line_id = a.order_line_id))) k
cross join lateral (
  select coalesce(-sum(x.quantity), 0) as units, coalesce(-sum(x.amount_minor - x.tax_minor - x.included_tax_minor), 0) as credit from e x
  where x.org_id = a.org_id and x.order_id = a.order_id and x.kind = 'return_credit' and x.line_id = a.order_line_id
    and x.return_id in (select y.return_id from nr y where y.org_id = a.org_id and y.order_id = a.order_id
                          and y.source_id = a.refund_id::text and y.line_id = a.order_line_id)) r
where k.units > r.units or k.value > r.credit
union all
-- per-return unit accounting (step 2A entry condition 8): units claimed through each return, summed over all refunds
-- that name it, never exceed what that return received on the line (nor go negative).
select 'P1d_claims_beyond_return_credit', rq.org_id, rq.order_id, null::uuid, rq.line_id, sum(rq.units)
from rq
group by rq.org_id, rq.order_id, rq.line_id, rq.return_id
having sum(rq.units) < 0
    or sum(rq.units) > (select coalesce(-sum(x.quantity), 0) from e x
                        where x.org_id = rq.org_id and x.order_id = rq.order_id
                          and x.kind = 'return_credit' and x.line_id = rq.line_id
                          and x.return_id = rq.return_id)
union all
select 'P1d_entry_without_refund_line', u.org_id, u.order_id, null, u.line_id, u.seq
from u where not exists (select 1 from l where l.org_id = u.org_id and l.order_id = u.order_id
                         and l.refund_id::text = u.source_id and l.order_line_id = u.line_id)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1f_refund_shipping' as rule, r.org_id, r.order_id, r.id as refund_id,
       coalesce(-sum(u.amount_minor - u.tax_minor - u.included_tax_minor), 0) as ledger, r.shipping_minor as stored
from base.cm__refunds r
left join e u on u.org_id = r.org_id and u.order_id = r.order_id and u.kind = 'units_refunded' and u.target = 'shipping'
             and u.source_id = r.id::text and u.reverses_seq is null
             and not exists (select 1 from e x where x.org_id = u.org_id and x.order_id = u.order_id and x.reverses_seq = u.seq)
where r.status <> 'failed'
group by r.org_id, r.order_id, r.id, r.shipping_minor
having coalesce(-sum(u.amount_minor - u.tax_minor - u.included_tax_minor), 0) <> r.shipping_minor
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1e_payment' as rule, p.org_id, p.order_id, p.id, coalesce(sum(e.amount_minor), 0) as ledger, p.amount_minor as stored
from base.cm__payment_transactions p left join e on e.org_id = p.org_id and e.order_id = p.order_id and e.kind = 'payment'
                                                and e.source_kind = 'payment_txn' and e.source_id = p.id::text
where p.status = 'succeeded' and p.kind in ('sale','capture','manual')
group by p.org_id, p.order_id, p.id, p.amount_minor having coalesce(sum(e.amount_minor), 0) <> p.amount_minor
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P1e_payment_entry_without_txn' as rule, e.org_id, e.order_id, e.source_id
from e
where e.kind = 'payment' and e.source_kind = 'payment_txn'
  and not exists (select 1 from base.cm__payment_transactions p
                  where p.org_id = e.org_id and p.order_id = e.order_id and p.id::text = e.source_id
                    and p.status = 'succeeded' and p.kind in ('sale','capture','manual'))
group by e.org_id, e.order_id, e.source_id
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order) where book in ('cash','reservation')),
t as (
  select org_id, order_id, null::text as tender_ref,
         sum(case when book = 'cash' then amount_minor else -amount_minor end) as refundable
  from e group by org_id, order_id
  union all
  select org_id, order_id, tender_ref, sum(case when book = 'cash' then amount_minor else -amount_minor end)
  from e where tender_ref is not null group by org_id, order_id, tender_ref)
select case when t.tender_ref is null then 'P2_order' else 'P2_tender' end as rule, t.* from t
where t.refundable < 0
  and not exists (select 1 from base.cm__money_flags f where f.org_id = t.org_id and f.order_id = t.order_id
                  and f.rule = 'refund_beyond_captured' and (f.closed_seq is null or f.resolution in ('accepted','written_off')))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P3_mirror' as rule, r.org_id, r.order_id, r.seq, r.reverses_seq
from e r left join e x on x.org_id = r.org_id and x.order_id = r.order_id and x.seq = r.reverses_seq
where r.reverses_seq is not null and (
  x.seq is null or x.seq >= r.seq or x.reverses_seq is not null or x.kind in ('concession','concession_return')
  or not (r.kind = x.kind or (r.kind = 'unreserve' and x.kind = 'reserve'))
  -- the planner's mirrored fields (src/money/ledger.ts MIRROR), and shop_run
  or (r.target, r.line_id, r.tender, r.tender_ref, r.stripe_refundable, r.destination, r.destination_ref, r.tax_owner, r.tax_txn,
      r.tax_ref, r.scope_seq, r.return_id, r.return_generation, r.request_id, r.base_request_id, r.shop_run, r.source_kind, r.source_id)
     is distinct from
     (x.target, x.line_id, x.tender, x.tender_ref, x.stripe_refundable, x.destination, x.destination_ref, x.tax_owner, x.tax_txn,
      x.tax_ref, x.scope_seq, x.return_id, x.return_generation, x.request_id, x.base_request_id, x.shop_run, x.source_kind, x.source_id)
  or r.amount_minor <> -x.amount_minor or r.tax_minor <> -x.tax_minor or r.included_tax_minor <> -x.included_tax_minor
  or r.quantity is distinct from -x.quantity
  or r.shop_amount_minor is distinct from -x.shop_amount_minor or r.shop_tax_minor is distinct from -x.shop_tax_minor)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
l as (
  select org_id, order_id, coalesce(line_id::text, 'shipping') as line,
    coalesce(sum(quantity) filter (where book = 'value'), 0) as units,
    coalesce(sum(amount_minor) filter (where book = 'value'), 0) as value,
    coalesce(sum(amount_minor) filter (where book = 'value' and amount_minor > 0 and reverses_seq is null
                                       and kind in ('sale','edit_change','exchange_line','fee')), 0) as collected,
    coalesce(sum(tax_minor) filter (where book = 'value' and amount_minor > 0 and reverses_seq is null
                                    and kind in ('sale','edit_change','exchange_line','fee')), 0) as collected_tax,
    coalesce(sum(included_tax_minor) filter (where book = 'value' and amount_minor > 0 and reverses_seq is null
                                             and kind in ('sale','edit_change','exchange_line','fee')), 0) as collected_incl,
    coalesce(sum(case when book = 'cash' then -amount_minor else amount_minor end)
             filter (where kind in ('refund','dispute_loss','reserve','unreserve')), 0) as out,
    coalesce(sum(case when book = 'cash' then -tax_minor else tax_minor end)
             filter (where kind in ('refund','dispute_loss','reserve','unreserve')), 0) as out_tax,
    coalesce(sum(case when book = 'cash' then -included_tax_minor else included_tax_minor end)
             filter (where kind in ('refund','dispute_loss','reserve','unreserve')), 0) as out_incl
  from e where target in ('line','shipping') group by 1, 2, 3)
select 'P4_units' as rule, org_id, order_id, line, units as got from l where units < 0
union all select 'P4_value', org_id, order_id, line, value from l where value < 0
union all select 'P4_cash_cap', org_id, order_id, line, out from l where out > collected
union all select 'P4_tax_cap', org_id, order_id, line, out_tax from l where out_tax > collected_tax or out_incl > collected_incl
union all
select 'P4_charged', t.org_id, t.order_id, null, t.charged
from (select org_id, order_id, sum(amount_minor) filter (where book = 'value') as charged from e group by 1, 2) t
where t.charged < 0
  and not exists (select 1 from base.cm__money_flags f where f.org_id = t.org_id and f.order_id = t.order_id
                  and f.rule = 'charged_below_zero' and (f.closed_seq is null or f.resolution in ('accepted','written_off')))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
lw as (select org_id, order_id, group_seq, line_id from e
       where kind in ('edit_change','units_refunded','return_credit','expected_return_credit')
         and reverses_seq is null and amount_minor < 0),
c as (
  select e.*, (
      (kind in ('edit_change','units_refunded','return_credit','expected_return_credit') and reverses_seq is null and amount_minor < 0)
   or (kind = 'concession_return' and cause in ('floor_line','floor_order'))
   or (reverses_seq is not null and kind in ('edit_change','units_refunded','return_credit','expected_return_credit')
       and line_id is not null
       and exists (select 1 from lw where lw.org_id = e.org_id and lw.order_id = e.order_id
                   and lw.group_seq = e.group_seq and lw.line_id = e.line_id))) as in_l
  from e),
g as (
  select org_id, order_id, group_seq, min(group_kind::text) as group_kind,
    coalesce(sum(position_delta) filter (where in_l), 0) as d_l,
    coalesce(sum(position_delta) filter (where not in_l and kind <> 'concession'), 0) as d_rest,
    coalesce(-sum(amount_minor) filter (where kind = 'concession'), 0) as issued
  from c group by 1, 2, 3),
b as (
  select g.*, coalesce((select sum(x.position_delta) from e x
                        where x.org_id = g.org_id and x.order_id = g.order_id and x.seq < g.group_seq), 0) as p_before
  from g),
rs as (   -- release groups: their scope and last seq
  select b.org_id, b.order_id, b.group_seq,
    (select min(x.scope_seq) from e x where x.org_id = b.org_id and x.order_id = b.order_id and x.group_seq = b.group_seq
       and x.scope_seq is not null and x.kind <> 'concession') as scope_seq,
    (select max(x.seq) from e x where x.org_id = b.org_id and x.order_id = b.order_id and x.group_seq = b.group_seq) as last_seq
  from b where b.group_kind = 'release'),
ko as (   -- each scoped concession's open amount as of each release group
  select rs.org_id, rs.order_id, rs.group_seq, k.group_seq as k_group, k.concession_reason,
    -k.amount_minor - coalesce((select sum(r.amount_minor) from e r where r.org_id = k.org_id and r.order_id = k.order_id
                                and r.kind = 'concession_return' and r.of_seq = k.seq and r.seq <= rs.last_seq), 0) as open
  from rs join e k on k.org_id = rs.org_id and k.order_id = rs.order_id and k.kind = 'concession'
                  and k.scope_seq = rs.scope_seq and k.seq <= rs.last_seq),
cap as (
  select rs.org_id, rs.order_id, rs.group_seq, greatest(0,
      coalesce((select -sum(x.amount_minor) from e x where x.org_id = rs.org_id and x.order_id = rs.order_id
                and x.seq <= rs.last_seq and x.scope_seq = rs.scope_seq and x.kind in ('refund','dispute_loss')), 0)
    + coalesce((select sum(x.amount_minor) from e x where x.org_id = rs.org_id and x.order_id = rs.order_id   -- open (v3.2 change 1)
                and x.seq <= rs.last_seq and x.scope_seq = rs.scope_seq and x.book = 'reservation'), 0)
    - coalesce((select sum(ko.open) from ko where ko.org_id = rs.org_id and ko.order_id = rs.order_id
                and ko.group_seq = rs.group_seq and ko.concession_reason <> 'failed_leg'), 0)
    - coalesce((select sum(ko.open) from ko where ko.org_id = rs.org_id and ko.order_id = rs.order_id
                and ko.group_seq = rs.group_seq and ko.concession_reason = 'failed_leg' and ko.k_group <> rs.group_seq), 0)) as cap
  from rs),
x as (
  select b.*, case
    when group_kind = 'write_off' then greatest(0, d_l + d_rest)
    when group_kind = 'release'
      then least(greatest(0, d_rest + least(0, p_before + d_l)), coalesce((select cap.cap from cap where cap.org_id = b.org_id
                 and cap.order_id = b.order_id and cap.group_seq = b.group_seq), 0))
    when group_kind in ('refund_plan','refund_booking','outside_refund','dispute')
      then greatest(0, d_rest + least(0, p_before + d_l))
    else 0 end as expected
  from b)
select 'P6a_concession' as rule, org_id, order_id, group_seq, group_kind, issued, expected from x where issued <> expected
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
lw as (select org_id, order_id, group_seq, line_id from e
       where kind in ('edit_change','units_refunded','return_credit','expected_return_credit')
         and reverses_seq is null and amount_minor < 0),
blk as (
  select e.*, (
      (kind in ('edit_change','units_refunded','return_credit','expected_return_credit') and reverses_seq is null and amount_minor < 0)
   or (reverses_seq is not null and kind in ('edit_change','units_refunded','return_credit','expected_return_credit')
       and line_id is not null
       and exists (select 1 from lw where lw.org_id = e.org_id and lw.order_id = e.order_id
                   and lw.group_seq = e.group_seq and lw.line_id = e.line_id))) as in_block
  from e),
groups as (select distinct org_id, order_id, group_seq from e),
cons_open as (   -- open amount, just before each group, of the concessions issued before it, per target and line
  select g.org_id, g.order_id, g.group_seq, k.target, k.line_id,
    sum(-k.amount_minor - coalesce((select sum(r.amount_minor) from e r
                                    where r.org_id = k.org_id and r.order_id = k.order_id and r.kind = 'concession_return'
                                      and r.of_seq = k.seq and r.group_seq < g.group_seq), 0)) as open
  from groups g join e k on k.org_id = g.org_id and k.order_id = g.order_id and k.kind = 'concession' and k.seq < g.group_seq
  group by 1, 2, 3, 4, 5),
fl as (
  select org_id, order_id, group_seq, target, line_id,
    greatest(0, -coalesce(sum(amount_minor) filter (where in_block), 0)) as need,
    coalesce(sum(amount_minor) filter (where cause = 'floor_line'), 0) as given
  from blk where target <> 'order' and (in_block or cause = 'floor_line') group by 1, 2, 3, 4, 5),
fo as (
  select g.org_id, g.order_id, g.group_seq,
    (select coalesce(sum(p.amount_minor), 0) from e p
     where p.org_id = g.org_id and p.order_id = g.order_id and p.seq < g.group_seq and p.book = 'value') as charged_before,
    coalesce(sum(b.amount_minor) filter (where b.in_block or b.cause = 'floor_line'), 0) as a,
    coalesce(sum(b.amount_minor) filter (where b.cause = 'floor_order'), 0) as given
  from groups g join blk b on b.org_id = g.org_id and b.order_id = g.order_id and b.group_seq = g.group_seq
  group by 1, 2, 3)
select 'floor_line' as rule, fl.org_id, fl.order_id, fl.group_seq, fl.line_id, fl.given, least(fl.need, coalesce(o.open, 0)) as expected
from fl left join cons_open o on o.org_id = fl.org_id and o.order_id = fl.order_id and o.group_seq = fl.group_seq
                             and o.target = fl.target and o.line_id is not distinct from fl.line_id
where fl.given <> least(fl.need, coalesce(o.open, 0))
union all
select 'floor_order', fo.org_id, fo.order_id, fo.group_seq, null, fo.given,
       least(coalesce(o.open, 0), greatest(0, -(fo.charged_before + fo.a)))
from fo left join cons_open o on o.org_id = fo.org_id and o.order_id = fo.order_id and o.group_seq = fo.group_seq and o.target = 'order'
where fo.given <> least(coalesce(o.open, 0), greatest(0, -(fo.charged_before + fo.a)))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'concession_return_bound' as rule, k.org_id, k.order_id, k.seq, -k.amount_minor as issued, sum(r.amount_minor) as returned
from e k join e r on r.org_id = k.org_id and r.order_id = k.order_id and r.kind = 'concession_return' and r.of_seq = k.seq
where k.kind = 'concession'
group by k.org_id, k.order_id, k.seq, k.amount_minor having sum(r.amount_minor) > -k.amount_minor
union all
select 'concession_return_target', r.org_id, r.order_id, r.seq, r.of_seq, null
from e r left join e k on k.org_id = r.org_id and k.order_id = r.order_id and k.seq = r.of_seq
where r.kind = 'concession_return' and (
  k.seq is null or k.kind <> 'concession' or k.seq >= r.seq or r.target <> k.target or r.line_id is distinct from k.line_id
  or (r.cause = 'floor_line' and k.target = 'order') or (r.cause = 'floor_order' and k.target <> 'order')
  or (r.cause = 'scope_release' and k.scope_seq is null))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
gl as (select org_id, order_id, group_seq, max(seq) as last_seq from e group by 1, 2, 3)
select 'give_back_order' as rule, r.org_id, r.order_id, r.group_seq, r.seq, r.of_seq
from e r
join e k on k.org_id = r.org_id and k.order_id = r.order_id and k.seq = r.of_seq
join gl on gl.org_id = r.org_id and gl.order_id = r.order_id and gl.group_seq = r.group_seq
cross join lateral (select k.scope_seq is not null and coalesce((select sum(p.amount_minor) from e p
                      where p.org_id = k.org_id and p.order_id = k.order_id and p.scope_seq = k.scope_seq
                        and p.book = 'reservation' and p.seq < r.group_seq), 0) > 0 as pending) kp
where r.kind = 'concession_return' and exists (
  select 1 from e n
  cross join lateral (select n.scope_seq is not null and coalesce((select sum(p.amount_minor) from e p
                      where p.org_id = n.org_id and p.order_id = n.order_id and p.scope_seq = n.scope_seq
                        and p.book = 'reservation' and p.seq < r.group_seq), 0) > 0 as pending) np
  where n.org_id = r.org_id and n.order_id = r.order_id and n.kind = 'concession' and n.seq <> k.seq and n.seq < r.group_seq
    and case r.cause
          when 'floor_order' then n.target = 'order'
          when 'floor_line'  then n.target = k.target and n.line_id is not distinct from k.line_id
          else n.scope_seq = k.scope_seq and (n.concession_reason = 'failed_leg') = (k.concession_reason = 'failed_leg') end
    and case when r.cause = 'scope_release' then n.seq > k.seq   -- ahead in the give-back order (v3.2 change 2)
             else (np.pending and not kp.pending) or (np.pending = kp.pending and n.seq > k.seq) end
    and -n.amount_minor - coalesce((select sum(x.amount_minor) from e x where x.org_id = n.org_id and x.order_id = n.order_id
                                    and x.kind = 'concession_return' and x.of_seq = n.seq and x.seq <= gl.last_seq), 0) > 0)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
sg as (
  select org_id, order_id, scope_seq, group_seq,
    coalesce(sum(amount_minor) filter (where kind = 'reserve'), 0)
    + greatest(0, coalesce(-sum(amount_minor) filter (where kind in ('refund','dispute_loss') and reverses_seq is null), 0)
                - coalesce(-sum(amount_minor) filter (where kind = 'unreserve'), 0)) as committed
  from e where scope_seq is not null and kind <> 'concession' group by 1, 2, 3, 4),
sc as (select org_id, order_id, scope_seq, sum(committed) as r from sg group by 1, 2, 3),
sx as (select distinct org_id, order_id, scope_seq from e where scope_seq is not null),
k as (
  select k.org_id, k.order_id, k.scope_seq, k.concession_reason = 'failed_leg' as fl, -k.amount_minor as issued,
    coalesce((select sum(r.amount_minor) from e r where r.org_id = k.org_id and r.order_id = k.order_id
              and r.kind = 'concession_return' and r.of_seq = k.seq and r.cause <> 'scope_release'), 0) as f,
    coalesce((select sum(r.amount_minor) from e r where r.org_id = k.org_id and r.order_id = k.order_id
              and r.kind = 'concession_return' and r.of_seq = k.seq and r.cause = 'scope_release'), 0) as rel
  from e k where k.kind = 'concession' and k.scope_seq is not null),
v as (
  select sx.org_id, sx.order_id, sx.scope_seq, coalesce(sc.r, 0) as r,
    coalesce((select -sum(x.amount_minor) from e x where x.org_id = sx.org_id and x.order_id = sx.order_id
              and x.scope_seq = sx.scope_seq and x.kind in ('refund','dispute_loss')), 0) as paid,
    coalesce((select sum(x.amount_minor) from e x where x.org_id = sx.org_id and x.order_id = sx.order_id
              and x.scope_seq = sx.scope_seq and x.book = 'reservation'), 0) as open,
    coalesce((select sum(k.issued) from k where (k.org_id, k.order_id, k.scope_seq) = (sx.org_id, sx.order_id, sx.scope_seq) and not k.fl), 0) as c,
    coalesce((select sum(k.f) from k where (k.org_id, k.order_id, k.scope_seq) = (sx.org_id, sx.order_id, sx.scope_seq) and not k.fl), 0) as f,
    coalesce((select sum(k.rel) from k where (k.org_id, k.order_id, k.scope_seq) = (sx.org_id, sx.order_id, sx.scope_seq) and not k.fl), 0) as rel,
    coalesce((select sum(k.issued - k.f - k.rel) from k where (k.org_id, k.order_id, k.scope_seq) = (sx.org_id, sx.order_id, sx.scope_seq) and k.fl), 0) as fl_open
  from sx left join sc on sc.org_id = sx.org_id and sc.order_id = sx.order_id and sc.scope_seq = sx.scope_seq)
select 'P6b_scope' as rule, org_id, order_id, scope_seq, c - f - rel as got, greatest(0, paid - (r - c) - f) as expected
from v where open = 0 and c - f - rel <> greatest(0, paid - (r - c) - f)
union all
select 'P6b_concession_beyond_committed', org_id, order_id, scope_seq, c, r from v where c > r
union all
select 'P6b_failed_leg', org_id, order_id, scope_seq, fl_open, greatest(0, paid - (c - f - rel)) from v
where open = 0 and fl_open > greatest(0, paid - (c - f - rel))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P6c_debt' as rule, e.org_id, e.order_id, e.seq
from e left join base.cm__gov_requests q on q.org_id = e.org_id and q.id = e.request_id
where e.kind = 'debt' and (q.id is null or q.status <> 'executed' or q.approval is distinct from 'person')
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P7_bounds' as rule, b.* from (
  select org_id, order_id, tax_owner, tax_txn, tax_ref,
    sum(amount_minor - tax_minor) as net, sum(tax_minor) as tax,
    coalesce(sum(amount_minor - tax_minor) filter (where amount_minor > 0 and reverses_seq is null), 0) as rec_net,
    coalesce(sum(tax_minor) filter (where amount_minor > 0 and reverses_seq is null), 0) as rec_tax
  from e where kind = 'stripe_tax' group by 1, 2, 3, 4, 5) b
where b.net < 0 or b.net > b.rec_net or b.tax < 0 or b.tax > b.rec_tax
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P7_equality' as rule, t.* from (
  select org_id, order_id,
    coalesce(sum(tax_minor) filter (where kind = 'stripe_tax'), 0) as stripe,
    coalesce(sum(tax_minor + included_tax_minor) filter (where book = 'cash'), 0) as cash
  from e group by 1, 2) t
where t.stripe <> t.cash
  and not exists (select 1 from base.cm__money_flags f where f.org_id = t.org_id and f.order_id = t.order_id
                  and f.rule in ('stripe_tax_due','stripe_tax_refused')
                  and (f.closed_seq is null or f.resolution in ('accepted','written_off')))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P7_flag_stale' as rule, t.* from (
  select org_id, order_id,
    coalesce(sum(tax_minor) filter (where kind = 'stripe_tax'), 0) as stripe,
    coalesce(sum(tax_minor + included_tax_minor) filter (where book = 'cash'), 0) as cash
  from e group by 1, 2) t
where t.stripe = t.cash
  and exists (select 1 from base.cm__money_flags f where f.org_id = t.org_id and f.order_id = t.order_id
              and f.rule = 'stripe_tax_due' and f.closed_seq is null)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
g as (select org_id, order_id, group_seq, tender_ref, sum(amount_minor) as gross from e
      where kind = 'refund' and reverses_seq is null group by 1, 2, 3, 4),
w as (select g.*, coalesce((select sum(s.amount_minor) from e s where s.org_id = g.org_id and s.order_id = g.order_id
                            and s.group_seq = g.group_seq and s.kind = 'stripe_tax' and s.tax_owner = 'stripe_kept'
                            and s.tax_txn = g.tender_ref), 0) as lowered
      from g where exists (select 1 from e b where b.org_id = g.org_id and b.order_id = g.order_id and b.kind = 'stripe_tax'
                           and b.tax_owner = 'stripe_kept' and b.tax_txn = g.tender_ref and b.seq < g.group_seq))
select 'P7_kept_sale' as rule, w.* from w where w.lowered <> w.gross
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
w as (select e.*, row_number() over (partition by org_id, order_id order by seq) as rn,
             lag(group_seq) over (partition by org_id, order_id order by seq) as prev_group from e)
select 'P8_seq_gap' as rule, org_id, order_id, seq from w where seq <> rn
union all select 'P8_group_contiguous', org_id, order_id, seq from w where group_seq <> seq and prev_group is distinct from group_seq
union all
select 'P8_one_group_kind', org_id, order_id, group_seq from e group by org_id, order_id, group_seq having count(distinct group_kind) > 1
union all
select 'P8_one_group_key', org_id, order_id, group_seq from e group by org_id, order_id, group_seq having count(distinct group_key) > 1
union all
select 'P8_one_command_hash', org_id, order_id, group_seq from e group by org_id, order_id, group_seq having count(distinct command_hash) > 1
union all
select 'P8_currency', e.org_id, e.order_id, e.seq from e join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
where e.currency <> o.currency
union all
select 'P8_shop_null', e.org_id, e.order_id, e.seq from e join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
where (e.shop_amount_minor is null) <> (o.shop_currency is null) or (e.shop_tax_minor is null) <> (o.shop_currency is null)
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
o as (select o.org_id, o.id as order_id, o.shop_total_minor,
             (select sum(s.amount_minor) from e s where s.org_id = o.org_id and s.order_id = o.id and s.kind = 'sale') as sale_total,
             (select sum(s.shop_amount_minor) from e s where s.org_id = o.org_id and s.order_id = o.id and s.kind = 'sale') as sale_shop
      from base.cm__orders o where o.shop_currency is not null),
r as (select e.*, o.shop_total_minor, o.sale_total,
        sum(e.amount_minor) over w as run_amount, sum(e.shop_amount_minor) over w as run_shop,
        sum(e.tax_minor + e.included_tax_minor) over w as run_tax, sum(e.shop_tax_minor) over w as run_shop_tax
      from e join o on o.org_id = e.org_id and o.order_id = e.order_id
      window w as (partition by e.org_id, e.order_id, e.shop_run order by e.seq))
select 'P8_sale_shop_total' as rule, org_id, order_id, null::int as seq from o where sale_shop <> shop_total_minor
union all
select 'P8_shop_anchor', org_id, order_id, seq from r
where reverses_seq is null and sale_total <> 0 and (
  run_shop <> base.cm_div_round(run_amount::numeric * shop_total_minor, sale_total)
  or run_shop_tax <> base.cm_div_round(run_tax::numeric * shop_total_minor, sale_total))
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order))
select 'P9_tax_mode' as rule, e.org_id, e.order_id, e.seq
from e join base.cm__orders o on o.org_id = e.org_id and o.id = e.order_id
where e.kind <> 'stripe_tax' and case when o.taxes_included then e.tax_minor <> 0 else e.included_tax_minor <> 0 end
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
r as (select org_id, order_id, scope_seq, source_kind, source_id, sum(amount_minor) as open
      from e where book = 'reservation' group by 1, 2, 3, 4, 5),
s as (select r.*, case r.source_kind
        when 'refund' then (select x.status from base.cm__refunds x where x.org_id = r.org_id and x.id::text = r.source_id)
        when 'gov_request' then (select x.status from base.cm__gov_requests x where x.org_id = r.org_id and x.id::text = r.source_id)
        when 'dispute' then (select case when x.outcome is not null then 'closed' end
                             from base.cm__disputes x where x.org_id = r.org_id and x.id::text = r.source_id) end as status
      from r)
select 'P10_reservation_open' as rule, s.* from s
where s.open <> 0 and s.status in ('succeeded','failed','executed','rejected','expired','closed')
) q
union all
select q.rule::text, q.org_id, q.order_id, to_jsonb(q) - 'rule' - 'org_id' - 'order_id'
from (
with e as (select * from base.cm_money_entries_of(p_org, p_order)),
t as (select org_id, order_id,
        coalesce(sum(amount_minor) filter (where kind = 'payment'), 0) as captured,
        coalesce(-sum(amount_minor) filter (where kind = 'refund'), 0) as refunded,
        coalesce(sum(amount_minor) filter (where book = 'value'), 0) as charged,
        bool_or(origin = 'import') as imported
      from e group by 1, 2)
-- an order with an import source keeps its stored status (the planner's imported header, src/money/append.ts readHeader)
select 'P11_status' as rule, o.org_id, o.id as order_id, o.financial_status as stored, d.status as derived
from t join base.cm__orders o on o.org_id = t.org_id and o.id = t.order_id
cross join lateral (select case
  when o.status = 'cancelled' and t.captured = 0 then 'voided'
  when t.captured = 0 and o.authorized_minor > 0 and t.charged > 0 then 'authorized'
  when t.captured = 0 and t.charged > 0 then 'pending'
  when t.captured = 0 then 'paid'
  when t.refunded = 0 and t.captured < t.charged and exists (select 1 from base.cm__order_payment_schedules s
    where s.org_id = o.org_id and s.order_id = o.id and s.status in ('pending', 'overdue')) then 'partially_paid'
  when t.refunded = 0 then 'paid'
  when t.refunded >= t.captured then 'refunded'
  else 'partially_refunded' end as status) d
where not t.imported and o.source is null and o.financial_status <> d.status
) q
) v (rule, org_id, order_id, detail)
where (p_org is null or v.org_id = p_org) and (p_order is null or v.order_id = p_order)
  and (exists (select 1 from base.cm__order_money_entries t where t.org_id = v.org_id and t.order_id = v.order_id)
       or exists (select 1 from base.cm__money_commands t where t.org_id = v.org_id and t.order_id = v.order_id))
$rules$;

COMMIT;
