import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { CostThrottle } from "../../admin-graphql/cost.ts";
import { parseMoneyToMinor } from "../../admin-graphql/gids.ts";
import { seedShop, testDatabase } from "../../checkout/test-support.ts";
import { fulfillmentLines, fulfillments, orderDiscounts, orderEdits, orderLines, orders, paymentTransactions, refundLines, refunds } from "../../db/schema.ts";
import { seedKey, testKey } from "../../governance/test-support.ts";
import { money } from "../../money/money.ts";
import { allocateLinePrices, shopFulfillmentMoney, shopOrderLines, shopRefundMoney } from "../../money/shopify.ts";
import { setLogSink } from "../../ops/log.ts";
import { createApp, opsDepsFromEnv } from "../../server.ts";
import { renderPayload } from "./render.ts";
import "./orders.ts";

const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);
const abs = (value: bigint) => value < 0n ? -value : value;
const round = (numerator: bigint, denominator: bigint) => (2n * numerator + denominator) / (2n * denominator);
const distanceToMultiple = (value: bigint, divisor: bigint) => {
  const remainder = value % divisor;
  return remainder < divisor - remainder ? remainder : divisor - remainder;
};
const rates = [
  { currency: "JPY", exchangeRate: "200", numerator: 1n, denominator: 2n },
  { currency: "JPY", exchangeRate: "108.37", numerator: 10000n, denominator: 10837n },
  { currency: "USD", exchangeRate: "0.73", numerator: 100n, denominator: 73n },
  { currency: "EUR", exchangeRate: "0.68", numerator: 100n, denominator: 68n },
];
const date = new Date("2026-10-01T00:00:00Z");
const xid = randomUUIDv7;

function seedOrder(rate: typeof rates[number], lines: Line[], shippingMinor: bigint, shippingTaxMinor: bigint) {
  const subtotalMinor = sum(lines.map((l) => l.unitPriceMinor * BigInt(l.quantity)));
  const discountMinor = sum(lines.map((l) => l.discountMinor));
  const taxMinor = sum(lines.map((l) => l.taxMinor)) + shippingTaxMinor;
  const convert = (minor: bigint) => round(minor * rate.numerator, rate.denominator);
  const shopSubtotalMinor = convert(subtotalMinor);
  const shopDiscountMinor = convert(discountMinor);
  const shopShippingMinor = convert(shippingMinor);
  const shopTaxMinor = convert(taxMinor);
  return {
    currency: rate.currency, exchangeRate: rate.exchangeRate, shopCurrency: "CAD",
    subtotalMinor, discountMinor, shippingMinor, shippingTaxMinor, taxMinor,
    totalMinor: subtotalMinor - discountMinor + shippingMinor + taxMinor,
    shopSubtotalMinor, shopDiscountMinor, shopShippingMinor, shopTaxMinor,
    shopTotalMinor: shopSubtotalMinor - shopDiscountMinor + shopShippingMinor + shopTaxMinor,
  };
}

const line = (id: string, quantity: number, unitPriceMinor: bigint, discountMinor = 0n, taxMinor = 0n) =>
  ({ id, quantity, unitPriceMinor, discountMinor, taxMinor, addedByEditId: null, addedByReturnId: null });
type Line = ReturnType<typeof line>;
type Refund = Parameters<typeof shopRefundMoney>[1][number];

test("P2. A one-unit fulfillment reads the allocated gross of CAD 17.80", () => {
  const lines = [1299n, 883n, 1096n, 1236n, 1539n, 724n, 1093n].map((unit, i) => line(String(i), 1, unit));
  const order = seedOrder(rates[2], lines, 41n, 1023n);
  const prices = shopOrderLines(order, lines);
  const shipped = shopFulfillmentMoney(prices, lines, [{ id: "f", status: "success" }], [{ fulfillmentId: "f", orderLineId: "0", quantity: 1 }]);
  assert.equal(order.shopSubtotalMinor, 10781n);
  assert.equal(prices.get("0")?.unit, 1780n);
  assert.equal(shipped.get("f:0")?.total, 1780n);
});

test("P2. One and ten units at the same price reconcile within one minor unit", () => {
  const lines = [line("one", 1, 500n), line("ten", 10, 500n)];
  const order = seedOrder(rates[2], lines, 41n, 0n);
  const prices = shopOrderLines(order, lines);
  assert.equal(order.shopSubtotalMinor, 7534n);
  assert.deepEqual([...prices.values()].map((price) => price.unit), [684n, 685n]);
});

test("Large quantities find the nearest gross across reachable remainders", () => {
  const lines = [line("even", 1_000_000_000, 1n), line("odd", 1_000_000_001, 1n)];
  const order = seedOrder(rates[1], lines, 0n, 0n);
  const prices = shopOrderLines(order, lines);
  assert.equal(sum([...prices.values()].map((p) => p.total)), order.shopSubtotalMinor);
  assert.equal(sum(lines.map((l) => prices.get(l.id)!.unit * BigInt(l.quantity))), 2_000_000_000n);
});

test("P2. A discounted quantity-one line shows the stored net in both price fields", () => {
  const lines = [line("one", 1, 500n, 50n, 28n)];
  const order = seedOrder(rates[2], lines, 41n, 0n);
  assert.deepEqual(shopOrderLines(order, lines).get("one"), { unit: 685n, total: 685n, discount: 68n, net: 617n, netUnit: 617n, tax: 38n });
});

test("A line with zero presentment discount keeps zero shop discount", () => {
  const lines = [line("paid", 1, 816n), line("gift", 1, 502n, 502n)];
  const order = seedOrder(rates[2], lines, 0n, 0n);
  const prices = shopOrderLines(order, lines);
  assert.deepEqual([...prices.values()].map(({ unit, total, discount, net }) => [unit, total, discount, net]), [
    [1117n, 1117n, 0n, 1117n], [688n, 688n, 688n, 0n],
  ]);
});

test("Lines with zero presentment net keep zero shop net when their gross rounds up", () => {
  const lines = [line("gift-1", 1, 1n, 1n), line("gift-2", 1, 1n, 1n), line("paid", 1, 1n)];
  const order = seedOrder(rates[0], lines, 0n, 0n);
  const prices = [...shopOrderLines(order, lines).values()];
  assert.deepEqual(prices.map(({ net }) => net), [0n, 0n, 1n]);
  assert.equal(sum(prices.map(({ discount }) => discount)), 1n);
  assert.equal(sum(prices.map(({ total }) => total)), 2n);
});

test("A free unit stays free when paid lines can absorb its rounding cent", () => {
  const lines = [line("gift", 1, 5n, 5n), line("paid-one", 1, 3n), line("paid-two", 2, 2n)];
  const order = seedOrder(rates[2], lines, 0n, 0n);
  const prices = [...shopOrderLines(order, lines).values()];
  assert.equal(prices[0].unit, 7n);
  assert.equal(prices[0].discount, 7n);
  assert.equal(sum(prices.map(({ unit }, i) => unit * BigInt(lines[i].quantity))), 16n);
});

test("A free unit stays free when paid whole-unit prices cannot express the remaining gross", () => {
  const lines = [line("gift", 1, 10n, 10n), line("paid", 10, 10n)];
  const order = seedOrder(rates[2], lines, 0n, 0n);
  const prices = [...shopOrderLines(order, lines).values()];
  assert.deepEqual(prices.map(({ unit, total, discount, net }) => [unit, total, discount, net]), [
    [14n, 14n, 14n, 0n], [14n, 137n, 0n, 137n],
  ]);
});

const zero = { subtotal: 0n, tax: 0n };
function entry(key: string, lines: Refund["lines"], shipping = zero, adjustment = zero): Refund {
  const amount = sum([...lines, shipping, adjustment].map(({ subtotal, tax }) => subtotal + tax));
  return { key, live: true, amount, lines, shipping, adjustment, transactions: [{ id: key, status: "succeeded", amountMinor: amount }] };
}

test("P2. Eight successive refunds return exactly CAD 122.38 and CAD 14.01 in tax", () => {
  const amounts = [1468n, 998n, 1238n, 1397n, 1739n, 818n, 1235n];
  const taxes = [169n, 115n, 142n, 161n, 200n, 94n, 142n];
  const lines = amounts.map((amount, i) => line(String(i), 1, amount - taxes[i], 0n, taxes[i]));
  const order = seedOrder(rates[2], lines, 41n, 0n);
  const entries = lines.map((l) => entry(l.id, [{ key: l.id, subtotal: l.unitPriceMinor, tax: l.taxMinor }]));
  entries.push(entry("shipping", [], { subtotal: 41n, tax: 0n }));
  const ledger = shopRefundMoney(order, entries)!;
  assert.equal(sum([...ledger.refunds.values()].map(({ total }) => total)), 12238n);
  assert.equal(sum([...ledger.transactions.values()]), 12238n);
  assert.equal(sum([...ledger.refunds.values()].flatMap(({ lines }) => [...lines.values()].map(({ tax }) => tax))), 1401n);
});

test("A tax-only refund carries a signed adjustment when the shop amount rounds to zero", () => {
  const lines = [line("one", 1, 3n, 0n, 3n)];
  const order = seedOrder(rates[0], lines, 0n, 0n);
  const entries = [
    entry("net", [{ key: "one", subtotal: 1n, tax: 0n }]),
    entry("tax", [{ key: "one", subtotal: 0n, tax: 1n }]),
  ];
  const second = shopRefundMoney(order, entries)!.refunds.get("tax")!;
  assert.equal(second.total, 0n);
  assert.deepEqual(second.lines.get("one"), { subtotal: 0n, tax: 1n });
  assert.deepEqual(second.adjustment, { subtotal: -1n, tax: 0n });
});

test("Pending legs preview their amount without shifting settled refund shares", () => {
  const lines = [line("one", 1, 3n, 0n, 3n)];
  const order = seedOrder(rates[0], lines, 0n, 0n);
  const split = {
    ...entry("split", [{ key: "one", subtotal: 1n, tax: 1n }]),
    pending: { amount: 1n, tax: 1n },
    transactions: [
      { id: "gift", amountMinor: 1n, status: "succeeded" },
      { id: "card", amountMinor: 1n, status: "pending" },
    ],
  };
  const later = entry("later", [{ key: "one", subtotal: 0n, tax: 1n }]);
  const ledger = shopRefundMoney(order, [split, later])!;
  assert.equal(ledger.presentmentTotal, 2n);
  assert.equal(ledger.total, 1n);
  assert.equal(ledger.tax, 1n);
  assert.equal(ledger.transactions.get("gift"), 1n);
  assert.equal(ledger.transactions.get("card"), 1n);
  assert.equal(ledger.transactions.get("later"), 0n);
});

function grid(seed: number) {
  let state = seed >>> 0;
  const int = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * max);
  };
  const shuffle = <T>(items: T[]) => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  };
  return { int, shuffle };
}

function placedParts(lines: Line[]) {
  return lines.map((l) => ({ key: l.id, subtotal: l.unitPriceMinor * BigInt(l.quantity) - l.discountMinor, tax: l.taxMinor }));
}

function refundSequences(parts: Refund["lines"], shipping: typeof zero, random: ReturnType<typeof grid>) {
  const a = parts[0];
  const first = { key: a.key, subtotal: a.subtotal / 2n, tax: a.tax / 2n };
  const remainder = { key: a.key, subtotal: a.subtotal - first.subtotal, tax: a.tax - first.tax };
  const split = 3 + random.int(6);
  const shuffled = Array.from({ length: split }, (_, i) => {
    const slice = (minor: bigint) => minor * BigInt(i + 1) / BigInt(split) - minor * BigInt(i) / BigInt(split);
    return entry(String(i), parts.map((p) => ({ key: p.key, subtotal: slice(p.subtotal), tax: slice(p.tax) })),
      { subtotal: slice(shipping.subtotal), tax: slice(shipping.tax) });
  });
  return [
    [entry("all", parts, shipping)],
    [...parts.map((p) => entry(p.key, [p])), entry("freight", [], shipping)],
    [entry("partial", [first]), entry("rest", [remainder, ...parts.slice(1)], shipping)],
    [entry("freight", [], shipping), entry("lines", parts)],
    [entry("first", parts.slice(0, 1)), entry("rest", parts.slice(1), shipping)],
    random.shuffle(shuffled),
  ];
}

function shipmentSplit(lines: Line[], mode: number) {
  const heads: { id: string; status: "success" }[] = [];
  const rows: { fulfillmentId: string; orderLineId: string; quantity: number }[] = [];
  const shipments = lines.map(({ quantity }) => mode === 0 ? [quantity] : mode === 1
    ? Array.from({ length: quantity }, () => 1) : [1, quantity - 1].filter(Boolean));
  for (let i = 0; i < Math.max(...shipments.map((s) => s.length)); i++) {
    const id = xid();
    heads.push({ id, status: "success" });
    for (const [j, line] of lines.entries()) {
      if (shipments[j][i]) rows.push({ fulfillmentId: id, orderLineId: line.id, quantity: shipments[j][i] });
    }
  }
  return { heads, rows };
}

const orderFields = {
  subtotal_price_set: "subtotalPriceSet",
  total_discounts_set: "totalDiscountsSet",
  total_shipping_price_set: "totalShippingPriceSet",
  total_tax_set: "totalTaxSet",
  total_price_set: "totalPriceSet",
  current_subtotal_price_set: "currentSubtotalPriceSet",
  current_total_price_set: "currentTotalPriceSet",
} as const;
const fields = (...names: string[]) => names.map((name) => `${name} { ...M }`).join(" ");
const query = `
  fragment M on MoneyBag { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
  query($id: ID!) { order(id: $id) {
    ${fields(...Object.values(orderFields), "totalRefundedSet")}
    lineItems(first: 7) { nodes { id ${fields("originalUnitPriceSet", "originalTotalSet", "discountedUnitPriceSet", "discountedTotalSet", "totalDiscountSet")} } }
    fulfillments(first: 10) { id fulfillmentLineItems(first: 7) { nodes { quantity ${fields("originalTotalSet", "discountedTotalSet")}
      lineItem { id ${fields("originalUnitPriceSet", "totalDiscountSet")} } } } }
    refunds(first: 8) { id ${fields("totalRefundedSet")}
      refundLineItems(first: 7) { nodes { lineItem { id ${fields("originalUnitPriceSet", "totalDiscountSet")} } ${fields("subtotalSet", "totalTaxSet")} } }
      refundShippingLines(first: 1) { nodes { ${fields("subtotalAmountSet", "taxAmountSet")} } }
      orderAdjustments(first: 1) { nodes { ${fields("amountSet", "taxAmountSet")} } }
      transactions(first: 2) { nodes { id ${fields("amountSet")} } }
    }
  } }
`;
type Price = { amount: string; currencyCode: string };
type Bag = { shopMoney: Price; presentmentMoney: Price };
type RestPrice = { amount: string; currency_code: string };
type RestBag = { shop_money: RestPrice; presentment_money: RestPrice };
const minor = (price: Price) => parseMoneyToMinor(price.amount, price.currencyCode)!;
const rest = (price: RestPrice) => ({ amount: price.amount, currencyCode: price.currency_code });
const hookShop = (bag: RestBag) => minor(rest(bag.shop_money));
const adminShop = (bag: Bag) => minor(bag.shopMoney);
function parity(hook: RestBag, admin: Bag, sign = 1n) {
  assert.equal(hook.shop_money.currency_code, admin.shopMoney.currencyCode);
  assert.equal(hook.presentment_money.currency_code, admin.presentmentMoney.currencyCode);
  assert.equal(hookShop(hook) * sign, adminShop(admin));
  assert.equal(minor(rest(hook.presentment_money)) * sign, minor(admin.presentmentMoney));
}

const fullGrid = process.env.SHOP_MONEY_FULL_GRID === "1";

test("Seeded market orders reconcile through webhook and GraphQL money bags", { timeout: fullGrid ? 900_000 : 145_000 }, async (t) => {
  const dbFixture = await testDatabase("shopmoneygrid");
  t.after(() => dbFixture.drop());
  const restoreLogs = setLogSink(() => {});
  t.after(restoreLogs);
  const { db } = dbFixture;
  const { orgId, locationId } = await seedShop(db);
  const owner = testKey("shop-money-grid");
  await seedKey(db, orgId, owner);
  const ops = opsDepsFromEnv({}, db);
  ops.adminGraphql = { throttle: new CostThrottle({ maximumAvailable: 1_000_000, restoreRate: 1_000_000, maxSingleQueryCost: 30_000 }) };
  const app = await createApp(db, undefined, ops);
  const random = grid(0x314129);
  let count = 0;
  let compared = 0;
  const orderResiduals: string[][] = [];
  const shipmentResiduals: string[][] = [];
  let exactOutsideOneMinorUnit = 0;
  let freeLines = 0;
  let pinnedUnitResiduals = 0;
  let runs = 0;
  let splits = 0;
  for (const rate of rates) for (const size of [1, 3, 7]) for (const baseQuantity of [1, 2, 10]) for (let sample = 0; sample < 56; sample++) {
    const legacyId = ++count;
    const lines = Array.from({ length: size }, (_, i) => line(xid(), i && sample % 2 ? [1, 2, 10][random.int(3)] : baseQuantity,
      BigInt(20 + random.int(1500)), BigInt(sample % 3 ? random.int(16) : 0), BigInt(sample % 5 ? random.int(100) : 0)));
    if (sample % 11 === 0 && size > 1) lines[0].discountMinor = lines[0].unitPriceMinor * BigInt(lines[0].quantity);
    const shipping = { subtotal: BigInt(sample % 4 ? 10 + random.int(150) : 0), tax: BigInt(sample % 4 ? random.int(15) : 0) };
    const order = seedOrder(rate, lines, shipping.subtotal, shipping.tax);
    const prices = shopOrderLines(order, lines);
    const gross = order.shopSubtotalMinor;
    const grossOnly = allocateLinePrices(money(gross, order.shopCurrency), lines);
    const weight = order.subtotalMinor;
    const options = lines.map((l) => {
      const ideal = gross * l.unitPriceMinor;
      const floor = ideal / weight;
      return [floor - 1n, floor, floor + 1n]
        .filter((u) => u >= 0n && abs(u * weight - ideal) <= weight).map((u) => u * BigInt(l.quantity));
    });
    const attainable = options.reduce((prior, values) => new Set([...prior].flatMap((s) => values.map((v) => s + v))), new Set([0n]));
    if (attainable.has(gross)) for (const [i, l] of lines.entries()) {
      assert.ok(abs(grossOnly[i].unit * weight - gross * l.unitPriceMinor) <= weight, `order ${legacyId} unit deviation`);
    }
    const quantityDivisor = BigInt(Math.min(...lines.map((l) => l.quantity)));
    assert.ok(lines.every((l) => BigInt(l.quantity) % quantityDivisor === 0n));
    const unitGross = sum(lines.map((l, i) => grossOnly[i].unit * BigInt(l.quantity)));
    if (gross % quantityDivisor === 0n) {
      assert.equal(unitGross, gross);
      if (!attainable.has(gross)) exactOutsideOneMinorUnit++;
    }
    else {
      assert.equal(abs(gross - unitGross), distanceToMultiple(gross, quantityDivisor));
      orderResiduals.push([legacyId, gross, unitGross, quantityDivisor].map(String));
    }
    let lockedGross = 0n;
    const flexible = lines.filter((l) => {
      const quantity = BigInt(l.quantity);
      const { total, discount, unit } = prices.get(l.id)!;
      if (l.discountMinor !== l.unitPriceMinor * quantity || total % quantity !== 0n) return true;
      assert.equal(unit * quantity, discount, `order ${legacyId} free line whole-unit gross`);
      lockedGross += total;
      return false;
    });
    const flexibleDivisor = flexible.length ? BigInt(Math.min(...flexible.map((l) => l.quantity))) : 1n;
    const actualUnitGross = sum(lines.map((l) => prices.get(l.id)!.unit * BigInt(l.quantity)));
    const actualDistance = abs(gross - actualUnitGross);
    assert.equal(actualDistance, distanceToMultiple(gross - lockedGross, flexibleDivisor), `order ${legacyId} projected unit gross`);
    if (actualDistance > abs(gross - unitGross)) pinnedUnitResiduals++;
    assert.equal(sum([...prices.values()].map((p) => p.total)), gross);
    assert.equal(sum([...prices.values()].map((p) => p.net)), gross - order.shopDiscountMinor);
    assert.equal(sum([...prices.values()].map((p) => p.discount)), order.shopDiscountMinor);
    for (const l of lines) {
      const price = prices.get(l.id)!;
      if (l.discountMinor === 0n) assert.equal(price.discount, 0n, `order ${legacyId} undiscounted line`);
      if (l.discountMinor === l.unitPriceMinor * BigInt(l.quantity)) {
        assert.equal(price.net, 0n, `order ${legacyId} free line`);
        freeLines++;
      }
    }
    const allocatedLineTax = order.taxMinor === 0n ? 0n : round((order.taxMinor - shipping.tax) * order.shopTaxMinor, order.taxMinor);
    assert.equal(sum([...prices.values()].map((p) => p.tax)), allocatedLineTax);

    const sequences = refundSequences(placedParts(lines), shipping, random);
    for (const sequence of sequences) {
      const ledger = shopRefundMoney(order, sequence)!;
      let soFar = 0n;
      let soFarTax = 0n;
      let given = 0n;
      let givenTax = 0n;
      for (const refund of sequence) {
        const actual = ledger.refunds.get(refund.key)!;
        const parts = [...actual.lines.values(), actual.shipping, actual.adjustment];
        const tax = sum(parts.map((p) => p.tax));
        assert.equal(sum(parts.map((p) => p.subtotal + p.tax)), actual.total);
        assert.equal(ledger.transactions.get(refund.key), actual.total);
        soFar += refund.amount;
        soFarTax += sum([...refund.lines, refund.shipping].map((p) => p.tax));
        given += actual.total;
        givenTax += tax;
        assert.equal(given, round(soFar * order.shopTotalMinor, order.totalMinor));
        assert.equal(givenTax, order.taxMinor ? round(soFarTax * order.shopTaxMinor, order.taxMinor) : 0n);
      }
      assert.equal(given, order.shopTotalMinor);
      assert.equal(givenTax, order.shopTaxMinor);
      runs++;
    }
    const shipments = Array.from({ length: 3 }, (_, mode) => shipmentSplit(lines, mode));
    for (const { heads, rows } of shipments) {
      const fulfilled = shopFulfillmentMoney(prices, lines, heads, rows);
      assert.equal(sum([...fulfilled.values()].map((p) => p.total)), gross);
      splits++;
    }

    if (!fullGrid && sample >= 6) continue;
    compared++;
    if (fullGrid && compared % 252 === 0) console.log(`Compared ${compared} market orders`);
    const id = xid();
    const edit = sample % 7 === 0 ? 1 : sample % 7 === 1 ? -1 : 0;
    await db.insert(orders).values({
      ...order, id, orgId, legacyId: BigInt(legacyId), number: legacyId, placedAt: date,
      stripeCheckoutSessionId: `grid-${legacyId}`, stripeAmountTotalMinor: order.totalMinor, capturedMinor: order.totalMinor,
      refundedMinor: order.totalMinor, financialStatus: "refunded", taxesIncluded: sample % 5 === 0, shippingMethod: { title: "Ground" },
    });
    await db.insert(orderLines).values(lines.map((l, i) => ({
      ...l, orderId: id, orgId, shopifyLinePosition: i, productTitle: `Line ${i}`, variantTitle: "Default Title",
      editedQuantity: i === 0 && edit ? l.quantity + edit : null,
    })));
    if (order.discountMinor) await db.insert(orderDiscounts).values({
      id: xid(), orderId: id, orgId, code: "GRID", kind: "fixed_amount", amountMinor: order.discountMinor,
    });
    if (edit) await db.insert(orderEdits).values({
      id: xid(), orgId, orderId: id, actor: "grid", changes: [], priceDifferenceMinor: BigInt(edit) * lines[0].unitPriceMinor,
    });
    const { heads, rows } = shipments[sample % shipments.length];
    await db.insert(fulfillments).values(heads.map((f, i) => ({ ...f, orgId, orderId: id, locationId, createdAt: new Date(date.getTime() + i) })));
    await db.insert(fulfillmentLines).values(rows.map((f) => ({ ...f, orgId, orderId: id })));
    const refundsToStore = sequences[sample % sequences.length].filter((r) => r.amount > 0n);
    const storedRefunds = refundsToStore.map((r, i) => ({
      id: xid(), orgId, orderId: id, status: "succeeded" as const, stripeRefundId: `re_grid_${legacyId}_${i}`,
      createdAt: new Date(date.getTime() + i), amountMinor: r.amount, shippingMinor: r.shipping.subtotal,
      taxMinor: sum(r.lines.map((l) => l.tax)) + r.shipping.tax,
    }));
    await db.insert(refunds).values(storedRefunds);
    const refundedLines = refundsToStore.flatMap((r, i) => r.lines.filter((l) => l.subtotal || l.tax).map((l) => ({
      orgId, orderId: id, refundId: storedRefunds[i].id, orderLineId: l.key, quantity: 1,
      amountMinor: l.subtotal, subtotalMinor: l.subtotal, taxMinor: l.tax,
    })));
    if (refundedLines.length) await db.insert(refundLines).values(refundedLines);
    await db.insert(paymentTransactions).values(storedRefunds.map((r) => ({
      id: xid(), orgId, orderId: id, providerEventId: r.id, stripeObjectId: r.stripeRefundId,
      currency: order.currency, kind: "refund" as const, status: "succeeded" as const, amountMinor: r.amountMinor,
    })));
    const [response, payload] = await Promise.all([
      app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": owner },
        body: JSON.stringify({ query, variables: { id: `gid://shopify/Order/${legacyId}` } }),
      }),
      renderPayload({ db, orgId, shopDomain: "grid.test", metafieldNamespaces: [], at: date, topic: "orders/updated" }, { id: String(legacyId) }),
    ]);
    const { data, errors } = await response.json() as { data: { order: any }; errors?: unknown };
    assert.equal(errors, undefined, JSON.stringify(errors));
    const admin = data.order;
    const hook = payload as Record<string, any>;
    for (const [hookField, adminField] of Object.entries(orderFields)) parity(hook[hookField], admin[adminField]);
    assert.equal(hookShop(hook.subtotal_price_set), gross - order.shopDiscountMinor);
    assert.equal(hookShop(hook.current_total_tax_set), 0n);
    assert.equal(adminShop(admin.totalRefundedSet), order.shopTotalMinor);
    for (const l of hook.line_items) {
      const g = admin.lineItems.nodes.find((row: any) => row.id === l.admin_graphql_api_id);
      const stored = lines.find((row) => `gid://shopify/LineItem/${row.id}` === g.id)!;
      parity(l.price_set, g.originalUnitPriceSet);
      parity(l.total_discount_set, g.totalDiscountSet);
      for (const d of l.discount_allocations) parity(d.amount_set, g.totalDiscountSet);
      assert.equal(adminShop(g.originalTotalSet) - adminShop(g.totalDiscountSet), adminShop(g.discountedTotalSet));
      if (stored.discountMinor === 0n) assert.equal(hookShop(l.total_discount_set), 0n);
      if (stored.discountMinor === stored.unitPriceMinor * BigInt(stored.quantity)) {
        const quantity = BigInt(stored.quantity);
        const discount = hookShop(l.total_discount_set);
        assert.equal(adminShop(g.discountedTotalSet), 0n);
        if (discount % quantity === 0n) assert.equal(hookShop(l.price_set) * quantity, discount);
      }
    }
    assert.equal(sum(admin.lineItems.nodes.map((l: any) => adminShop(l.originalTotalSet))), gross);
    assert.equal(sum(admin.lineItems.nodes.map((l: any) => adminShop(l.discountedTotalSet))), gross - order.shopDiscountMinor);
    assert.equal(sum(hook.line_items.flatMap((l: any) => l.tax_lines.map((x: any) => hookShop(x.price_set)))), allocatedLineTax);
    let fulfilledGross = 0n;
    for (const [i, f] of hook.fulfillments.entries()) {
      const g = admin.fulfillments.find((row: any) => row.id === f.admin_graphql_api_id);
      for (const [j, l] of f.line_items.entries()) {
        const shipped = g.fulfillmentLineItems.nodes.find((row: any) => row.lineItem.id === l.admin_graphql_api_id);
        const placed = admin.lineItems.nodes.find((row: any) => row.id === l.admin_graphql_api_id);
        assert.deepEqual(shipped.lineItem.originalUnitPriceSet, placed.originalUnitPriceSet);
        parity(l.total_discount_set, shipped.lineItem.totalDiscountSet);
        const total = adminShop(shipped.originalTotalSet);
        fulfilledGross += total;
        assert.deepEqual(shipped.discountedTotalSet, shipped.originalTotalSet);
        const qty = BigInt(l.quantity);
        if (total % qty === 0n) assert.equal(total, hookShop(l.price_set) * qty);
        else {
          const remainder = total % qty;
          assert.equal(abs(total - hookShop(l.price_set) * qty), remainder < qty - remainder ? remainder : qty - remainder);
          shipmentResiduals.push([legacyId, i, j, total, hookShop(l.price_set) * qty, qty].map(String));
        }
      }
    }
    assert.equal(fulfilledGross, gross);
    let refunded = 0n;
    let tax = 0n;
    for (const r of hook.refunds) {
      const g = admin.refunds.find((row: any) => row.id === r.admin_graphql_api_id);
      let parts = 0n;
      for (const l of r.refund_line_items) {
        const gr = g.refundLineItems.nodes.find((row: any) => row.lineItem.id === l.line_item.admin_graphql_api_id);
        parity(l.subtotal_set, gr.subtotalSet);
        parity(l.total_tax_set, gr.totalTaxSet);
        parity(l.line_item.price_set, gr.lineItem.originalUnitPriceSet);
        parity(l.line_item.total_discount_set, gr.lineItem.totalDiscountSet);
        tax += hookShop(l.total_tax_set);
        parts += hookShop(l.subtotal_set) + hookShop(l.total_tax_set);
      }
      for (const adjustment of r.order_adjustments) {
        const shipping = adjustment.kind === "shipping_refund";
        const row = shipping ? g.refundShippingLines.nodes[0] : g.orderAdjustments.nodes[0];
        parity(adjustment.amount_set, shipping ? row.subtotalAmountSet : row.amountSet, shipping ? -1n : 1n);
        parity(adjustment.tax_amount_set, row.taxAmountSet, shipping ? -1n : 1n);
        tax -= hookShop(adjustment.tax_amount_set);
        parts -= hookShop(adjustment.amount_set) + hookShop(adjustment.tax_amount_set);
      }
      assert.equal(parts, adminShop(g.totalRefundedSet));
      for (const transaction of r.transactions) {
        const node = g.transactions.nodes.find((row: any) => row.id === transaction.admin_graphql_api_id);
        parity(transaction.amount_set, node.amountSet);
      }
      assert.equal(sum(g.transactions.nodes.map((row: any) => adminShop(row.amountSet))), parts);
      refunded += parts;
    }
    assert.equal(refunded, order.shopTotalMinor);
    assert.equal(tax, order.shopTaxMinor);
  }
  t.diagnostic(JSON.stringify({
    seed: "0x314129", orders: count, compared, refundRuns: runs, fulfillmentSplits: splits, freeLines, pinnedUnitResiduals,
    orderResiduals: orderResiduals.length, shipmentResiduals: shipmentResiduals.length, exactOutsideOneMinorUnit,
  }));
  if (fullGrid) {
    for (const row of orderResiduals) console.log("ORDER_RESIDUAL", row.join("\t"));
    for (const row of shipmentResiduals) console.log("FULFILLMENT_RESIDUAL", row.join("\t"));
  }
});
