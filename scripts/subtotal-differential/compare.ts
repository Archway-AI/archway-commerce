// The differential's bar (IMPSUB4): on every money field a surface shows of an imported order, the head is no further from the truth than m1/v1.
// A field both show alike passes. A field they show differently passes only when the truth names it (cases.ts truthOf) and the head is at least
// as close to it; a field the truth does not name, or one only one of them shows, is a failure to look at.
import { fractionDigits, truthOf, type Case } from "./cases.ts";
import type { Shown } from "./tree.ts";

export type Finding = { order: string; path: string; kind: "worse" | "unjudged" | "missing" | "stored"; base?: string; head?: string; truth?: string; note: string };

const SETS = "(\\.(shopMoney|presentmentMoney|shop_money|presentment_money)\\.amount)?$";
const field = (pattern: string) => new RegExp(`^${pattern}${SETS}`);
/** Which truth each path shows. */
const TRUTH: [RegExp, (t: ReturnType<typeof truthOf>, line?: ReturnType<typeof truthOf>["line"][string]) => bigint | undefined][] = [
  [field("graphql\\.subtotalPriceSet"), (t) => t.subtotal],
  [field("graphql\\.currentSubtotalPriceSet"), (t) => t.currentSubtotal],
  [field("graphql\\.totalDiscountsSet"), (t) => t.discount],
  [field("graphql\\.totalTaxSet"), (t) => t.tax],
  [field("graphql\\.totalPriceSet"), (t) => t.total],
  [field("graphql\\.lineItems\\[[^\\]]+\\]\\.originalUnitPriceSet"), (_, l) => l?.unit],
  [field("graphql\\.lineItems\\[[^\\]]+\\]\\.originalTotalSet"), (_, l) => l?.total],
  [field("graphql\\.lineItems\\[[^\\]]+\\]\\.discountedUnitPriceSet"), (_, l) => l?.discountedUnit],
  [field("graphql\\.lineItems\\[[^\\]]+\\]\\.discountedTotalSet"), (_, l) => l?.discounted],
  [field("graphql\\.lineItems\\[[^\\]]+\\]\\.totalDiscountSet"), (_, l) => l?.discount],
  [field("hook\\.subtotal_price(_set)?"), (t) => t.subtotal],
  [field("hook\\.current_subtotal_price(_set)?"), (t) => t.currentSubtotal],
  [field("hook\\.total_discounts(_set)?"), (t) => t.discount],
  [field("hook\\.total_tax(_set)?"), (t) => t.tax],
  [field("hook\\.total_price(_set)?"), (t) => t.total],
  [field("hook\\.total_line_items_price(_set)?"), (t) => t.listed],
  [field("hook\\.line_items\\[[^\\]]+\\]\\.price(_set)?"), (_, l) => l?.unit],
  [field("hook\\.line_items\\[[^\\]]+\\]\\.total_discount(_set)?"), (_, l) => l?.discount],
  [field("hook\\.line_items\\[[^\\]]+\\]\\.tax_lines\\[0\\]\\.price(_set)?"), (_, l) => l?.tax],
];

/** An amount as a surface writes it ("50.00", "50.0", "5000") in minor units. */
export function minorOf(text: string, digits: number): bigint {
  const [whole, frac = ""] = text.replace(/^-/, "").split(".");
  const minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt((frac + "0".repeat(digits)).slice(0, digits) || "0");
  return text.startsWith("-") ? -minor : minor;
}
const abs = (x: bigint) => (x < 0n ? -x : x);

/** The truth a path of the case's order shows, or undefined. */
export function truthAt(c: Case, path: string): bigint | undefined {
  const t = truthOf(c.order);
  const name = /\[([^\]#]+)(#\d+)?\]/.exec(path)?.[1];
  for (const [pattern, of] of TRUTH) if (pattern.test(path)) return of(t, name === undefined ? undefined : t.line[name]);
  return undefined;
}

/** What the head shows against what m1/v1 shows of one order, field by field. */
export function compareShown(c: Case, base: Shown, head: Shown, label: string): Finding[] {
  const order = `#${c.order.n}`;
  const digits = fractionDigits(c.order.currency);
  const findings: Finding[] = [];
  for (const path of [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()) {
    const b = base[path];
    const h = head[path];
    if (b === h) continue;
    if (b === undefined || h === undefined) {
      findings.push({ order, path, kind: "missing", base: b, head: h, note: `${label}: shown by only one of them` });
      continue;
    }
    if (minorOf(b, digits) === minorOf(h, digits)) continue;
    const truth = truthAt(c, path);
    if (truth === undefined) {
      findings.push({ order, path, kind: "unjudged", base: b, head: h, note: `${label}: the two differ and the truth does not name the field` });
      continue;
    }
    if (abs(minorOf(h, digits) - truth) > abs(minorOf(b, digits) - truth)) {
      findings.push({ order, path, kind: "worse", base: b, head: h, truth: truth.toString(), note: `${label}: further from the truth than m1/v1` });
    }
  }
  return findings;
}

/** The order row and lines each import stored, but for shopify_history: an order m1/v1 imported differs from the head's only in its history. */
export function compareStored(c: Case, base: unknown, head: unknown): Finding[] {
  const b = JSON.stringify(base);
  const h = JSON.stringify(head);
  return b === h ? [] : [{ order: `#${c.order.n}`, path: "stored", kind: "stored", base: b, head: h, note: "m1/v1 and the head stored the order differently" }];
}
