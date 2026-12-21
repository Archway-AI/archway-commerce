// Per-shop return policy and pure eligibility evaluation.
// Stored per org in base.cm__return_policies (never read from env: docs/multi-shop.md).
// Business rules live in pure functions (isProductFinalSale, isWithinReturnWindow, computeRestockingFee, evaluateOrderReturnEligibility)
// so admin routes, the customer returns portal and the Customer Account GraphQL API all share one source of truth.
import { eq } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { returnPolicies } from "../db/schema.ts";
import type { OrderLineRow, OrderRow } from "./store.ts";
import { iso } from "../format.ts";

export type ReturnPolicy = Readonly<{
  returnWindowDays: number;
  finalSaleTags: readonly string[];
  restockingFeePercent: number;
  freeReturnShipping: boolean;
  returnShippingFeeMinor: bigint;
  allowExchanges: boolean;
  updatedAt: Date | null;
  version: number;
}>;

export const DEFAULT_RETURN_POLICY: ReturnPolicy = {
  returnWindowDays: 30,
  finalSaleTags: ["final-sale", "final_sale"],
  restockingFeePercent: 0,
  freeReturnShipping: true,
  returnShippingFeeMinor: 0n,
  allowExchanges: true,
  updatedAt: null,
  version: 0,
};

export type ReturnPolicyPatch = {
  returnWindowDays?: number;
  finalSaleTags?: string[];
  restockingFeePercent?: number;
  freeReturnShipping?: boolean;
  returnShippingFeeMinor?: bigint;
  allowExchanges?: boolean;
};

export const effectiveReturnShippingFeeMinor = (policy: Pick<ReturnPolicy, "freeReturnShipping" | "returnShippingFeeMinor">): bigint =>
  policy.freeReturnShipping ? 0n : policy.returnShippingFeeMinor;

/** Exact integer basis-point restocking fee, rounded half up. */
export function computeRestockingFee(amountMinor: bigint, percent: number): bigint {
  if (amountMinor <= 0n || percent <= 0) return 0n;
  const bps = BigInt(Math.round(percent * 100));
  if (bps <= 0n) return 0n;
  if (bps >= 10_000n) return amountMinor;
  return (amountMinor * bps * 2n + 10_000n) / 20_000n;
}

const normalizeTag = (tag: string) => tag.trim().toLowerCase();

export function isProductFinalSale(
  product: { isFinalSale: boolean; tags: readonly string[] } | null | undefined,
  policy: Pick<ReturnPolicy, "finalSaleTags">,
): boolean {
  if (!product) return false;
  if (product.isFinalSale) return true;
  if (!policy.finalSaleTags.length || !product.tags.length) return false;
  const blocked = new Set(policy.finalSaleTags.map(normalizeTag).filter(Boolean));
  return product.tags.some((t) => blocked.has(normalizeTag(t)));
}

const DAY_MS = 86_400_000;

export function returnWindowStatus(
  placedAt: Date | string,
  latestFulfilledAt: Date | string | null,
  policy: Pick<ReturnPolicy, "returnWindowDays">,
  now: Date = new Date(),
): { withinWindow: boolean; deadline: Date; daysRemaining: number } {
  const anchorRaw = latestFulfilledAt ?? placedAt;
  const anchor = anchorRaw instanceof Date ? anchorRaw : new Date(anchorRaw);
  const deadline = new Date(anchor.getTime() + policy.returnWindowDays * DAY_MS);
  const remainingMs = deadline.getTime() - now.getTime();
  const withinWindow = policy.returnWindowDays > 0 && remainingMs >= 0;
  const daysRemaining = withinWindow ? Math.max(0, Math.ceil(remainingMs / DAY_MS)) : 0;
  return { withinWindow, deadline, daysRemaining };
}

export type NonReturnableReason = "FINAL_SALE" | "RETURN_WINDOW_EXPIRED" | "RETURNED" | "OTHER";

export type LineEligibility = {
  orderLineId: string;
  quantity: number;
  alreadyReturnedQuantity: number;
  remainingQuantity: number;
  returnable: boolean;
  nonReturnableReason: NonReturnableReason | null;
  isFinalSale: boolean;
};

export type OrderReturnEligibility = {
  eligible: boolean;
  withinWindow: boolean;
  windowDeadline: Date;
  daysRemaining: number;
  orderNotReturnableReason: NonReturnableReason | null;
  policy: ReturnPolicy;
  lines: LineEligibility[];
  nonReturnableReasons: NonReturnableReason[];
};

export function evaluateOrderReturnEligibility(args: {
  policy: ReturnPolicy;
  order: Pick<OrderRow, "financialStatus" | "status" | "placedAt">;
  lines: Pick<OrderLineRow, "id" | "productId" | "quantity" | "editedQuantity" | "addedByReturnId">[];
  productsById: ReadonlyMap<string, { isFinalSale: boolean; tags: readonly string[] }>;
  returnedByLineId: ReadonlyMap<string, number>;
  latestFulfilledAt: Date | null;
  now?: Date;
}): OrderReturnEligibility {
  const { policy, order, lines, productsById, returnedByLineId, latestFulfilledAt } = args;
  const now = args.now ?? new Date();
  const win = returnWindowStatus(order.placedAt, latestFulfilledAt, policy, now);
  const orderPaid = (order.financialStatus === "paid" || order.financialStatus === "partially_refunded") && order.status !== "cancelled";
  const orderNotReturnableReason: NonReturnableReason | null = !orderPaid ? "OTHER" : !win.withinWindow ? "RETURN_WINDOW_EXPIRED" : null;

  const reasons = new Set<NonReturnableReason>();
  const evaluated: LineEligibility[] = lines
    .filter((l) => (l.editedQuantity ?? l.quantity) > 0)
    .map((l) => {
      const qty = l.editedQuantity ?? l.quantity;
      const already = returnedByLineId.get(l.id) ?? 0;
      const remaining = Math.max(0, qty - already);
      const product = l.productId ? productsById.get(l.productId) : null;
      const finalSale = isProductFinalSale(product, policy);
      let reason: NonReturnableReason | null = null;
      if (orderNotReturnableReason) reason = orderNotReturnableReason;
      else if (finalSale) reason = "FINAL_SALE";
      else if (remaining <= 0) reason = "RETURNED";
      if (reason) reasons.add(reason);
      return {
        orderLineId: l.id,
        quantity: qty,
        alreadyReturnedQuantity: already,
        remainingQuantity: remaining,
        returnable: reason === null && remaining > 0,
        nonReturnableReason: reason,
        isFinalSale: finalSale,
      };
    });

  return {
    eligible: evaluated.some((l) => l.returnable),
    withinWindow: win.withinWindow,
    windowDeadline: win.deadline,
    daysRemaining: win.daysRemaining,
    orderNotReturnableReason,
    policy,
    lines: evaluated,
    nonReturnableReasons: [...reasons],
  };
}

// ---- input parsing ----------------------------------------------------------------------------

export function parseReturnPolicyInput(raw: unknown): ReturnPolicyPatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UserError(400, "body must be an object", { field: null });
  }
  const body = raw as Record<string, unknown>;
  const patch: ReturnPolicyPatch = {};

  if (body.returnWindowDays !== undefined) {
    if (typeof body.returnWindowDays !== "number" || !Number.isSafeInteger(body.returnWindowDays) || body.returnWindowDays < 0 || body.returnWindowDays > 3650) {
      throw new UserError(400, "returnWindowDays must be a whole number between 0 and 3650", { field: "returnWindowDays" });
    }
    patch.returnWindowDays = body.returnWindowDays;
  }

  if (body.finalSaleTags !== undefined) {
    if (!Array.isArray(body.finalSaleTags) || body.finalSaleTags.length > 100) {
      throw new UserError(400, "finalSaleTags must be a list of at most 100 tags", { field: "finalSaleTags" });
    }
    const tags: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < body.finalSaleTags.length; i++) {
      const t = body.finalSaleTags[i];
      if (typeof t !== "string" || !t.trim() || t.length > 100 || t.includes("\0")) {
        throw new UserError(400, `finalSaleTags[${i}] must be non-empty text of at most 100 characters`, { field: `finalSaleTags[${i}]` });
      }
      const norm = normalizeTag(t);
      if (!seen.has(norm)) { seen.add(norm); tags.push(norm); }
    }
    patch.finalSaleTags = tags;
  }

  if (body.restockingFeePercent !== undefined) {
    if (typeof body.restockingFeePercent !== "number" || !Number.isFinite(body.restockingFeePercent) || body.restockingFeePercent < 0 || body.restockingFeePercent > 100) {
      throw new UserError(400, "restockingFeePercent must be a number between 0 and 100", { field: "restockingFeePercent" });
    }
    patch.restockingFeePercent = Math.round(body.restockingFeePercent * 100) / 100;
  }

  if (body.freeReturnShipping !== undefined) {
    if (typeof body.freeReturnShipping !== "boolean") {
      throw new UserError(400, "freeReturnShipping must be true or false", { field: "freeReturnShipping" });
    }
    patch.freeReturnShipping = body.freeReturnShipping;
  }

  if (body.returnShippingFeeMinor !== undefined) {
    const val = typeof body.returnShippingFeeMinor === "string" && /^\d+$/.test(body.returnShippingFeeMinor)
      ? Number(body.returnShippingFeeMinor)
      : body.returnShippingFeeMinor;
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
      throw new UserError(400, "returnShippingFeeMinor must be a non-negative integer", { field: "returnShippingFeeMinor" });
    }
    patch.returnShippingFeeMinor = BigInt(val);
  }

  if (body.allowExchanges !== undefined) {
    if (typeof body.allowExchanges !== "boolean") {
      throw new UserError(400, "allowExchanges must be true or false", { field: "allowExchanges" });
    }
    patch.allowExchanges = body.allowExchanges;
  }

  if (!Object.keys(patch).length) {
    throw new UserError(400, "provide at least one return policy setting to update");
  }
  return patch;
}

export function serializePolicyPatch(patch: ReturnPolicyPatch): Record<string, unknown> {
  return {
    ...(patch.returnWindowDays !== undefined ? { returnWindowDays: patch.returnWindowDays } : {}),
    ...(patch.finalSaleTags !== undefined ? { finalSaleTags: patch.finalSaleTags } : {}),
    ...(patch.restockingFeePercent !== undefined ? { restockingFeePercent: patch.restockingFeePercent } : {}),
    ...(patch.freeReturnShipping !== undefined ? { freeReturnShipping: patch.freeReturnShipping } : {}),
    ...(patch.returnShippingFeeMinor !== undefined ? { returnShippingFeeMinor: Number(patch.returnShippingFeeMinor) } : {}),
    ...(patch.allowExchanges !== undefined ? { allowExchanges: patch.allowExchanges } : {}),
  };
}

// ---- DB persistence ---------------------------------------------------------------------------

function toPolicy(row: typeof returnPolicies.$inferSelect | undefined): ReturnPolicy {
  if (!row) return DEFAULT_RETURN_POLICY;
  return {
    returnWindowDays: row.returnWindowDays,
    finalSaleTags: row.finalSaleTags,
    restockingFeePercent: Number(row.restockingFeePercent),
    freeReturnShipping: row.freeReturnShipping,
    returnShippingFeeMinor: row.returnShippingFeeMinor,
    allowExchanges: row.allowExchanges,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

export function presentReturnPolicy(policy: ReturnPolicy) {
  return {
    returnWindowDays: policy.returnWindowDays,
    finalSaleTags: [...policy.finalSaleTags],
    restockingFeePercent: policy.restockingFeePercent,
    freeReturnShipping: policy.freeReturnShipping,
    returnShippingFeeMinor: String(policy.returnShippingFeeMinor),
    effectiveReturnShippingFeeMinor: String(effectiveReturnShippingFeeMinor(policy)),
    allowExchanges: policy.allowExchanges,
    updatedAt: policy.updatedAt ? iso(policy.updatedAt) : null,
    version: policy.version,
  };
}

export async function loadReturnPolicy(db: Queryable, orgId: string): Promise<ReturnPolicy> {
  const [row] = await db.select().from(returnPolicies).where(eq(returnPolicies.orgId, orgId));
  return toPolicy(row);
}

export async function saveReturnPolicy(tx: Tx, orgId: string, patch: ReturnPolicyPatch, expectedVersion?: number) {
  const [existing] = await tx.select().from(returnPolicies).where(eq(returnPolicies.orgId, orgId)).for("update");
  const current = toPolicy(existing);
  if (expectedVersion !== undefined && current.version !== expectedVersion) {
    throw new UserError(409, `Return policy changed (version ${current.version}, sent ${expectedVersion}). Read it again.`);
  }
  const now = new Date();
  const next = {
    returnWindowDays: patch.returnWindowDays ?? current.returnWindowDays,
    finalSaleTags: patch.finalSaleTags ?? [...current.finalSaleTags],
    restockingFeePercent: (patch.restockingFeePercent ?? current.restockingFeePercent).toFixed(2),
    freeReturnShipping: patch.freeReturnShipping ?? current.freeReturnShipping,
    returnShippingFeeMinor: patch.returnShippingFeeMinor ?? current.returnShippingFeeMinor,
    allowExchanges: patch.allowExchanges ?? current.allowExchanges,
  };
  let saved: typeof returnPolicies.$inferSelect;
  if (!existing) {
    [saved] = await tx.insert(returnPolicies).values({ orgId, ...next, updatedAt: now, version: 1 }).returning();
  } else {
    [saved] = await tx.update(returnPolicies).set({ ...next, updatedAt: now, version: existing.version + 1 }).where(eq(returnPolicies.orgId, orgId)).returning();
  }
  const presented = presentReturnPolicy(toPolicy(saved));
  // Shopify has no webhook topic for a return policy, so none is queued (VRET LOW 8).
  return { returnPolicy: presented };
}
