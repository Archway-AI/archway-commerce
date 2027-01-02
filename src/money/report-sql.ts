// SQL fragments for the custom reports and the profit report: the arithmetic on minor-unit columns they need, kept here with the rest of the money
// arithmetic (scripts/check-money-arithmetic.ts). Each fragment names the aliases it reads: `o` the order, `l` an order line, `sized` its sale
// quantity (reports.ts saleSize), `v` its variant, `g` the order's gift card amounts, `rf` its refunds, `rt` the refunds of the line, `fx` the order's rate.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** Shop money per unit of the order's own currency: 1 for an order in the shop currency, else the order's frozen shop total over its own total. */
export const orderRate: SQL = sql`case when o.shop_total_minor is null or o.total_minor = 0 then 1::numeric else o.shop_total_minor::numeric / o.total_minor end`;

/** A variant's cost for the units sold on a line. */
export const unitsCost: SQL = sql`v.cost_minor * sized.qty`;

/** An order's gross sales without its gift card lines, in the shop currency. `editedLines` is reports.ts' edits term. */
export const orderGross = (editedLines: SQL): SQL => sql`(coalesce(o.shop_subtotal_minor + ${editedLines}, sums.gross) - g.gift_gross)::bigint`;
/** An order's discounts without those on its gift card lines. */
export const orderDiscounts: SQL = sql`(coalesce(o.shop_discount_minor, case when o.manual_payment then sums.discount else o.discount_minor end) - g.gift_discount)::bigint`;
/** Shipping and tax still held after the refunds took theirs back. */
export const orderShippingNet: SQL = sql`(coalesce(o.shop_shipping_minor, o.shipping_minor) - coalesce(rf.shp, 0))::bigint`;
export const orderTaxNet: SQL = sql`(coalesce(o.shop_tax_minor, o.tax_minor) - coalesce(rf.tx, 0))::bigint`;
/** What a set of succeeded refunds (`f`, from refundsInShop) gave back as returns: the amount less its shipping, tax and gift card parts. */
export const refundReturns: SQL = sql`sum(f.amount_minor - f.shipping_minor - f.tax_minor - f.gift_returned)`;

/** A line's price for the quantity sold, in the order's own currency, and in the shop currency (rounded per line). */
export const lineGross: SQL = sql`l.unit_price_minor * sized.qty`;
export const lineGrossShop: SQL = sql`round(l.unit_price_minor * sized.qty * fx.rate)::bigint`;
/** Prorated line discount for `sized.qty` units sold (`orders/edit.ts` netOf rounding rule). */
export const lineSaleDiscount: SQL = sql`case when sized.qty = l.quantity then l.discount_minor else div(l.discount_minor::numeric * sized.qty, l.quantity) end`;
/** One order edit's price difference converted to the shop's currency. */
export const editPriceDifferenceShop: SQL = sql`case when o.shop_total_minor is null then e.price_difference_minor else round(e.price_difference_minor::numeric * o.shop_total_minor / nullif(o.total_minor, 0)) end`;
/** An order's shop subtotal plus pre-aggregated edit adjustments (`es.edit_diff`), falling back to line gross (`ls.gross`). */
export const orderGrossWithEdits: SQL = sql`coalesce(o.shop_subtotal_minor + coalesce(es.edit_diff, 0), coalesce(ls.gross, 0))`;
/** An order's ledger charged amount including settled manual edits and pre-aggregated edit adjustments (`es.edit_diff`). */
export const orderChargedWithEdits: SQL = sql`coalesce(o.shop_total_minor, o.total_minor) + o.manual_paid_edit_minor + coalesce(es.edit_diff, 0)`;
/** What a line earned beyond its cost: price for the quantity, less its discount and what was refunded on it, in the shop currency, less the cost of the units sold. */
export const lineProfit = (discount: SQL): SQL => sql`((l.unit_price_minor * sized.qty - ${discount}) - rt.amount) * fx.rate - v.cost_minor * sized.qty`;

/** Allocates a gift-card part in shop currency when `o.shop_total_minor` is set, else keeps the own-currency amount. */
export const allocatedOrderGift = (amount: SQL, shopColumn: SQL, ownColumn: SQL, allocFn: (part: SQL, running: SQL, shop: SQL, original: SQL) => SQL): SQL =>
  sql`(case when o.shop_total_minor is null or ${ownColumn} = 0 then ${amount} else ${allocFn(amount, amount, shopColumn, ownColumn)} end)::bigint`;

/** Stock on hand (sellable plus every unavailable state) at the variant's price. */
export const stockValue: SQL = sql`((i.on_hand + i.damaged + i.quality_control + i.safety_stock + i.other_unavailable)::bigint * v.price_minor)::bigint`;

/** Pre-tax placed sales on an order (`subtotal + shipping - discount`), in the order's own currency. */
export const taxLiabilityOrderGrossSales: SQL = sql`((o.subtotal_minor::numeric + o.shipping_minor) - o.discount_minor)::bigint`;

/** Net placed merchandise value of one order line (`unit_price * quantity - discount`, floored at 0). */
export const taxLiabilityPlacedLineNet: SQL = sql`greatest(0::bigint, l.unit_price_minor * l.quantity - l.discount_minor)`;

export const taxLiabilityOrderTaxableSales: SQL = sql`((case
  when o.tax_minor = 0 then 0::bigint
  when ol.line_count = 0 then 0::bigint
  when ol.line_tax_known or coalesce(o.shipping_tax_minor, 0) >= o.tax_minor then ol.taxed_line_sales
  else 0::bigint
end)
+ (case
  when o.shipping_minor = 0 or o.tax_minor = 0 then 0::bigint
  when coalesce(o.shipping_tax_minor, 0) > 0 then o.shipping_minor
  when o.shipping_tax_minor is null and ol.line_count > 0 and ol.line_tax_known and ol.line_tax_sum < o.tax_minor then o.shipping_minor
  else 0::bigint
end))::bigint`;

export const taxLiabilityOrderUnclassifiedSales: SQL = sql`((case
  when o.tax_minor = 0 then 0::bigint
  when coalesce(o.shipping_tax_minor, 0) >= o.tax_minor then 0::bigint
  when ol.line_count = 0 then greatest(0::bigint, o.subtotal_minor - o.discount_minor)
  when not ol.line_tax_known then ol.unclassified_line_sales
  when ol.line_tax_sum + coalesce(o.shipping_tax_minor, 0) < o.tax_minor then ol.unclassified_line_sales
  else 0::bigint
end)
+ (case
  when o.shipping_minor > 0 and o.tax_minor > 0 and o.shipping_tax_minor is null and (ol.line_count = 0 or not ol.line_tax_known) then o.shipping_minor
  else 0::bigint
end))::bigint`;

/** Signed taxable sales adjustment for a succeeded refund request group (`f` joined to `o` with lateral refund-lines summary `rls` and order-lines summary `olo`). */
export const taxLiabilityRefundTaxableSales: SQL = sql`-(case
  when o.tax_minor = 0 then 0::bigint
  when rls.line_count > 0 then
    rls.recorded_taxable_line_amount
    + (case when f.shipping_minor > 0 and ((f.tax_minor - rls.line_tax_sum) > 0 or coalesce(o.shipping_tax_minor, 0) > 0) then f.shipping_minor else 0::bigint end)
  when olo.line_count = 0 or not olo.line_tax_known then
    case when f.shipping_minor > 0 and coalesce(o.shipping_tax_minor, 0) > 0 then f.shipping_minor else 0::bigint end
  when f.tax_minor <> 0 then
    greatest(0::bigint, f.amount_minor - f.tax_minor - f.duty_minor - f.import_tax_minor - f.customs_fee_minor
      - (case when f.shipping_minor > 0 and o.shipping_tax_minor = 0 then f.shipping_minor else 0::bigint end))
  when f.shipping_minor > 0 and coalesce(o.shipping_tax_minor, 0) > 0 then
    f.shipping_minor
  else 0::bigint
end)::bigint`;

export const taxLiabilityRefundUnclassifiedSales: SQL = sql`-(case
  when o.tax_minor = 0 or coalesce(o.shipping_tax_minor, 0) >= o.tax_minor then 0::bigint
  when rls.line_count > 0 then rls.unclassified_line_amount
  when (olo.line_count = 0 or not olo.line_tax_known) and f.tax_minor <> 0 then
    greatest(0::bigint, f.amount_minor - f.tax_minor - f.duty_minor - f.import_tax_minor - f.customs_fee_minor
      - (case when f.shipping_minor > 0 and o.shipping_tax_minor is not null then f.shipping_minor else 0::bigint end))
  else 0::bigint
end)::bigint`;

/** Signed net merchandise change for one `cm__order_edits.changes` entry (`c`). */
export const taxLiabilityEditChangeNet: SQL = sql`((c ->> 'grossMinor')::bigint - (c ->> 'taxChangeMinor')::bigint)`;

const taxLiabilityEditIsUnclassifiedNegative: SQL = sql`e.tax_difference_minor < 0 and o.tax_minor > 0 and coalesce(o.shipping_tax_minor, 0) < o.tax_minor and (olo.line_count = 0 or not olo.line_tax_known)`;

/** Signed taxable sales adjustment for an order edit (`e` joined to `o` with lateral edit-changes summary `ed` and order-lines summary `olo`). */
export const taxLiabilityEditTaxableSales: SQL = sql`(case
  when ${taxLiabilityEditIsUnclassifiedNegative} then
    case
      when ed.recorded_count > 0 and (e.tax_difference_minor - ed.change_tax_sum) <> 0 and coalesce(o.shipping_tax_minor, 0) > 0 then e.shipping_difference_minor
      when ed.recorded_count = 0 and e.shipping_difference_minor <> 0 and coalesce(o.shipping_tax_minor, 0) > 0 then e.shipping_difference_minor
      else 0::bigint
    end
  when ed.recorded_count > 0 then
    ed.taxed_change_net
    + (case when (e.tax_difference_minor - ed.change_tax_sum) <> 0 then e.shipping_difference_minor else 0::bigint end)
  when e.tax_difference_minor <> 0 then
    e.price_difference_minor - e.tax_difference_minor
    - (case when e.shipping_difference_minor <> 0 and o.shipping_tax_minor = 0 and e.shipping_difference_minor <> (e.price_difference_minor - e.tax_difference_minor) then e.shipping_difference_minor else 0::bigint end)
  else 0::bigint
end)::bigint`;

/** Signed unclassified sales adjustment for an order edit (`e` joined to `o` with lateral edit-changes summary `ed` and order-lines summary `olo`). */
export const taxLiabilityEditUnclassifiedSales: SQL = sql`(case
  when ${taxLiabilityEditIsUnclassifiedNegative} then
    case
      when ed.recorded_count > 0 then
        ed.taxed_change_net
        + (case when (e.tax_difference_minor - ed.change_tax_sum) <> 0 and o.shipping_tax_minor is null then e.shipping_difference_minor else 0::bigint end)
      else
        e.price_difference_minor - e.tax_difference_minor
        - (case
          when e.shipping_difference_minor <> 0 and coalesce(o.shipping_tax_minor, 0) > 0 then e.shipping_difference_minor
          when e.shipping_difference_minor <> 0 and o.shipping_tax_minor = 0 and e.shipping_difference_minor <> (e.price_difference_minor - e.tax_difference_minor) then e.shipping_difference_minor
          else 0::bigint
        end)
    end
  else 0::bigint
end)::bigint`;
