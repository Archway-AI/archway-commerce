import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { parseCheckoutBlocks, selectCheckoutBlocks, renderCheckoutBlocks } from "./blocks.ts";

const callout = { type: "callout_banner", title: "Free shipping", body: "On qualifying orders", tone: "info" };
const rating = {
  type: "rating_banner", score: "4.7", maxStars: 5, label: "Customers & reviews", starStyle: "stars",
  starColor: "#fea322", backgroundColor: "#042136", textColor: "#FCFCFC",
};
const trust = {
  type: "trust_grid", columns: 2,
  items: [{ icon: "shield-check", title: "Secure", subtitle: "Protected checkout" },
    { icon: { url: "https://store.example/icon.svg", alt: "Ship" }, title: "Fast", subtitle: "Dispatch in two days" }],
};
const quote = { type: "quote_card", quote: "Everything arrived in good shape.", attribution: "Verified customer" };
const holdout = { type: "control_holdout" };
const row = { id: "early", slot: "before_express_checkout", order: 1, enabled: true };
const split = {
  ...row, experiment: { experimentId: "reviews-v2", sourceApp: "static" },
  variants: [{ variantKey: "holdout", weight: 35, block: holdout }, { variantKey: "banner", weight: 65, block: rating }],
};
const context = { orgId: "tenant-a", orgSecret: "test-only", cartToken: "cart-a" };

test("the five static slots accept plain typed blocks only, with ten placements at most", () => {
  const slots = ["before_express_checkout", "after_order_summary", "before_pay_button", "thank_you_after_details", "order_status_after_details"];
  const rows = [rating, trust, callout, quote, holdout].map((content, i) => ({ ...row, ...content, id: "b" + i, slot: slots[i] }));
  const parsed = parseCheckoutBlocks(rows);
  assert.equal(parsed.length, 5);
  assert.deepEqual(parseCheckoutBlocks(JSON.parse(JSON.stringify(parsed))), parsed);
  for (const bad of [
    { ...callout, slot: "unlisted" }, { ...callout, enabled: "yes" }, { ...callout, id: "owner@example.com" },
    { ...callout, title: "<b>Sale</b>" }, { ...quote, quote: "" }, { ...rating, maxStars: 4 }, { ...rating, starColor: "red" },
    { ...rating, label: "a".repeat(121) }, { ...rating, score: "a".repeat(11) }, { ...rating, extra: true },
    { ...trust, items: trust.items.slice(0, 1) }, { ...trust, columns: 3 },
    { ...trust, items: [trust.items[0], { ...trust.items[1], icon: { url: "http://store.example/a.png", alt: "Ship" } }] },
    { ...holdout, body: "No" }, { type: "upsell_offer" }, { type: "sms_opt_in" }, { type: "support_launcher" },
  ]) assert.throws(() => parseCheckoutBlocks([{ ...row, ...bad }]), { status: 400 }, JSON.stringify(bad));
  assert.throws(() => parseCheckoutBlocks([rows[0], rows[0]]), { status: 400 });
  const ten = Array.from({ length: 10 }, (_, i) => ({ ...row, ...callout, id: "item-" + i }));
  assert.equal(parseCheckoutBlocks(ten).length, 10);
  assert.throws(() => parseCheckoutBlocks([...ten, rows[0]]), { status: 400 });
});

test("the delimited digest assigns a stable variant, including a control exposure with no markup", () => {
  const blocks = parseCheckoutBlocks([split]);
  const seen = new Set<string>();
  for (let i = 0; i < 32; i++) {
    const cartToken = "cart-" + i;
    const digest = createHmac("sha256", context.orgSecret).update("tenant-a:reviews-v2:" + cartToken).digest("hex");
    const key = BigInt("0x" + digest) % 100n < 35n ? "holdout" : "banner";
    const selection = selectCheckoutBlocks(blocks, { ...context, cartToken });
    assert.deepEqual(selectCheckoutBlocks(blocks, { ...context, cartToken }), selection);
    const [selected] = selection;
    assert.equal(selected.experiment?.variantKey, key);
    assert.equal(selected.experiment?.experimentId, "reviews-v2");
    const { html, css } = renderCheckoutBlocks(selection, "before_express_checkout");
    if (key === "holdout") assert.deepEqual({ html, css }, { html: "", css: "" });
    else {
      assert.match(html, /Customers &amp; reviews/);
      assert.match(css, /#FEA322/);
      assert.doesNotMatch(html, /style=|<script/);
    }
    seen.add(key);
  }
  assert.equal(seen.size, 2);
});

test("invalid or ambiguous experiments cannot enter the exposure map", () => {
  for (const bad of [
    { ...split, experiment: { experimentId: "a:b" } }, { ...split, experiment: { experimentId: "__proto__" } },
    { ...split, variants: [split.variants[0]] }, { ...split, variants: split.variants.map((v) => ({ ...v, weight: 20 })) },
    { ...split, variants: split.variants.map((v) => ({ ...v, variantKey: "only" })) },
    { ...split, variants: split.variants.map((v) => ({ ...v, block: split })) },
  ]) assert.throws(() => parseCheckoutBlocks([bad]), { status: 400 });
  assert.throws(() => parseCheckoutBlocks([split, { ...split, id: "second" }]), { status: 400 });
});

test("only enabled placements in the requested slot render, in display order", () => {
  const blocks = parseCheckoutBlocks([
    { ...row, ...quote, id: "last", order: 3 },
    { ...row, ...callout, id: "hidden", enabled: false },
    { ...row, ...trust, id: "trust" },
    { ...row, ...rating, id: "other", slot: "after_order_summary" },
  ]);
  const selected = selectCheckoutBlocks(blocks, context);
  const { html } = renderCheckoutBlocks(selected, "before_express_checkout");
  assert.ok(html.includes("Secure") && html.indexOf("Secure") < html.indexOf("Everything arrived"));
  assert.doesNotMatch(html, /Free shipping|Customers|<img/);
  const trusted = renderCheckoutBlocks(selected, "before_express_checkout", { prefixes: ["https://store.example/"] });
  assert.deepEqual(trusted.iconOrigins, ["https://store.example"]);
  assert.match(trusted.html, /<img src="https:\/\/store.example\/icon.svg"/);
  assert.doesNotMatch(html, /style=|<script/);
});
