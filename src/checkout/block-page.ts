import { createHash, createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { safeEqual } from "../apps/secrets.ts";
import { publicCartToken } from "../cart/public-token.ts";
import { withTx, type Db } from "../db/client.ts";
import { carts, checkouts, orders } from "../db/schema.ts";
import { urlPolicyFor } from "../notifications/urls.ts";
import type { UrlPolicy } from "../notifications/urls.ts";
import { blockActions } from "./block-actions.ts";
import { resolveProviders, type ProviderKeys, type ProviderPage } from "./block-provider.ts";
import { checkoutBlocksOf, readCheckoutBlocks } from "../shop/checkout-blocks.ts";
import type { ShopUrls } from "../shop/checkout-theme.ts";
import { blockIconUrls, renderCheckoutBlocks, selectCheckoutBlocks, surveyStyle, type BlockSlot, type CheckoutBlock, type Selected } from "./blocks.ts";

type Page = ProviderPage & { transport?: typeof fetch; cartId?: string; cartToken?: string; orderId?: string; smsEligible?: boolean; stripe?: import("./stripe.ts").StripePort; slots: BlockSlot[] };
export type BlockPage = Awaited<ReturnType<typeof pageBlocks>>;

export function blockMetadata(block: Selected, cartToken: string) {
  return {
    blockId: block.id, blockType: block.type, slot: block.slot, cartToken,
    sourceApp: block.suppliedBy ?? block.experiment?.sourceApp ?? "static",
    ...(block.experiment ? { experimentId: block.experiment.experimentId, variantKey: block.experiment.variantKey } : {}),
  };
}

type Metadata = ReturnType<typeof blockMetadata>;

// The collector never calls an app again or trusts block labels supplied by a browser.
// A receipt only covers the approved event fields, never the content or any cart credentials.
function receiptMac(checkoutId: string, payload: string, key: string) {
  return createHmac("sha256", key).update("checkout-placement:v1:" + checkoutId + ":" + payload).digest("base64url");
}

export function placementReceipt(meta: Metadata, checkoutId: string, key: string) {
  const payload = Buffer.from(JSON.stringify(meta)).toString("base64url");
  return payload + "." + receiptMac(checkoutId, payload, key);
}

export function providerMetadata(receipt: unknown, checkoutId: string, key?: string): Metadata | undefined {
  if (!key || typeof receipt !== "string" || receipt.length > 2048) return;
  const [payload, mac, extra] = receipt.split(".");
  if (!payload || !mac || extra !== undefined || !safeEqual(receiptMac(checkoutId, payload, key), mac)) return;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

/** Record only the placements served on this page, including invisible controls. A reload cannot change a prior assignment. */
async function assign(db: Db, page: Page, blocks: CheckoutBlock[], secret?: string): Promise<{
  selected: Selected[]; cartId?: string; assignments?: Record<string, string>;
}> {
  const { orgId, checkoutId, orderId } = page;
  if (!blocks.some((b) => b.experiment) || !checkoutId) {
    return { selected: selectCheckoutBlocks(blocks.filter((b) => !b.experiment), { orgId }), cartId: page.cartId };
  }
  return withTx(db, async (tx) => {
    const [checkout] = await tx.select({ cartId: checkouts.cartId, assignments: checkouts.checkoutExperiments })
      .from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), orderId ? undefined : eq(checkouts.status, "open")))
      .for("update");
    if (!checkout) return { selected: [] };
    const { cartId, assignments } = checkout;
    let cartToken = page.cartToken;
    if (!cartToken && blocks.some((b) => "variants" in b)) {
      const [cart] = await tx.select({ token: carts.token }).from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, cartId)));
      cartToken = cart?.token;
    }
    const orgSecret = secret ? createHmac("sha256", secret).update(`archway:checkout-blocks:v1:${orgId}`).digest("hex") : undefined;
    const next = { ...assignments };
    const selected = selectCheckoutBlocks(blocks, { orgId, cartToken, orgSecret, assignments }).filter(({ experiment }) => {
      if (!experiment || Object.hasOwn(next, experiment.experimentId)) return true;
      if (Object.keys(next).length >= 10) return false;
      next[experiment.experimentId] = experiment.variantKey;
      return true;
    });
    if (Object.keys(next).length !== Object.keys(assignments).length) {
      await tx.update(checkouts).set({ checkoutExperiments: next }).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
      if (orderId) await tx.update(orders).set({ checkoutExperiments: next })
        .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), eq(orders.checkoutId, checkoutId)));
    }
    return { selected, cartId, assignments: next };
  });
}

function blockStyle(css: string) {
  return {
    style: css ? `<style>${css}</style>` : "",
    hash: css ? `'sha256-${createHash("sha256").update(css, "utf8").digest("base64")}'` : null,
  };
}

// pending.js replaces only the body. Its original head and CSP must already allow the survey.
export function pendingSurveyStyle(row: Parameters<typeof checkoutBlocksOf>[0]) {
  const possible = checkoutBlocksOf(row).blocks.some(b => b.enabled && b.slot === "thank_you_after_details" && "source" in b);
  return { ...blockStyle(possible ? surveyStyle : ""), iconOrigins: [] };
}

/**
 * The page's blocks. `read` is what the page read (page-data.ts) already holds: the shop's blocks row and its host rule, so the blocks cost no read
 * of their own; without it they are read here.
 */
export async function pageBlocks(db: Db, page: Page, urls: ShopUrls, secret?: string, appKeys?: ProviderKeys, read?: { blocks: { blocks: unknown; version: number } | null; policy: () => Promise<UrlPolicy> }) {
  const { blocks, version } = read ? checkoutBlocksOf(read.blocks) : await readCheckoutBlocks(db, page.orgId);
  const active = blocks.filter((b) => b.enabled && page.slots.includes(b.slot));
  const appKey = appKeys?.key;
  const resolved = await resolveProviders(db, page, active, appKeys, page.transport);
  const { selected, cartId, assignments } = await assign(db, page, resolved, secret);
  const actions = await blockActions(db, selected, page, cartId, version, secret ?? appKey).catch(() => new Map<string, import("./block-actions.ts").BlockAction[]>());
  const policy = actions.size || blockIconUrls(selected).length ? await (read ? read.policy() : urlPolicyFor(db, page.orgId, urls)) : undefined;
  const html: Partial<Record<BlockSlot, string>> = {};
  let css = "";
  const iconOrigins = new Set<string>();
  for (const slot of page.slots) {
    const rendered = renderCheckoutBlocks(selected, slot, policy, actions);
    html[slot] = rendered.html;
    css += rendered.css;
    for (const origin of rendered.iconOrigins) iconOrigins.add(origin);
  }
  const token = cartId ? publicCartToken(page.orgId, cartId) : null;
  return {
    html, ...blockStyle(css), iconOrigins: [...iconOrigins],
    interactive: actions.size > 0,
    events: token ? selected.filter(b => (b.type !== "upsell_offer" && b.type !== "sms_opt_in" && b.type !== "survey_card") || actions.has(b.id))
      .map(block => {
        const meta = blockMetadata(block, token);
        const key = secret ?? appKey;
        if (!key || !page.checkoutId || !active.some(b => "source" in b && b.id === block.id)) return meta;
        return { ...meta, receipt: placementReceipt(meta, page.checkoutId, key) };
      }) : [],
    assignments,
  };
}
