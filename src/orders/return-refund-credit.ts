import { and, eq, ne } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { orderEdits, refunds, type ReturnTaxCredit } from "../db/schema.ts";
import { refundRequestsOf, requireLineTax, returnDetail, returnLineCredit, storeLegacyCredits } from "../returns/store.ts";
import { UserError } from "../admin/input.ts";
import { shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";

const gross = (credit: ReturnTaxCredit) => sumMinor([BigInt(credit.amountMinor), BigInt(credit.taxMinor)]);

/** Take a gross amount from received lines, conserving their tax through partial refunds and mixed tenders. */
export function takeReturnCredits(available: ReturnTaxCredit[], amount: bigint, matches?: (credit: ReturnTaxCredit) => boolean) {
  const chosen: ReturnTaxCredit[] = [];
  const ordered = matches ? [...available.filter(matches), ...available.filter(c => !matches(c))] : available;
  for (const credit of ordered) {
    if (!amount) break;
    const total = gross(credit);
    if (!total) continue;
    const take = total < amount ? total : amount;
    const tax = shareMinorRounded(BigInt(credit.taxMinor), take, total);
    const net = subtractMinor(take, tax);
    chosen.push({ ...credit, amountMinor: String(net), taxMinor: String(tax) });
    credit.amountMinor = String(subtractMinor(BigInt(credit.amountMinor), net));
    credit.taxMinor = String(subtractMinor(BigInt(credit.taxMinor), tax));
    amount = subtractMinor(amount, take);
  }
  return chosen;
}

/** The caller holds the order lock. */
export async function creditsForReturn(tx: Tx, orgId: string, orderId: string, returnId: string, requestId: string, amount: bigint) {
  await storeLegacyCredits(tx, orgId, orderId);
  const detail = await returnDetail(tx, orgId, returnId);
  if (detail.ret.orderId !== orderId || !["open", "closed"].includes(detail.ret.status)) {
    throw new UserError(409, "This return is not refundable for this order");
  }
  for (const line of detail.lines) requireLineTax(detail.orderLines.get(line.orderLineId)!);
  const edits = await tx.select({ changes: orderEdits.changes, paid: orderEdits.allocatedPaidMinor, legacyPaid: orderEdits.paidMinor, sale: orderEdits.taxTransactionId })
    .from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId)));
  const blendedLines = new Set(edits.filter(e => e.sale || (e.paid ?? e.legacyPaid) > 0n)
    .flatMap(e => e.changes.filter(c => c.op === "set_quantity" && c.toQuantity > c.fromQuantity).map(c => c.lineId)));
  const available: ReturnTaxCredit[] = detail.lines.map(line => {
    const item = detail.orderLines.get(line.orderLineId)!;
    const { gross, tax } = returnLineCredit(line);
    return { id: line.id, sourceEditId: item.addedByEditId, reference: item.taxReference,
      ...(blendedLines.has(item.id) || item.taxRecoveryState === "review" || item.taxRecoveryState === "pending" ? { needsReconciliation: true } : {}),
      amountMinor: String(subtractMinor(gross, tax)), taxMinor: String(tax) };
  });
  const previous = await tx.select({ credits: refunds.returnTaxCredits }).from(refunds)
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId), eq(refunds.returnId, returnId), ne(refunds.status, "failed")));
  let accounted = 0n;
  for (const row of previous) for (const credit of row.credits ?? []) {
    const line = available.find(c => c.id === credit.id);
    if (line) {
      line.amountMinor = String(subtractMinor(BigInt(line.amountMinor), BigInt(credit.amountMinor)));
      line.taxMinor = String(subtractMinor(BigInt(line.taxMinor), BigInt(credit.taxMinor)));
      accounted = sumMinor([accounted, gross(credit)]);
    }
  }
  if (available.some(line => BigInt(line.amountMinor) < 0n || BigInt(line.taxMinor) < 0n)) {
    throw new UserError(409, "An earlier refund exceeds the received line credit; reconciliation required");
  }
  // Older and still-pending requests have no frozen credits. Reserve their gross once before assigning this request.
  const prior = await refundRequestsOf(tx, orgId, returnId);
  const current = prior.find(r => r.requestId === requestId);
  const committed = sumMinor(prior.filter(r => r.requestId !== requestId && (!current || r.createdAt < current.createdAt || (r.createdAt === current.createdAt && r.requestId < requestId)))
    .map(r => r.amountMinor));
  if (committed > accounted) takeReturnCredits(available, subtractMinor(committed, accounted));
  const chosen = takeReturnCredits(available, amount);
  if (sumMinor(chosen.map(credit => gross(credit))) !== amount) {
    throw new UserError(409, "The received lines on this return no longer cover the refund");
  }
  return chosen;
}
