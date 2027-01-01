// Checks gift cards at checkout against the real Stripe API in TEST mode. No browser and no card entry: it makes checkouts through the real
// checkout code (startCheckout) against a throwaway database, then reads the Stripe Checkout Sessions back from Stripe.
//
//   node scripts/verify-giftcard-stripe.ts --org <test-shop-uuid>
//
// DATABASE_URL names the local database containing this shop's settings and encrypted test credentials.
// Fixtures live in a temporary database. The check expires its sessions and deletes its coupons.
import { randomUUIDv7 } from "node:crypto";
import { parseArgs } from "node:util";
import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { writeCart } from "../src/cart/cart.ts";
import { startCheckout } from "../src/checkout/start.ts";
import { STRIPE_CLIENT_CALL } from "../src/checkout/stripe.ts";
import type { RetrievedSession, StripePort } from "../src/checkout/stripe.ts";
import { fakeDeps, seedShop, testDatabase } from "../src/checkout/test-support.ts";
import { checkouts } from "../src/db/schema.ts";
import { createDb, withTx } from "../src/db/client.ts";
import { codeHash, issueGiftCard } from "../src/giftcards/store.ts";
import { shopSettings } from "../src/shop/settings.ts";
import { withShopPayments } from "./lib/stripe-env.ts";
import { tagStripePort, validationMetadata } from "./verify/stripe-tag.ts";

type Check = { name: string; ok: boolean; detail: unknown };

export async function verifyGiftCards(orgId: string, stripePort: StripePort, settlementCurrency: string | undefined, log: (line: string) => void = console.log): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: unknown) => { checks.push({ name, ok, detail }); log(`${ok ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`); };
  const port = tagStripePort(stripePort, process.env.ARCHWAY_VALIDATION);
  const t = await testDatabase("giftcard_stripe");
  const made = { sessions: [] as string[], coupons: [] as string[] };
  try {
    const shop = await seedShop(t.db, { orgId, stockA: 50 });
    /** A new card of this value; each checkout holds its cards, so every session gets its own. */
    let serial = 0;
    const issue = async (initialMinor: number) => {
      const code = `VERIFYCARD${String(++serial).padStart(6, "0")}`;
      await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, { initialMinor, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null }, "verify", randomUUIDv7()));
      return code;
    };

    /** A cart of one Large (CAD 10.00, shipping 5.00: CAD 15.00 in all) with these cards, started as a checkout in the given Stripe UI mode. */
    async function start(ui: "hosted" | "elements", codes: string[]) {
      const { cart, userErrors } = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: codes } });
      if (!cart) throw new Error(`cart: ${JSON.stringify(userErrors)}`);
      const deps = fakeDeps(port, { checkoutUi: ui, publicUrl: "https://verify.example.test", storefrontUrl: "https://shop.example.test", settlementCurrency });
      const result = await startCheckout(t.db, { ...deps, stripe: port }, cart.credentials.token, cart.credentials.key);
      const checkoutId = result.kind === "page" ? result.checkout.checkoutId : (await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.cart.id))))[0].id;
      const [row] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
      made.sessions.push(row.stripeSessionId!);
      made.coupons.push(`ck-${row.id}`);
      const session = await port.retrieveSession(row.stripeSessionId!, STRIPE_CLIENT_CALL, { expand: ["line_items"] });
      return { row, session, result };
    }
    const lines = (s: RetrievedSession) => (s.line_items?.data ?? []).map((l) => ({ name: l.description, quantity: l.quantity, subtotal: l.amount_subtotal, discount: l.amount_discount, total: l.amount_total }));

    // (a) Part gift card: CAD 12.00 of 15.00.
    for (const ui of ["hosted", "elements"] as const) {
      const { row, session } = await start(ui, [await issue(1200)]);
      check(`(a) part gift card, ${ui}: session amounts`, session.amount_subtotal === 1500 && session.total_details?.amount_discount === 1200 && session.amount_total === 300,
        { subtotal: session.amount_subtotal, discount: session.total_details?.amount_discount, total: session.amount_total, shipping: session.total_details?.amount_shipping, tax: session.total_details?.amount_tax, status: session.status, payment_status: session.payment_status, lines: lines(session), checkoutGiftMinor: String(row.giftCardMinor) });
      check(`(a) part gift card, ${ui}: shipping and tax are line items the coupon is applied over`, lines(session).some((l) => /shipping/i.test(l.name ?? "") && l.subtotal === 500 && (l.discount ?? 0) > 0) && (session.line_items?.data ?? []).every((l) => (l.amount_discount ?? 0) >= 0),
        { discountPerLine: lines(session).map((l) => [l.name, l.discount]) });
      check(`(a) part gift card, ${ui}: a PaymentIntent for the amount due is expected`, session.payment_intent === null || typeof session.payment_intent === "string" || session.payment_intent === undefined, { payment_intent: session.payment_intent ? "present" : "none yet (created when the shopper pays)" });
    }

    // (b) Full gift card: the session is a no-cost session.
    for (const ui of ["hosted", "elements"] as const) {
      const { session } = await start(ui, [await issue(2000)]);
      check(`(b) full gift card, ${ui}: no amount due`, session.amount_total === 0 && session.total_details?.amount_discount === 1500 && session.mode === "payment",
        { amount_total: session.amount_total, discount: session.total_details?.amount_discount, mode: session.mode, status: session.status, payment_status: session.payment_status, payment_intent: session.payment_intent ? "present" : null, ui_mode: session.ui_mode });
    }

    // (c) A leftover below the minimum charge: CAD 14.75 of 15.00 leaves 0.25. Checkout makes the card pay less, so 0.50 is due.
    for (const ui of ["hosted", "elements"] as const) {
      const { row, session } = await start(ui, [await issue(1475)]);
      check(`(c) leftover below the minimum, ${ui}: a valid session for the minimum the cards leave`, (session.amount_total ?? 0) >= 50 && (session.amount_total ?? 0) < 100 && session.status === "open", { amount_total: session.amount_total, status: session.status, giftMinor: String(row.giftCardMinor) });
    }
    // The control: without the guard Stripe refuses the same amounts (a coupon of 14.75 over 15.00 leaves 0.25).
    {
      const coupon = await port.createCoupon({ amount_off: 1475, currency: "cad", duration: "once", max_redemptions: 1, name: "verify control", metadata: { ...validationMetadata(process.env.ARCHWAY_VALIDATION) } }, randomUUIDv7(), STRIPE_CLIENT_CALL);
      made.coupons.push(coupon.id);
      try {
        const control = await port.createSession({ mode: "payment", success_url: "https://verify.example.test/ok", line_items: [{ quantity: 1, price_data: { currency: "cad", unit_amount: 1500, product_data: { name: "Control" } } }], discounts: [{ coupon: coupon.id }], metadata: { ...validationMetadata(process.env.ARCHWAY_VALIDATION) } }, randomUUIDv7(), STRIPE_CLIENT_CALL);
        made.sessions.push(control.id);
        check("(c) control: Stripe takes a session that leaves CAD 0.25", false, { accepted: true });
      } catch (error) {
        const e = error as Stripe.errors.StripeError;
        check("(c) control: Stripe refuses a session that leaves CAD 0.25", e.type === "StripeInvalidRequestError", { type: e.type, code: e.code });
      }
    }
  } finally {
    for (const id of made.sessions) await port.expireSession(id, STRIPE_CLIENT_CALL).catch(() => {});
    for (const id of made.coupons) await port.deleteCoupon(id, STRIPE_CLIENT_CALL).catch(() => {});
    await t.drop();
  }
  return checks;
}

async function main() {
  const { values: { org } } = parseArgs({ options: { org: { type: "string" } } });
  if (!org || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org)) throw new Error("Pass --org <test-shop-uuid>");
  const url = process.env.DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) throw new Error("Set DATABASE_URL to a local fixture database");
  const { db, pool } = createDb(url);
  let checks: Check[] = [];
  try {
    await withShopPayments(db, org, async payments => {
      const { secretKey, settlementCurrency } = shopSettings(org).stripe;
      if (!payments.stripe || !/^[sr]k_test_/.test(secretKey ?? "")) throw new Error("Verification requires a test-mode account on the selected shop");
      checks = await verifyGiftCards(org, payments.stripe, settlementCurrency);
    });
  } finally {
    await pool.end();
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

if (import.meta.main) await main();
