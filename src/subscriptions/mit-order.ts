import { randomUUIDv7 } from "node:crypto";
import { and, DrizzleQueryError, eq, inArray } from "drizzle-orm";
import { bundleParts } from "../bundles/stock.ts";
import { legacyIdsAfterStock, orderMarket } from "../checkout/orders.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import type { Db, Tx } from "../db/client.ts";
import {
  carts, checkouts, customers, inventoryLevels, locations, orderDiscounts, orderLines, orders, paymentSnapshots,
  paymentTransactions, shops, subscriptionCycleCharges, subscriptionDiscounts, variants, type Attribute,
} from "../db/schema.ts";
import { allocateOrderCountersInTx, reserveLegacyIdsBeforeStockInTx } from "../db/shop-counters.ts";
import { LOCAL_DELIVERY_LEFT, routeLocalDelivery } from "../fulfillment/local-delivery.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { placeTaxIncluded } from "../money/tax-inclusive.ts";
import { multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { queueOrderCreated, queueOrderPaid } from "../orders/common.ts";
import { assessOrder } from "../orders/risk.ts";
import { perVariant } from "../orders/stock.ts";
import { routeColumns } from "../payments/events.ts";
import { openSecret, sealSecret } from "../shop/secrets.ts";
import { activeTaxRoute, taxColumns, taxDigest, taxOperation, type TaxRoute } from "../tax/operations.ts";
import { type TaxProviderPort, type TaxProviderId } from "../tax/port.ts";
import { addressOf } from "../tax/quote.ts";
import { contractShipping, type ContractRow } from "./contracts.ts";
import { contractAttributes, recurringLineAttributesOf } from "./custom-attributes.ts";
import { currentShopSettings, parseNonRecurringLineAttributeKeys } from "../shop/settings.ts";
import { countDiscountedCycle, discountValue, renewalDiscount } from "./discounts.ts";
import { contractLineIds } from "./drafts.ts";
import { loadPlans } from "./plans.ts";
import { commitStock, renewalTerms } from "./webhooks.ts";
import { nonTaxableVariantIds, productTaxCodes, taxLineFields } from "../tax/product-tax-code.ts";

type Snapshot = typeof paymentSnapshots.$inferSelect;
type FrozenLine = Omit<SnapshotLine, "attributes"> & { sellingPlanId: string; sellingPlanLegacyId?: string };
type FrozenMoney = {
  contractId: string; cycleIndex: number; discountId: string | null;
  subtotalMinor: string; discountMinor: string; shippingMinor: string; totalMinor: string;
  market: Omit<Awaited<ReturnType<typeof renewalTerms>>, "rateFetchedAt"> & { rateFetchedAt: string | null };
};
type FrozenTax = TaxRoute & {
  provider: TaxProviderId; calculationId: string | null; expiresAt: string | null; taxMinor: string; shippingTaxMinor: string;
};
type Details = {
  shipping: ReturnType<typeof contractShipping>; attributes: Attribute[]; lineAttributes: Attribute[][];
  billingAddress: (typeof orders.$inferSelect)["billingAddress"]; note: string | null;
};

export const mitTotal = (snapshot: Snapshot) => BigInt((snapshot.money as FrozenMoney).totalMinor);

export function mitQuoteUsable(snapshot: Snapshot, tax: TaxProviderPort | undefined, now: Date): boolean {
  const quote = snapshot.tax as FrozenTax;
  return !snapshot.erasedAt && quote.provider === (tax?.id ?? "none") &&
    (quote.expiresAt === null || Date.parse(quote.expiresAt) > now.getTime());
}

export async function hasMitStock(tx: Tx, orgId: string, contract: ContractRow): Promise<boolean> {
  if (!contract.lines.length) return false;
  const bundles = await bundleParts(tx, orgId, contract.lines.map(l => l.variantId));
  const wanted = perVariant(contract.lines.map(l => ({ ...l, components: bundles.get(l.variantId) })));
  if (!wanted.size) return true;
  const items = await tx.select({ id: variants.id, tracked: variants.inventoryTracked }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, [...wanted.keys()])));
  if (items.length !== wanted.size) return false;
  const levels = await tx.select({ level: inventoryLevels }).from(inventoryLevels)
    .innerJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId)))
    .where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, [...wanted.keys()]),
      eq(locations.active, true), eq(locations.fulfillsOnlineOrders, true)));
  for (const { level } of levels) {
    const available = Math.max(0, level.onHand - level.committed - level.reserved);
    wanted.set(level.variantId, level.allowOversell ? 0 : wanted.get(level.variantId)! - available);
  }
  return items.every(item => !item.tracked || wanted.get(item.id)! <= 0);
}

function unavailableQuote(error: unknown) {
  if (error instanceof DrizzleQueryError) throw error;
  return null;
}

async function snapshotInputs(tx: Tx, contract: ContractRow, tax: TaxProviderPort | undefined, now: Date, id: string, mode: "preview" | "lock") {
  const { orgId } = contract;
  if (contract.billingEngine !== "archway_mit" || !contract.lines.length) return null;
  const [shop] = await tx.select({ currency: shops.currency, taxProvider: shops.taxProvider, taxAccountId: shops.taxAccountId, taxMode: shops.taxMode })
    .from(shops).where(eq(shops.orgId, orgId));
  const [customer] = await tx.select({ exempt: customers.taxExempt }).from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
  const [origin] = contract.originOrderId ? await tx.select().from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.id, contract.originOrderId))) : [];
  const { currency } = contract;
  const shipping = contractShipping(contract, origin);
  const terms = await renewalTerms(tx, orgId, { id }, currency, shop.currency.trim(), origin, now).catch(unavailableQuote);
  if (!terms) return null;
  terms.taxesIncluded = contract.taxesIncluded;
  const applied = await renewalDiscount(tx, orgId, contract.id, mode);
  if (applied && applied.billingEngine !== "archway_mit") return null;
  const value = applied && discountValue(applied);
  const lineIds = contractLineIds(contract);
  const bundles = await bundleParts(tx, orgId, contract.lines.map(l => l.variantId));
  const lines: FrozenLine[] = contract.lines.map(({ attributes, ...l }, i) => {
    const lineId = lineIds[i];
    const discountMinor = applied?.allocations.find(a => a.lineId === lineId)?.amountMinor ?? "0";
    const allocations = applied && value && BigInt(discountMinor) > 0n ? [{
      code: applied.code, discountCodeId: applied.discountCodeId, kind: value.kind,
      percentOff: value.kind === "percentage" ? value.percentOff : null, amountMinor: discountMinor,
    }] : [];
    return { ...l, lineId, discountMinor, allocations, components: bundles.get(l.variantId) };
  });
  const discount = applied?.amountMinor ?? 0n;
  if (sumMinor(lines.map(l => BigInt(l.discountMinor))) !== discount) return null;
  const amounts = lines.map(l => multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)));
  const subtotal = sumMinor(amounts);
  const shippingMinor = contract.deliveryPriceMinor;
  const [codes, nonTaxable] = await Promise.all([
    productTaxCodes(tx, orgId, lines.map(l => l.productId)),
    nonTaxableVariantIds(tx, orgId, lines.map(l => l.variantId)),
  ]);
  const taxable = lines.map((l, i) => ({
    reference: l.lineId, quantity: l.quantity, amountMinor: subtractMinor(amounts[i], BigInt(l.discountMinor)),
    ...taxLineFields({ taxable: !nonTaxable.has(l.variantId), taxCode: codes.get(l.productId) }),
  }));
  if (taxable.some(l => l.amountMinor < 0n)) return null;

  const provider = tax?.id ?? "none";
  if ((shop.taxProvider && shop.taxProvider !== provider) || (!shop.taxProvider && shop.taxMode === "stripe_tax" && provider !== "stripe_tax")) return null;
  const inputs = { id, provider, shipping, terms, applied, lines, subtotal, shippingMinor, discount, origin };
  if (tax && provider !== "none" && !customer.exempt) {
    const address = addressOf(shipping.address ?? origin?.billingAddress);
    if (!address) return null;
    const route = await activeTaxRoute(tx, orgId, provider, shop.taxAccountId).catch(unavailableQuote);
    if (!route) return null;
    const request = { key: `tax-lines-${id}`, scope: id, currency, inclusive: terms.taxesIncluded, lines: taxable, shippingMinor, address, exempt: false };
    return { ...inputs, invoice: { request, route } };
  }
  return { ...inputs, invoice: null };
}

export function previewMitTax(tx: Tx, contract: ContractRow, tax: TaxProviderPort, now: Date) {
  return snapshotInputs(tx, contract, tax, now, randomUUIDv7(), "preview").then(inputs => inputs?.invoice);
}

export async function quoteMitTax(db: Db, orgId: string, tax: TaxProviderPort, invoice: NonNullable<Awaited<ReturnType<typeof previewMitTax>>>, deadline?: number) {
  const { request, route } = invoice;
  const digest = taxDigest(invoice);
  const result = await taxOperation({ db, orgId, ...route }, tax, "quote", request, request.currency, () => {
    const timeoutMs = deadline === undefined ? 5000 : Math.min(5000, deadline - Date.now());
    if (timeoutMs <= 0) throw new Error("MIT quote deadline elapsed");
    return tax.calculateTax(request, { timeoutMs, retries: 0 });
  }).catch(unavailableQuote);
  return { id: request.scope, digest, result };
}

export type MitQuote = Awaited<ReturnType<typeof quoteMitTax>>;

export async function prepareMitSnapshot(tx: Tx, contract: ContractRow, tax: TaxProviderPort | undefined, now: Date, preview?: MitQuote): Promise<Snapshot | null> {
  const { orgId, currency } = contract;
  // Shop settings, exemption, address and discount can change independently of the contract revision.
  const inputs = await snapshotInputs(tx, contract, tax, now, preview?.id ?? randomUUIDv7(), "lock");
  if (!inputs) return null;
  const { id, provider, shipping, terms, applied, lines, subtotal, shippingMinor, discount, origin, invoice } = inputs;
  if (preview && !invoice) return null;
  const quote: FrozenTax = {
    provider, taxProvider: null, taxAccountId: null, expiresAt: null, calculationId: null, taxMinor: "0", shippingTaxMinor: "0",
  };
  let taxMinor = 0n;
  if (invoice) {
    if (!preview || preview.digest !== taxDigest(invoice)) return null;
    const { route } = invoice;
    const { result } = preview;
    if (!result || result.taxMinor < 0n || (result.expiresAt !== null && !(Date.parse(result.expiresAt) > now.getTime()))) return null;
    taxMinor = result.taxMinor;
    const taxes: bigint[] = [];
    for (const [i, line] of lines.entries()) {
      const amount = result.lineTaxes?.[line.lineId] ?? (taxMinor === 0n ? 0n : undefined);
      if (amount == null || amount < 0n || (terms.taxesIncluded && amount > invoice.request.lines[i].amountMinor)) return null;
      taxes.push(amount);
      line.taxMinor = String(amount);
    }
    const shippingTax = subtractMinor(taxMinor, sumMinor(taxes));
    if (shippingTax < 0n || (shippingMinor === 0n && shippingTax !== 0n) || (terms.taxesIncluded && shippingTax > shippingMinor)) return null;
    quote.shippingTaxMinor = String(shippingTax);
    Object.assign(quote, route, { calculationId: result.calculationId ?? id, expiresAt: result.expiresAt, taxMinor: String(taxMinor) });
  }
  const total = subtractMinor(sumMinor([subtotal, shippingMinor, terms.taxesIncluded ? 0n : taxMinor]), discount);
  const money: FrozenMoney = {
    contractId: contract.id, cycleIndex: contract.cyclesBilled, discountId: applied?.id ?? null,
    subtotalMinor: String(subtotal), discountMinor: String(discount), shippingMinor: String(shippingMinor), totalMinor: String(total),
    market: { ...terms, rateFetchedAt: terms.rateFetchedAt?.toISOString() ?? null },
  };
  const extraExcluded = contract.lines.some(l => l.attributes?.length)
    ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
    : [];
  const details: Details = {
    shipping, billingAddress: origin?.billingAddress ?? null, note: contract.note,
    attributes: await contractAttributes(tx, contract, origin), lineAttributes: contract.lines.map(l => recurringLineAttributesOf(l.attributes, extraExcluded)),
  };
  const sealed = sealSecret(orgId, `mit-delivery:${id}`, JSON.stringify(details), id);
  const [snapshot] = await tx.insert(paymentSnapshots).values({
    orgId, id, currency, money, lines, tax: quote, createdAt: now, customerDetailsCiphertext: Buffer.from(JSON.stringify(sealed)),
  }).returning();
  return snapshot;
}

export async function createMitOrder(
  tx: Tx, orgId: string, contract: ContractRow, claim: typeof subscriptionCycleCharges.$inferSelect,
  providerPaymentId: string, now: Date,
) {
  const provider = contract.paymentProvider;
  if (!claim.snapshotId || !provider || provider === "stripe" || !providerPaymentId ||
    contract.orgId !== orgId || contract.billingEngine !== "archway_mit" || claim.orgId !== orgId ||
    claim.billingEngine !== "archway_mit" || claim.contractId !== contract.id || claim.cycleIndex !== contract.cyclesBilled) {
    throw new Error("Invalid MIT renewal");
  }
  const [snapshot] = await tx.select().from(paymentSnapshots)
    .where(and(eq(paymentSnapshots.orgId, orgId), eq(paymentSnapshots.id, claim.snapshotId))).for("share");
  const money = snapshot.money as FrozenMoney;
  const quote = snapshot.tax as FrozenTax;
  if (money.contractId !== contract.id || money.cycleIndex !== claim.cycleIndex || snapshot.currency !== contract.currency) {
    throw new Error("MIT snapshot mismatch");
  }
  const details: Details | null = snapshot.customerDetailsCiphertext ? JSON.parse(openSecret(orgId, {
    ...JSON.parse(snapshot.customerDetailsCiphertext.toString()), name: `mit-delivery:${snapshot.id}`,
  })) : null;
  const extraExcluded = details?.lineAttributes.some(attrs => attrs?.length)
    ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
    : [];
  const lines = (snapshot.lines as FrozenLine[]).map((l, i) => ({ ...l, attributes: recurringLineAttributesOf(details?.lineAttributes[i], extraExcluded) }));
  const { currency } = snapshot;
  const [customer] = await tx.select({ email: customers.email, phone: customers.phone }).from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, contract.customerId)));
  const discount = BigInt(money.discountMinor);
  const taxMinor = BigInt(quote.taxMinor);
  const shippingMinor = BigInt(money.shippingMinor);
  const shippingTaxMinor = BigInt(quote.shippingTaxMinor);
  const included = money.market.taxesIncluded ? placeTaxIncluded({ currency, lines, shippingMinor, taxMinor, shippingTaxMinor }) : null;
  const subtotal = included?.subtotalMinor ?? BigInt(money.subtotalMinor);
  const shipping = included?.shippingMinor ?? shippingMinor;
  const totalMinor = mitTotal(snapshot);
  const orderId = claim.id;
  const checkoutId = snapshot.id;
  const cartId = randomUUIDv7();
  const { orderNumber, legacyIds: [legacyId] } = await allocateOrderCountersInTx(tx, orgId, 1);
  const common = {
    orgId, currency, ...routeColumns(contract), providerPaymentId, ...taxColumns(quote), createdAt: now,
    subtotalMinor: subtotal, discountMinor: discount, shippingMinor: shipping, taxMinor, totalMinor,
    shippingTaxMinor,
  };
  await tx.insert(carts).values({
    orgId, id: cartId, token: `subscription-renewal-${orderId}`, keySha256: "subscription-renewal",
    currency, status: "completed", createdAt: now, updatedAt: now,
  });
  const [checkout] = await tx.insert(checkouts).values({
    ...common, ...money.market, rateFetchedAt: money.market.rateFetchedAt ? new Date(money.market.rateFetchedAt) : null,
    id: checkoutId, cartId, cartVersion: 0, status: "completed", mode: "recurring", billingEngine: "archway_mit",
    lines, expiresAt: now, taxQuoteSnapshotId: snapshot.id, taxCalculationId: quote.calculationId,
  }).returning();
  const [order] = await tx.insert(orders).values({
    ...common, ...orderMarket(checkout, { subtotal, discount, shipping, tax: taxMinor }),
    id: orderId, legacyId, number: orderNumber, checkoutId, customerId: contract.customerId,
    email: details ? customer.email : null, phone: details ? customer.phone : null, placedAt: now, updatedAt: now,
    subscriptionContractId: contract.id, mitClaimId: claim.id, providerAmountTotalMinor: totalMinor,
    financialStatus: "paid", capturedMinor: totalMinor, attributes: details?.attributes ?? [], note: details?.note,
    shippingAddress: details?.shipping.address, billingAddress: details?.billingAddress,
    shippingMethod: details && lines.some(l => l.requiresShipping) ? {
      ...details.shipping.originMethod, title: details.shipping.title ?? "Subscription delivery", amountMinor: String(shippingMinor),
    } : null,
  }).returning();
  const plans = await loadPlans(tx, orgId, lines.filter(l => !l.sellingPlanLegacyId).map(l => l.sellingPlanId));
  await tx.insert(orderLines).values((included?.lines ?? lines).map(l => ({
    orgId, id: randomUUIDv7(), orderId, variantId: l.variantId, productId: l.productId, productTitle: l.productTitle,
    variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, unitPriceMinor: BigInt(l.unitMinor), discountMinor: BigInt(l.discountMinor),
    sellingPlanId: l.sellingPlanLegacyId ? BigInt(l.sellingPlanLegacyId) : plans.get(l.sellingPlanId)?.plan.legacyId,
    requiresShipping: l.requiresShipping, attributes: l.attributes, components: l.components ?? [],
    taxMinor: BigInt(l.taxMinor ?? "0"), taxReference: l.lineId,
    taxRecoveryState: "known" as const,
  })));
  if (money.discountId && discount > 0n) {
    const [applied] = await tx.select().from(subscriptionDiscounts).where(and(
      eq(subscriptionDiscounts.orgId, orgId), eq(subscriptionDiscounts.contractId, contract.id),
      eq(subscriptionDiscounts.billingEngine, "archway_mit"), eq(subscriptionDiscounts.id, money.discountId),
    )).for("update");
    const allocation = lines.flatMap(l => l.allocations)[0];
    await tx.insert(orderDiscounts).values({
      orgId, id: randomUUIDv7(), orderId, code: allocation.code, discountCodeId: applied.discountCodeId,
      kind: allocation.kind, percentOff: allocation.percentOff, amountMinor: discount,
    });
    await countDiscountedCycle(tx, orgId, applied, now);
  }
  await reserveLegacyIdsBeforeStockInTx(tx, orgId, legacyIdsAfterStock(lines, false));
  const stockProblem = await commitStock(tx, orgId, orderId, lines);
  await syncFulfillmentOrders(tx, order, now);
  const routing = await routeLocalDelivery(tx, order, now);
  const issues = [stockProblem, routing.left && LOCAL_DELIVERY_LEFT, !details && "Customer details erased"].filter(Boolean);
  if (issues.length) await tx.update(orders).set({ attentionReason: issues.join("; ") })
    .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  await tx.insert(paymentTransactions).values({
    orgId, id: randomUUIDv7(), orderId, kind: "sale", status: "succeeded", amountMinor: totalMinor, currency,
    provider, providerAccountId: contract.providerAccountId, merchantAccountId: contract.merchantAccountId,
    providerObjectId: providerPaymentId, providerPaymentId, providerCurrency: currency, createdAt: now,
    providerEventId: `mit:${provider}:${claim.id}:${claim.attemptNumber}:success`,
  });
  const assessed = await assessOrder(tx, orgId, orderId, now, { deferEvent: true });
  await queueOrderCreated(tx, assessed.order, { subscriptionContractId: Number(contract.legacyId) });
  await queueOrderPaid(tx, assessed.order, { timing: "separate", riskAssessment: assessed });
  await assessed.queueRiskEvent?.();
  return assessed.order;
}
