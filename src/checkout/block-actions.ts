import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { safeEqual } from "../apps/secrets.ts";
import { priceSnapshot } from "../cart/cart.ts";
import { loadCartItems } from "../cart/store.ts";
import { withTx, type Db } from "../db/client.ts";
import { carts, type Attribute } from "../db/schema.ts";
import { orderEditUnitPrice } from "../markets/store.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import type { Selected } from "./blocks.ts";
import { formatMoney } from "./pages.ts";
import { oneClickContext } from "./post-purchase.ts";
import type { StripePort } from "./stripe.ts";

type Offer = {
  type: "offer"; merchandiseId: string; attributes?: Attribute[]; unitMinor: string; currency: string;
  cartVersion: number; country: string | null;
};
/**
 * A one-click offer on a paid order (post-purchase.ts): the order, the variant, the quantity and the unit price it was shown at. `fallback` is
 * the same offer as a new checkout, for a card that wants its buyer.
 */
type Amend = {
  type: "amend"; mode: "one_click_order_amend"; orderId: string; variantId: string; quantity: number; unitMinor: string; currency: string;
  attributes?: Attribute[]; fallback: Omit<Offer, "type" | "attributes">;
};
type Sms = { type: "sms"; listKey: string; defaultCountry: string };
type Survey = {
  type: "survey"; orderId: string; surveyKey: string;
  questionType: Extract<Selected, { type: "survey_card" }>["questionType"];
  optionKeys?: string[]; allowOther?: boolean; maxSelections?: number; subtotal: string; currencyCode: string;
};
type SurveyClarify = {
  type: "survey_clarify"; orderId: string; surveyKey: string; parentOptionKey: string;
  optionKeys?: string[]; allowFreeText: boolean;
};
type Action = (Offer | Amend | Sms | Survey | SurveyClarify) & {
  orgId: string; checkoutId: string; blockId: string; version: number; thanks: boolean; expiresAt: number;
};
export type SurveyAction = Extract<Action, Survey | SurveyClarify>;
export type BlockAction = { proof: string; label?: string; price?: string; image?: string; oneClick?: boolean };

// Nothing supplied by a shopper chooses a price, line attribute or mailing list. Bind the
// displayed action to this checkout and configuration revision, including dynamic offers.
function sign(data: string, key: string) {
  return createHmac("sha256", key).update("checkout-block-action:v1:" + data).digest("base64url");
}

function actionProof(action: Action, key: string) {
  const data = Buffer.from(JSON.stringify(action)).toString("base64url");
  return data + "." + sign(data, key);
}

export function clarifyProof(action: Extract<Action, Survey>, question: {
  parentOptionKey: string; options?: { key: string }[]; allowFreeText: boolean;
}, key: string) {
  const { orgId, checkoutId, blockId, version, expiresAt, orderId, surveyKey } = action;
  return actionProof({
    type: "survey_clarify", orgId, checkoutId, blockId, version, expiresAt, thanks: true, orderId, surveyKey,
    parentOptionKey: question.parentOptionKey, optionKeys: question.options?.map(option => option.key),
    allowFreeText: question.allowFreeText,
  }, key);
}

export function readAction(proof: unknown, key?: string): Action | undefined {
  if (!key || typeof proof !== "string" || proof.length > 6000) return;
  const [data, signature, extra] = proof.split(".");
  if (!data || !signature || extra !== undefined || !safeEqual(sign(data, key), signature)) return;
  const action = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Action;
  if (action.expiresAt > Date.now()) return action;
}

export async function blockActions(db: Db, blocks: Selected[], page: {
  orgId: string; checkoutId: string | null; orderId?: string; smsEligible?: boolean; stripe?: StripePort;
}, cartId: string | undefined, version: number, key?: string) {
  const actions = new Map<string, BlockAction[]>();
  const { orgId, checkoutId } = page;
  if (!checkoutId || !key || !cartId) return actions;
  const base = { orgId, checkoutId, version, thanks: Boolean(page.orderId), expiresAt: Date.now() + 30 * 60_000 };
  const proof = (blockId: string, action: Offer | Amend | Sms | Survey, expiresAt = base.expiresAt) =>
    actionProof({ ...base, blockId, ...action, expiresAt: Math.min(base.expiresAt, expiresAt) }, key);
  const ids = new Set<string>();
  for (const b of blocks) {
    if (b.type === "survey_card" && b.surveyContext && b.suppliedBy && page.orderId) {
      actions.set(b.id, [{ proof: proof(b.id, {
        type: "survey", ...b.surveyContext, surveyKey: b.surveyKey, questionType: b.questionType,
        optionKeys: b.options?.map(option => option.key), allowOther: b.allowOther, maxSelections: b.maxSelections,
      }) }]);
    }
    if (b.type === "sms_opt_in" && page.orderId && page.smsEligible) {
      actions.set(b.id, [{ proof: proof(b.id, { type: "sms", listKey: b.listKey, defaultCountry: b.defaultCountry }) }]);
    }
    if (b.type === "upsell_offer") for (const gid of b.variantIds) ids.add(gid.split("/").pop()!);
  }
  if (!ids.size) return actions;
  // An order that cannot be amended in one click (no saved card, shipped, too late) shows the same offers as a new checkout.
  const oneClick = page.orderId && blocks.some(b => b.type === "upsell_offer" && b.mode === "one_click_order_amend")
    ? await oneClickContext(db, page.stripe, { orgId, checkoutId, orderId: page.orderId }) : undefined;
  const amend = oneClick && "order" in oneClick ? oneClick : undefined;
  await withTx(db, async tx => {
    const [cart] = await tx.select().from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, cartId)));
    if (!cart) return;
    const items = await loadCartItems(tx, orgId, cartId, [...ids]);
    const existing = new Set(items.lines.map(l => l.variantId));
    const variants = items.variants.filter(v =>
      ids.has(v.legacyId) && !existing.has(v.id) && v.status === "active" &&
      (!v.inventoryTracked || v.inventoryPolicy === "continue" || Number(v.available) > 0));
    if (!variants.length) return;
    const byId = new Map(variants.map(v => [v.id, v]));
    const now = new Date();
    const inputs = await loadPricingInputs(tx, orgId, cart, now, [...byId.keys()]);
    const lines = variants.map((v, position) => ({
      id: v.id, variantId: v.id, quantity: 1, attributes: [], position, sellingPlanId: null, discountable: v.discountable,
    }));
    // Use the same market and scheduled prices as checkout. Discounts are recomputed on add.
    const { pricing } = priceSnapshot(cart, lines, byId, [], inputs, now);
    for (const block of blocks) {
      if (block.type !== "upsell_offer") continue;
      const items: BlockAction[] = [];
      for (const merchandiseId of block.variantIds) {
        const v = variants.find(item => merchandiseId === "gid://shopify/ProductVariant/" + item.legacyId);
        const unit = pricing.lines.find(l => l.id === v?.id)?.unitMinor;
        if (!v || unit === undefined) continue;
        const offer = { merchandiseId, unitMinor: unit.toString(), currency: cart.currency, cartVersion: cart.version, country: cart.buyerCountry };
        // Priced as an order edit prices an added line (the order's market and frozen rate), which is what the accept charges.
        const amendUnit = amend && block.mode === "one_click_order_amend" && !v.isGiftCard
          ? await orderEditUnitPrice(tx, amend.order, { id: v.id, priceMinor: BigInt(v.priceMinor), currency: v.currency }) : null;
        if (amend && amendUnit !== null) {
          if (amend.taken.has(block.id + ":" + v.id)) continue;
          items.push({
            proof: proof(block.id, { type: "amend", mode: "one_click_order_amend", orderId: amend.order.id, variantId: v.id, quantity: 1,
              unitMinor: amendUnit.toString(), currency: amend.order.currency, attributes: block.customAttributes, fallback: offer }, amend.expiresAt),
            label: v.title === "Default Title" ? v.product.title : v.product.title + " · " + v.title,
            price: formatMoney(amendUnit, amend.order.currency), image: v.image?.url, oneClick: true,
          });
          continue;
        }
        items.push({
          proof: proof(block.id, { type: "offer", attributes: block.customAttributes, ...offer }),
          label: v.title === "Default Title" ? v.product.title : v.product.title + " · " + v.title,
          price: formatMoney(unit, cart.currency), image: v.image?.url,
        });
      }
      if (items.length) actions.set(block.id, items);
    }
  }, { orgId });
  return actions;
}
