// A synthetic Shopify export: fake people, fake addresses, fake emails and phones, fake personalization, real shapes. It is what the oracle's
// tests and `pnpm verify oracle --self-test` run on, and what a person can run the whole oracle on before a real export exists.
//
//   node scripts/verify/oracle/synthetic.ts <dir>     writes bulk.jsonl and shop.json (refused inside a git work tree, see paths.ts)
//
// Shapes: Shopify Admin GraphQL bulk-operation JSONL (one object per line, children carry __parentId), the shape src/importer/bulk.ts reads. Fields the
// importer does not read but Shopify exports (currentTotalPriceSet, netPaymentSet, numberOfOrders, amountSpent, Return, OrderEditAgreement) are there
// because the oracle compares with them.
//
// Every Shopify number below is computed here by hand arithmetic on integer minor units (cents), never by the engine:
//   gross        sum of unit price x quantity over the lines
//   discount     a percentage code: D = roundHalfUp(eligible gross x pct / 100); each eligible line gets floor(D x line gross / eligible gross) and the
//                cents left over go one each to the first lines, in order. A fixed code: the same split of its amount. Gift card lines are not eligible.
//   tax          rate in parts per 100 000 (8875 = 8.875 %). Excluded: line tax = roundHalfUp((line gross - line discount) x rate / 100 000), and the
//                same on shipping when the order taxes shipping. Included (taxesIncluded): line tax = roundHalfUp(net x rate / (100 000 + rate)), and
//                the tax stays inside the price. Gift card lines carry no tax.
//   total        gross - discount + shipping + tax (excluded) or gross - discount + shipping (included)
//   refund       sum of refunded line subtotals (line net x refunded quantity / quantity) + their tax + refunded shipping and its tax
//   refunded     sum of the order's refunds; netPayment = total - refunded for a paid order, 0 for a pending or voided one
//   current      total - refunded (Shopify's currentTotalPriceSet after returns and refunds; this export has no removed-line edits)
//   customer     numberOfOrders = every order of the customer (cancelled included); amountSpent = sum of (total - refunded) over its paid orders
// Worked by hand (pinned in synthetic.test.ts): #1001 is Story Mug Red 18.00 + Name Tee M 25.00 + Picture Book 12.50, gross 5550, SPRING15:
// D = roundHalfUp(5550 x 15 / 100) = roundHalfUp(832.5) = 833; split floor(833 x 1800 / 5550) = 270, floor(833 x 2500 / 5550) = 375,
// floor(833 x 1250 / 5550) = 187, 832 in all, the cent left over goes to the first line: 271, 375, 187. Tax at 8.875 % on the nets 1529, 2125, 1063
// and on shipping 795: 135.69875 -> 136, 188.59375 -> 189, 94.34125 -> 94, 70.55625 -> 71, 490 in all. Total 5550 - 833 + 795 + 490 = 6002.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { outsideGit } from "./paths.ts";

type J = Record<string, unknown>;

export const roundHalfUp = (num: number, den: number): number => {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) throw new Error(`roundHalfUp(${num}, ${den}) needs safe integers`);
  return num >= 0 ? Math.floor((2 * num + den) / (2 * den)) : -Math.floor((-2 * num + den) / (2 * den));
};
/** Splits `amount` over `weights`: floor of each share, the cents left over one each to the first weights. */
export function split(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total === 0) return weights.map(() => 0);
  const base = weights.map((w) => Math.floor((amount * w) / total));
  let left = amount - base.reduce((a, b) => a + b, 0);
  return base.map((b, i) => (weights[i] > 0 && left > 0 ? (left--, b + 1) : b));
}

const dec = (minor: number) => `${minor < 0 ? "-" : ""}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, "0")}`;
const set = (minor: number, currency = "USD", presentment?: { currency: string; rate: number }) => ({
  shopMoney: { amount: dec(minor), currencyCode: currency },
  presentmentMoney: presentment ? { amount: dec(roundHalfUp(minor * presentment.rate, 100)), currencyCode: presentment.currency } : { amount: dec(minor), currencyCode: currency },
});
const gid = (type: string, id: number | string) => `gid://shopify/${type}/${id}`;

// ---- catalog -------------------------------------------------------------------------------------

type Variant = { id: number; title: string; sku: string; price: number; stock: number; policy: "DENY" | "CONTINUE"; tracked: boolean; options: [string, string][] };
type Product = { id: number; handle: string; title: string; status: "ACTIVE" | "ARCHIVED" | "DRAFT"; giftCard?: boolean; requiresShipping?: boolean; variants: Variant[]; metafields: [string, string, string][]; bundleOf?: number[] };

export const PRODUCTS: Product[] = [
  { id: 801, handle: "story-mug", title: "Story Mug", status: "ACTIVE", metafields: [["custom", "material", "Ceramic"]], variants: [
    { id: 8011, title: "Red", sku: "MUG-RED", price: 1800, stock: 20, policy: "DENY", tracked: true, options: [["Color", "Red"]] },
    { id: 8012, title: "Blue", sku: "MUG-BLU", price: 1800, stock: 0, policy: "DENY", tracked: true, options: [["Color", "Blue"]] },
  ] },
  { id: 802, handle: "name-tee", title: "Name Tee", status: "ACTIVE", metafields: [["custom", "fit", "Regular"]], variants: [
    { id: 8021, title: "S", sku: "TEE-S", price: 2500, stock: 5, policy: "DENY", tracked: true, options: [["Size", "S"]] },
    { id: 8022, title: "M", sku: "TEE-M", price: 2500, stock: 0, policy: "CONTINUE", tracked: true, options: [["Size", "M"]] },
    { id: 8023, title: "L", sku: "TEE-L", price: 2700, stock: 3, policy: "DENY", tracked: true, options: [["Size", "L"]] },
  ] },
  { id: 803, handle: "picture-book", title: "Picture Book", status: "ACTIVE", metafields: [["custom", "material", "Paper"], ["custom", "age_range", "3-5"]], variants: [
    { id: 8031, title: "Default Title", sku: "BOOK-1", price: 1250, stock: 50, policy: "DENY", tracked: true, options: [["Title", "Default Title"]] },
  ] },
  { id: 804, handle: "gift-card", title: "Gift Card", status: "ACTIVE", giftCard: true, requiresShipping: false, metafields: [], variants: [
    { id: 8041, title: "$25", sku: "GC-25", price: 2500, stock: 0, policy: "DENY", tracked: false, options: [["Denomination", "$25"]] },
    { id: 8042, title: "$50", sku: "GC-50", price: 5000, stock: 0, policy: "DENY", tracked: false, options: [["Denomination", "$50"]] },
  ] },
  { id: 805, handle: "coffee-club", title: "Coffee Club", status: "ACTIVE", metafields: [["custom", "material", "Beans"]], variants: [
    { id: 8051, title: "Default Title", sku: "COFFEE-SUB", price: 3000, stock: 100, policy: "DENY", tracked: true, options: [["Title", "Default Title"]] },
  ] },
  { id: 806, handle: "bundle-box", title: "Bundle Box", status: "ACTIVE", bundleOf: [8011, 8031], metafields: [], variants: [
    { id: 8061, title: "Default Title", sku: "BUNDLE-1", price: 2800, stock: 0, policy: "DENY", tracked: false, options: [["Title", "Default Title"]] },
  ] },
  { id: 807, handle: "old-poster", title: "Old Poster", status: "ARCHIVED", metafields: [], variants: [
    { id: 8071, title: "Default Title", sku: "POSTER-1", price: 900, stock: 4, policy: "DENY", tracked: true, options: [["Title", "Default Title"]] },
  ] },
];
type Rule = { column: string; relation: string; condition: string };
export const COLLECTIONS: { id: number; handle: string; title: string; products: string[]; rules?: Rule[] }[] = [
  { id: 901, handle: "all-gifts", title: "All Gifts", products: ["story-mug", "name-tee", "picture-book", "bundle-box", "old-poster"] },
  { id: 902, handle: "books", title: "Books", products: ["picture-book"] },
  // Smart collections whose conditions are a number and a substring (PR #91 round 4 review P1-1).
  { id: 903, handle: "over-20", title: "Over 20", products: ["name-tee", "gift-card", "coffee-club", "bundle-box"], rules: [{ column: "VARIANT_PRICE", relation: "GREATER_THAN", condition: "20" }] },
  { id: 904, handle: "story-things", title: "Story Things", products: ["story-mug"], rules: [{ column: "TITLE", relation: "CONTAINS", condition: "Stor" }] },
  // A tag equal to a product type: the TAG rule must be tokenized like the tag, not kept as the catalog value (round 5 review P2-1).
  { id: 905, handle: "tagged-goods", title: "Tagged Goods", products: ["story-mug"], rules: [{ column: "TAG", relation: "EQUALS", condition: "Goods" }] },
];
const variantById = new Map(PRODUCTS.flatMap((p) => p.variants.map((v) => [v.id, { p, v }] as const)));

// ---- people (all invented) -----------------------------------------------------------------------

type Address = { first: string; last: string; address1: string; address2?: string; city: string; province: string; country: string; zip: string; phone?: string; company?: string };
type Customer = { id: number; first: string; last: string; email: string; phone: string; consent: "SUBSCRIBED" | "UNSUBSCRIBED" | "NOT_SUBSCRIBED"; tags: string[]; note: string; addresses: Address[]; dob?: string; nickname?: string; company?: string };

export const CUSTOMERS: Customer[] = [
  { id: 701, first: "Ada", last: "Fakeworth", email: "ada.fakeworth@example.com", phone: "+14155550101", consent: "SUBSCRIBED", tags: ["VIP", "Ada Fakeworth"], note: "Prefers morning delivery, call Ada on 415 555 0101", dob: "1984-02-29", nickname: "Addy", company: "Fakeworth Ltd",
    addresses: [
      { first: "Ada", last: "Fakeworth", address1: "12 Imaginary Lane", address2: "c/o Ada Fakeworth", city: "Brooklyn", province: "NY", country: "US", zip: "11201", phone: "+14155550101", company: "Fakeworth Ltd" },
      { first: "Ada", last: "Fakeworth", address1: "99 Pretend Road", city: "Albany", province: "NY", country: "US", zip: "12207" },
    ] },
  { id: 702, first: "Bram", last: "Testerson", email: "bram.testerson@example.net", phone: "+12125550102", consent: "UNSUBSCRIBED", tags: ["oracle-erase"], note: "Bram asked for paper receipts",
    addresses: [{ first: "Bram", last: "Testerson", address1: "5 Fiction Court", city: "Queens", province: "NY", country: "US", zip: "11101", phone: "+12125550102" }] },
  { id: 703, first: "Cleo", last: "Mockridge", email: "cleo.mockridge@example.org", phone: "+16465550103", consent: "SUBSCRIBED", tags: ["wholesale"], note: "",
    addresses: [{ first: "Cleo", last: "Mockridge", address1: "77 Makebelieve Ave", city: "Buffalo", province: "NY", country: "US", zip: "14201" }] },
  { id: 704, first: "Dmitri", last: "Sampleton", email: "dmitri.sampleton@example.com", phone: "+17185550104", consent: "NOT_SUBSCRIBED", tags: [], note: "Dmitri Sampleton is a teacher",
    addresses: [{ first: "Dmitri", last: "Sampleton", address1: "3 Nowhere Street", city: "Ithaca", province: "NY", country: "US", zip: "14850" }] },
  { id: 705, first: "Esme", last: "Placeholt", email: "esme.placeholt@example.com", phone: "+13475550105", consent: "SUBSCRIBED", tags: ["gift-buyer"], note: "",
    addresses: [{ first: "Esme", last: "Placeholt", address1: "41 Storybook Way", city: "Yonkers", province: "NY", country: "US", zip: "10701" }] },
  { id: 706, first: "Farid", last: "Dummett", email: "farid.dummett@example.ca", phone: "+14165550106", consent: "UNSUBSCRIBED", tags: ["canada"], note: "",
    addresses: [{ first: "Farid", last: "Dummett", address1: "8 Invented Crescent", city: "Toronto", province: "ON", country: "CA", zip: "M5V 2T6" }] },
  { id: 707, first: "Greta", last: "Nullsen", email: "greta.nullsen@example.com", phone: "+15185550107", consent: "NOT_SUBSCRIBED", tags: [], note: "Only a draft so far",
    addresses: [{ first: "Greta", last: "Nullsen", address1: "1 Vacant Plaza", city: "Utica", province: "NY", country: "US", zip: "13501" }] },
  { id: 708, first: "Hugo", last: "Specimen", email: "hugo.specimen@example.com", phone: "+19145550108", consent: "SUBSCRIBED", tags: ["regular"], note: "",
    addresses: [{ first: "Hugo", last: "Specimen", address1: "250 Hypothetical Blvd", city: "Rochester", province: "NY", country: "US", zip: "14604" }] },
];
const customerById = new Map(CUSTOMERS.map((c) => [c.id, c]));

// ---- orders --------------------------------------------------------------------------------------

type LineSpec = { variant: number; qty: number; props?: [string, string][]; title?: string; addedByEdit?: string };
type RefundSpec = { at: string; lines: { line: number; qty: number }[]; shipping: boolean; note: string; restock: boolean };
type OrderSpec = {
  number: number; at: string; customer?: number; guest?: { email: string; first: string; last: string }; lines: LineSpec[];
  code?: { code: string; pct?: number; amount?: number }; shipping: number; taxShipping?: boolean; rate: number; included?: boolean;
  refunds?: RefundSpec[]; cancelledAt?: string; presentment?: { currency: string; rate: number }; giftCardPaid?: number; tags?: string[];
  ret?: { at: string; line: number; qty: number; exchange: number }; tracking?: string;
};

const NY = 8875, VAT = 20000;
const SPECIALS: OrderSpec[] = [
  { number: 1001, at: "2025-10-02T14:05:00Z", customer: 701, lines: [{ variant: 8011, qty: 1 }, { variant: 8022, qty: 1, props: [["Child's name", "Lily Fakename"], ["_bundle_id", "bndl-7"]] }, { variant: 8031, qty: 1 }], code: { code: "SPRING15", pct: 15 }, shipping: 795, taxShipping: true, rate: NY, tracking: "1ZFAKE0000000001" },
  { number: 1002, at: "2025-10-03T10:00:00Z", customer: 701, lines: [{ variant: 8021, qty: 2 }], shipping: 600, rate: VAT, included: true },
  { number: 1003, at: "2025-10-04T16:20:00Z", customer: 702, lines: [{ variant: 8011, qty: 1 }, { variant: 8031, qty: 2 }], shipping: 500, rate: NY, tracking: "1ZFAKE0000000003", refunds: [{ at: "2025-10-09T12:00:00Z", lines: [{ line: 1, qty: 1 }], shipping: false, note: "Book arrived damaged, Bram says", restock: false }] },
  { number: 1004, at: "2025-10-05T09:30:00Z", customer: 703, lines: [{ variant: 8023, qty: 1 }], shipping: 500, rate: NY, refunds: [{ at: "2025-10-12T15:00:00Z", lines: [{ line: 0, qty: 1 }], shipping: true, note: "Returned unworn, Cleo Mockridge", restock: true }] },
  { number: 1005, at: "2025-10-06T11:00:00Z", customer: 703, lines: [{ variant: 8021, qty: 1 }], shipping: 0, rate: NY, ret: { at: "2025-10-15T13:00:00Z", line: 0, qty: 1, exchange: 8022 } },
  { number: 1006, at: "2025-10-07T18:00:00Z", customer: 704, lines: [{ variant: 8031, qty: 1 }, { variant: 8011, qty: 1, addedByEdit: "2025-10-08T09:00:00Z" }], shipping: 500, rate: NY },
  { number: 1007, at: "2025-10-08T12:00:00Z", customer: 705, lines: [{ variant: 8042, qty: 1, props: [["Recipient", "Lily Fakename"], ["Message", "Happy birthday from Esme"]] }], shipping: 0, rate: NY },
  { number: 1008, at: "2025-10-20T12:00:00Z", customer: 705, lines: [{ variant: 8011, qty: 1 }, { variant: 8031, qty: 1 }], shipping: 0, rate: NY, giftCardPaid: 3000 },
  { number: 1009, at: "2025-10-10T07:00:00Z", customer: 708, lines: [{ variant: 8051, qty: 1 }], shipping: 0, rate: NY, tags: ["Subscription"] },
  { number: 1010, at: "2025-10-11T19:00:00Z", customer: 706, lines: [{ variant: 8031, qty: 2 }], shipping: 500, rate: NY, presentment: { currency: "CAD", rate: 136 } },
  { number: 1011, at: "2025-10-12T19:30:00Z", customer: 706, lines: [{ variant: 8012, qty: 1 }], shipping: 500, rate: NY, presentment: { currency: "CAD", rate: 136 } },
  { number: 1012, at: "2025-10-13T20:00:00Z", guest: { email: "guest.one@example.com", first: "Ivo", last: "Guestman" }, lines: [{ variant: 8031, qty: 1 }], shipping: 500, rate: NY },
  { number: 1013, at: "2025-10-14T21:00:00Z", guest: { email: "guest.two@example.com", first: "Juno", last: "Visitorova" }, lines: [{ variant: 8021, qty: 1 }], shipping: 500, rate: NY },
  { number: 1014, at: "2025-10-15T22:00:00Z", guest: { email: "guest.one@example.com", first: "Ivo", last: "Guestman" }, lines: [{ variant: 8011, qty: 2 }], shipping: 795, rate: NY },
  { number: 1015, at: "2025-10-16T08:00:00Z", customer: 708, lines: [{ variant: 8021, qty: 1 }], shipping: 500, rate: NY, cancelledAt: "2025-10-16T09:00:00Z" },
  { number: 1016, at: "2025-10-17T08:30:00Z", customer: 702, lines: [{ variant: 8031, qty: 1 }], shipping: 500, rate: NY, tracking: "1ZFAKE0000000016" },
  { number: 1017, at: "2025-10-30T15:00:00Z", customer: 708, lines: [{ variant: 8022, qty: 1 }], shipping: 500, rate: NY, refunds: [{ at: "2025-11-04T15:00:00Z", lines: [{ line: 0, qty: 1 }], shipping: false, note: "Hugo changed his mind", restock: true }] },
  // The DST week in America/New_York (EDT ends 2025-11-02 06:00Z): local days are Nov 2, Nov 2 (EDT), Nov 2 (EST), Nov 2 (EST, 23:30) and Oct 31.
  { number: 1018, at: "2025-11-02T04:30:00Z", customer: 701, lines: [{ variant: 8031, qty: 1 }], shipping: 0, rate: NY },
  { number: 1019, at: "2025-11-02T05:30:00Z", customer: 703, lines: [{ variant: 8031, qty: 1 }], shipping: 0, rate: NY },
  { number: 1020, at: "2025-11-02T06:30:00Z", customer: 705, lines: [{ variant: 8031, qty: 1 }], shipping: 0, rate: NY },
  { number: 1021, at: "2025-11-03T04:30:00Z", customer: 708, lines: [{ variant: 8031, qty: 1 }], shipping: 0, rate: NY },
  { number: 1022, at: "2025-11-01T03:59:00Z", customer: 704, lines: [{ variant: 8031, qty: 1 }], shipping: 0, rate: NY },
  { number: 1023, at: "2025-11-05T10:00:00Z", customer: 701, lines: [{ variant: 8011, qty: 1 }, { variant: 8023, qty: 1 }], code: { code: "ADA", amount: 500 }, shipping: 500, rate: NY },
];
// The rest: ordinary paid orders spread over October and November, so day and month totals have something to add up.
const FILLER_PEOPLE = [701, 703, 705, 708, 704, 702];
const FILLER: OrderSpec[] = Array.from({ length: 17 }, (_, i) => {
  const number = 1024 + i;
  const day = 1 + ((i * 3) % 28);
  const month = i % 2 ? 10 : 11;
  const variants = [8011, 8021, 8031, 8023, 8051];
  const guest = i % 6 === 5;
  return {
    number, at: `2025-${month}-${String(day).padStart(2, "0")}T${String(13 + (i % 9)).padStart(2, "0")}:15:00Z`,
    ...(guest ? { guest: { email: `guest.${i}@example.com`, first: "Kit", last: "Passerby" } } : { customer: FILLER_PEOPLE[i % FILLER_PEOPLE.length] }),
    lines: [{ variant: variants[i % variants.length], qty: 1 + (i % 3) }, ...(i % 4 === 0 ? [{ variant: 8031, qty: 1 }] : [])],
    ...(i % 5 === 2 ? { code: { code: "SPRING15", pct: 15 } } : {}),
    shipping: [0, 500, 795][i % 3], taxShipping: i % 7 === 3, rate: NY,
  };
});
export const ORDER_SPECS: OrderSpec[] = [...SPECIALS, ...FILLER];

// ---- the arithmetic ------------------------------------------------------------------------------

export type Priced = {
  name: string; currency: string; included: boolean; lines: { gross: number; discount: number; tax: number; giftCard: boolean }[];
  gross: number; discount: number; shipping: number; shippingTax: number; tax: number; total: number; original: number;
  refunds: { subtotal: number; tax: number; shipping: number; shippingTax: number; total: number; lines: { line: number; qty: number; subtotal: number; tax: number }[] }[];
  refunded: number; netPayment: number; current: number; financial: "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "VOIDED";
};

/** Every Shopify number of one order, by the arithmetic in the header. */
export function price(o: OrderSpec): Priced {
  const lines = o.lines.map((l) => { const { p, v } = variantById.get(l.variant)!; return { gross: v.price * l.qty, giftCard: !!p.giftCard }; });
  const gross = lines.reduce((a, l) => a + l.gross, 0);
  const eligible = lines.map((l) => (l.giftCard ? 0 : l.gross));
  const eligibleGross = eligible.reduce((a, b) => a + b, 0);
  const discount = !o.code ? 0 : o.code.pct !== undefined ? roundHalfUp(eligibleGross * o.code.pct, 100) : Math.min(o.code.amount!, eligibleGross);
  const shares = split(discount, eligible);
  const den = o.included ? 100_000 + o.rate : 100_000;
  const taxOf = (net: number) => roundHalfUp(net * o.rate, den);
  const priced = lines.map((l, i) => ({ ...l, discount: shares[i], tax: l.giftCard ? 0 : taxOf(l.gross - shares[i]) }));
  const shippingTax = o.taxShipping || o.included ? taxOf(o.shipping) : 0;
  const tax = priced.reduce((a, l) => a + l.tax, 0) + shippingTax;
  const total = gross - discount + o.shipping + (o.included ? 0 : tax);
  const editedOut = o.lines.map((l, i) => (l.addedByEdit ? priced[i] : null)).filter((l) => l !== null);
  const original = total - editedOut.reduce((a, l) => a + l.gross - l.discount + (o.included ? 0 : l.tax), 0);
  const refunds = (o.refunds ?? []).map((r) => {
    const rl = r.lines.map(({ line, qty }) => {
      const l = priced[line], q = o.lines[line].qty;
      return { line, qty, subtotal: ((l.gross - l.discount) * qty) / q, tax: (l.tax * qty) / q };
    });
    if (rl.some((x) => !Number.isInteger(x.subtotal) || !Number.isInteger(x.tax))) throw new Error(`order ${o.number}: a refund must split lines into whole cents`);
    const shipping = r.shipping ? o.shipping : 0, sTax = r.shipping ? shippingTax : 0;
    const subtotal = rl.reduce((a, x) => a + x.subtotal, 0), lineTax = rl.reduce((a, x) => a + x.tax, 0);
    return { subtotal, tax: lineTax, shipping, shippingTax: sTax, total: subtotal + (o.included ? 0 : lineTax) + shipping + (o.included ? 0 : sTax), lines: rl };
  });
  const refunded = refunds.reduce((a, r) => a + r.total, 0);
  const financial = o.cancelledAt ? "VOIDED" : refunded === 0 ? "PAID" : refunded === total ? "REFUNDED" : "PARTIALLY_REFUNDED";
  return {
    name: `#${o.number}`, currency: "USD", included: !!o.included, lines: priced, gross, discount, shipping: o.shipping, shippingTax, tax, total, original, refunds, refunded,
    netPayment: financial === "VOIDED" ? 0 : total - refunded, current: total - refunded, financial,
  };
}

// ---- the export ----------------------------------------------------------------------------------

const addressOf = (a: Address) => ({ firstName: a.first, lastName: a.last, name: `${a.first} ${a.last}`, address1: a.address1, address2: a.address2 ?? null, city: a.city, provinceCode: a.province, countryCodeV2: a.country, zip: a.zip, phone: a.phone ?? null, company: a.company ?? null, latitude: 40.69, longitude: -73.99 });

export type SyntheticExport = { shop: J; bulk: J[]; priced: Priced[]; customers: { id: number; email: string; numberOfOrders: number; amountSpent: number }[] };

export function synthesize(): SyntheticExport {
  const bulk: J[] = [];
  for (const p of PRODUCTS) {
    bulk.push({ id: gid("Product", p.id), handle: p.handle, title: p.title, descriptionHtml: `<p>${p.title}</p>`, vendor: "Synthetic Co", productType: p.giftCard ? "Gift Card" : "Goods", tags: p.handle === "story-mug" ? ["Goods"] : [], status: p.status, isGiftCard: !!p.giftCard,
      ...(p.bundleOf ? { hasVariantsThatRequiresComponents: true } : {}), options: [...new Set(p.variants.flatMap((v) => v.options.map(([n]) => n)))].map((name) => ({ name })) });
    for (const v of p.variants) {
      bulk.push({ id: gid("ProductVariant", v.id), __parentId: gid("Product", p.id), title: v.title, sku: v.sku, price: dec(v.price), compareAtPrice: null, taxable: !p.giftCard, inventoryPolicy: v.policy, inventoryQuantity: v.stock,
        selectedOptions: v.options.map(([name, value]) => ({ name, value })), inventoryItem: { tracked: v.tracked, requiresShipping: p.requiresShipping ?? true },
        ...(p.bundleOf ? { requiresComponents: true, productVariantComponents: { nodes: p.bundleOf.map((id) => ({ quantity: 1, productVariant: { id: gid("ProductVariant", id) } })) } } : {}) });
    }
    p.metafields.forEach(([namespace, key, value], i) => bulk.push({ id: gid("Metafield", p.id * 10 + i), __parentId: gid("Product", p.id), namespace, key, type: "single_line_text_field", value }));
  }
  for (const c of COLLECTIONS) bulk.push({ id: gid("Collection", c.id), handle: c.handle, title: c.title, descriptionHtml: "", sortOrder: "MANUAL", products: { nodes: c.products.map((handle) => ({ handle })) },
    ...(c.rules ? { ruleSet: { appliedDisjunctively: false, rules: c.rules } } : {}) });
  // Online store content the importer reads (PR #91 round 4 review P1-2): a page, a blog with an article, a menu, a metaobject definition and entry,
  // and redirects with a relative and an absolute target (one with "@" in its query).
  bulk.push(
    { id: gid("Page", 1101), handle: "about-us", title: "About us", body: "<p>Made by the Story team.</p>", isPublished: true },
    { id: gid("Blog", 1201), handle: "news", title: "News" },
    { id: gid("Article", 1202), __parentId: gid("Blog", 1201), handle: "launch-day", title: "Launch day", body: "<p>We opened.</p>", summary: "Opening", isPublished: true,
      publishedAt: "2025-09-01T00:00:00Z", tags: ["news"], author: { name: "Story Team" } },
    { id: gid("Menu", 1301), handle: "main-menu", title: "Main menu", items: [
      { title: "All gifts", type: "COLLECTION", resourceId: gid("Collection", 901), url: "/collections/all-gifts", tags: [], items: [] },
      { title: "Help", type: "HTTP", url: "https://help.synthetic-shop.example/faq?contact=help@synthetic-shop.example", tags: [], items: [] }] },
    { id: gid("MetaobjectDefinition", 1401), type: "author_bio", name: "Author bio", displayNameKey: "name", access: { storefront: "PUBLIC_READ" },
      fieldDefinitions: [{ key: "name", name: "Name", type: { name: "single_line_text_field" }, required: true }, { key: "books", name: "Books", type: { name: "number_integer" }, required: false }] },
    { id: gid("Metaobject", 1402), type: "author_bio", handle: "otto-nullsen", capabilities: { publishable: { status: "ACTIVE" } },
      fields: [{ key: "name", type: "single_line_text_field", value: "Otto Nullsen" }, { key: "books", type: "number_integer", value: "3" }] },
    { id: gid("UrlRedirect", 1501), path: "/old-mug", target: "/products/story-mug" },
    { id: gid("UrlRedirect", 1502), path: "/contact-old", target: "https://help.synthetic-shop.example/contact?email=owner@synthetic-shop.example" },
  );

  const priced = ORDER_SPECS.map(price);
  const stats = new Map<number, { orders: number; spent: number }>();
  ORDER_SPECS.forEach((o, i) => {
    if (o.customer === undefined) return;
    const s = stats.get(o.customer) ?? { orders: 0, spent: 0 };
    s.orders += 1;
    if (priced[i].financial !== "VOIDED") s.spent += priced[i].total - priced[i].refunded;
    stats.set(o.customer, s);
  });
  for (const c of CUSTOMERS) {
    const s = stats.get(c.id) ?? { orders: 0, spent: 0 };
    bulk.push({
      id: gid("Customer", c.id), firstName: c.first, lastName: c.last, displayName: `${c.first} ${c.last}`, email: c.email, phone: c.phone, note: c.note || null, tags: c.tags, taxExempt: false,
      emailMarketingConsent: { marketingState: c.consent, consentUpdatedAt: "2025-09-01T00:00:00Z" }, defaultAddress: addressOf(c.addresses[0]), addresses: c.addresses.map(addressOf),
      numberOfOrders: String(s.orders), amountSpent: { amount: dec(s.spent), currencyCode: "USD" }, locale: "en", ...(c.dob ? { dateOfBirth: c.dob } : {}),
      ...(c.company ? { company: c.company } : {}),
    });
    if (c.nickname) bulk.push({ id: gid("Metafield", c.id * 10), __parentId: gid("Customer", c.id), namespace: "custom", key: "nickname", type: "single_line_text_field", value: c.nickname });
  }

  ORDER_SPECS.forEach((o, i) => {
    const pr = priced[i];
    const c = o.customer !== undefined ? customerById.get(o.customer)! : undefined;
    const person = c ? { email: c.email, first: c.first, last: c.last, phone: c.phone, address: c.addresses[0] } : { email: o.guest!.email, first: o.guest!.first, last: o.guest!.last, phone: null, address: { first: o.guest!.first, last: o.guest!.last, address1: "404 Guest Street", city: "Newark", province: "NJ", country: "US", zip: "07102" } as Address };
    const id = gid("Order", 5000 + o.number);
    const m = (minor: number) => set(minor, "USD", o.presentment);
    bulk.push({
      id, name: pr.name, email: person.email, phone: person.phone, processedAt: o.at, createdAt: o.at, cancelledAt: o.cancelledAt ?? null, closedAt: null,
      currencyCode: "USD", presentmentCurrencyCode: o.presentment?.currency ?? "USD", taxesIncluded: !!o.included, displayFinancialStatus: pr.financial,
      displayFulfillmentStatus: o.tracking ? "FULFILLED" : "UNFULFILLED", note: c ? `Leave with neighbour, ${person.first} ${person.last} will collect` : "Guest checkout",
      tags: o.tags ?? [], customer: c ? { id: gid("Customer", c.id) } : null, customerLocale: "en-US", clientIp: `203.0.113.${(o.number % 200) + 1}`,
      landingPageUrl: `https://synthetic-shop.example/products/story-mug?utm_source=mail&email=${encodeURIComponent(person.email)}`, referrerUrl: `https://search.example/?q=${encodeURIComponent(person.first)}+gift`,
      customAttributes: [{ key: "Gift message", value: `For ${person.first}, with love` }, { key: "_source", value: "web" }],
      totalPriceSet: m(pr.total), subtotalPriceSet: m(pr.gross - pr.discount), totalDiscountsSet: m(pr.discount), totalShippingPriceSet: m(pr.shipping), totalTaxSet: m(pr.tax),
      totalRefundedSet: m(pr.refunded), currentTotalPriceSet: m(pr.current), netPaymentSet: m(pr.netPayment), originalTotalPriceSet: m(pr.original),
      totalOutstandingSet: m(0), discountCodes: o.code ? [o.code.code] : [], shippingLine: o.shipping ? { title: "Standard" } : null,
      shippingAddress: addressOf(person.address), billingAddress: { ...addressOf(person.address), phone: person.phone },
    });
    o.lines.forEach((l, j) => {
      const { p, v } = variantById.get(l.variant)!;
      const pl = pr.lines[j];
      bulk.push({
        id: gid("LineItem", (5000 + o.number) * 10 + j), __parentId: id, title: l.title ?? p.title, variantTitle: v.title === "Default Title" ? null : v.title,
        name: v.title === "Default Title" ? p.title : `${p.title} - ${v.title}`, sku: v.sku, quantity: l.qty, originalUnitPriceSet: m(v.price), requiresShipping: !p.giftCard, isGiftCard: !!p.giftCard,
        discountAllocations: pl.discount ? [{ allocatedAmountSet: m(pl.discount) }] : [], taxLines: pl.tax ? [{ title: o.included ? "VAT" : "NY State Tax", rate: o.rate / 100_000, priceSet: m(pl.tax) }] : [],
        customAttributes: (l.props ?? []).map(([key, value]) => ({ key, value })), variant: { id: gid("ProductVariant", v.id) }, product: { id: gid("Product", p.id) },
        ...(o.tags?.includes("Subscription") ? { sellingPlan: { name: "Monthly delivery" } } : {}),
      });
    });
    if (o.shipping) bulk.push({ id: gid("ShippingLine", 5000 + o.number), __parentId: id, title: "Standard", originalPriceSet: m(o.shipping), discountedPriceSet: m(o.shipping), taxLines: pr.shippingTax ? [{ title: "Shipping tax", rate: o.rate / 100_000, priceSet: m(pr.shippingTax) }] : [] });
    if (o.tracking) bulk.push({ id: gid("Fulfillment", 5000 + o.number), __parentId: id, status: "SUCCESS", createdAt: o.at, trackingInfo: [{ company: "UPS", number: o.tracking, url: `https://ups.example/track/${o.tracking}?name=${person.last}` }],
      fulfillmentLineItems: { nodes: o.lines.filter((l) => !variantById.get(l.variant)!.p.giftCard).map((l) => ({ lineItem: { id: gid("LineItem", (5000 + o.number) * 10 + o.lines.indexOf(l)) }, quantity: l.qty })) } });
    if (!o.cancelledAt) {
      const card = pr.total - (o.giftCardPaid ?? 0);
      if (o.giftCardPaid) bulk.push({ id: gid("OrderTransaction", (5000 + o.number) * 10 + 1), __parentId: id, kind: "SALE", status: "SUCCESS", gateway: "gift_card", amountSet: m(o.giftCardPaid), processedAt: o.at, receiptJson: JSON.stringify({ gift_card_id: 6001, gift_card_last_characters: "1234" }) });
      if (card > 0) bulk.push({ id: gid("OrderTransaction", (5000 + o.number) * 10), __parentId: id, kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: m(card), processedAt: o.at,
        authorizationCode: `AUTH${o.number}X`, paymentId: `c${o.number}99.1`, paymentDetails: { creditCardCompany: "Visa", creditCardNumber: "•••• •••• •••• 4242", name: `${person.first} ${person.last}` },
        receiptJson: JSON.stringify({ id: `ch_3FakeCharge${o.number}abc`, payment_intent: `pi_3FakeIntent${o.number}abc`, payment_method_details: { card: { last4: "4242", brand: "visa" } }, billing_details: { name: `${person.first} ${person.last}`, email: person.email } }) });
    }
    pr.refunds.forEach((r, k) => {
      const spec = o.refunds![k];
      bulk.push({
        id: gid("Refund", (5000 + o.number) * 10 + k), __parentId: id, createdAt: spec.at, note: spec.note, totalRefundedSet: m(r.total),
        refundLineItems: { nodes: r.lines.map((x) => ({ lineItem: { id: gid("LineItem", (5000 + o.number) * 10 + x.line) }, quantity: x.qty, restockType: spec.restock ? "RETURN" : "NO_RESTOCK", subtotalSet: m(x.subtotal), totalTaxSet: m(x.tax) })) },
        refundShippingLines: { nodes: r.shipping ? [{ subtotalAmountSet: m(r.shipping), taxAmountSet: m(r.shippingTax) }] : [] },
      });
    });
    if (o.ret) {
      const line = pr.lines[o.ret.line];
      const ex = variantById.get(o.ret.exchange)!;
      bulk.push({
        id: gid("Return", 5000 + o.number), __parentId: id, name: `${pr.name}-R1`, status: "CLOSED", createdAt: o.ret.at,
        returnLineItems: { nodes: [{ fulfillmentLineItem: { lineItem: { id: gid("LineItem", (5000 + o.number) * 10 + o.ret.line) } }, quantity: o.ret.qty, returnReason: "SIZE_TOO_SMALL", subtotalSet: m(line.gross - line.discount), totalTaxSet: m(line.tax) }] },
        exchangeLineItems: { nodes: [{ lineItem: { title: ex.p.title, variantTitle: ex.v.title, sku: ex.v.sku, quantity: o.ret.qty, originalUnitPriceSet: m(ex.v.price), taxLines: [{ title: "NY State Tax", rate: o.rate / 100_000, priceSet: m(roundHalfUp(ex.v.price * o.rate, 100_000)) }] } }] },
      });
    }
    const edited = o.lines.map((l, j) => ({ l, j })).filter(({ l }) => l.addedByEdit);
    if (edited.length) {
      bulk.push({ id: gid("SalesAgreement", 5000 + o.number), __parentId: id, __typename: "OrderEditAgreement", happenedAt: edited[0].l.addedByEdit, reason: "ORDER_EDIT",
        sales: { nodes: edited.map(({ l, j }) => ({ lineItem: { id: gid("LineItem", (5000 + o.number) * 10 + j) }, quantity: l.qty, totalAmount: m(pr.lines[j].gross - pr.lines[j].discount) })) } });
    }
    if (c && o.number === 1001) bulk.push({ id: gid("Metafield", 990001), __parentId: id, namespace: "custom", key: "gift_message", type: "multi_line_text_field", value: "Happy birthday Lily, love Ada" });
  });

  bulk.push({ id: gid("GiftCard", 6001), lastCharacters: "1234", maskedCode: "•••• •••• •••• 1234", code: "GCFAKEABCD1234", enabled: true, initialValue: { amount: "50.00", currencyCode: "USD" }, balance: { amount: "20.00", currencyCode: "USD" },
    expiresOn: null, note: "For Lily from Esme Placeholt", customer: { id: gid("Customer", 705), email: "esme.placeholt@example.com" }, order: { id: gid("Order", 6007), name: "#1007" } });
  bulk.push({ id: gid("DiscountCodeNode", 3001), codeDiscount: { __typename: "DiscountCodeBasic", title: "Spring 15", status: "ACTIVE", startsAt: "2025-09-01T00:00:00Z", endsAt: null, usageLimit: null, appliesOncePerCustomer: false,
    customerGets: { value: { percentage: 0.15 }, items: { allItems: true } }, context: { __typename: "DiscountBuyerSelectionAll" }, codes: { nodes: [{ id: gid("DiscountRedeemCode", 30011), code: "SPRING15" }] } } });
  bulk.push({ id: gid("DiscountCodeNode", 3002), codeDiscount: { __typename: "DiscountCodeBasic", title: "Five off", status: "ACTIVE", startsAt: "2025-09-01T00:00:00Z", endsAt: null, usageLimit: null, appliesOncePerCustomer: true,
    customerGets: { value: { amount: { amount: "5.00", currencyCode: "USD" } }, items: { allItems: true } }, context: { __typename: "DiscountBuyerSelectionAll" }, codes: { nodes: [{ id: gid("DiscountRedeemCode", 30021), code: "ADA" }] } } });
  const greta = customerById.get(707)!;
  bulk.push({ id: gid("DraftOrder", 4001), name: "#D1", status: "OPEN", email: greta.email, phone: greta.phone, note: "Call Greta Nullsen before shipping", createdAt: "2025-11-20T10:00:00Z",
    customer: { id: gid("Customer", 707), displayName: "Greta Nullsen" }, shippingAddress: addressOf(greta.addresses[0]), billingAddress: addressOf(greta.addresses[0]), totalPriceSet: set(7500 + 666),
    lineItems: { nodes: [{ title: "Name Tee", variantTitle: "M", sku: "TEE-M", quantity: 3, originalUnitPriceSet: set(2500), customAttributes: [{ key: "Child's name", value: "Otto Nullsen" }] }] } });

  const shop = { __typename: "Shop", name: "Synthetic Story Shop", email: "owner.fakeperson@example.com", contactEmail: "help@synthetic-shop.example", ianaTimezone: "America/New_York", currencyCode: "USD", taxesIncluded: false };
  return { shop, bulk, priced, customers: CUSTOMERS.map((c) => ({ id: c.id, email: c.email, numberOfOrders: stats.get(c.id)?.orders ?? 0, amountSpent: stats.get(c.id)?.spent ?? 0 })) };
}

/** Writes the export as a Shopify export directory: bulk.jsonl and shop.json. */
export function writeSynthetic(dir: string): void {
  const x = synthesize();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "bulk.jsonl"), x.bulk.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  writeFileSync(join(dir, "shop.json"), JSON.stringify(x.shop, null, 2) + "\n", { mode: 0o600 });
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) { console.error("usage: node scripts/verify/oracle/synthetic.ts <dir>"); process.exit(2); }
  const check = outsideGit(dir);
  if (!check.ok) { console.error(check.reason); process.exit(2); }
  writeSynthetic(check.path);
  console.log(`[synthetic] wrote ${ORDER_SPECS.length} orders, ${CUSTOMERS.length} customers, ${PRODUCTS.length} products to ${check.path}`);
}
