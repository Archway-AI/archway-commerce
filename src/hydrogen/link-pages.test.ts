import assert from "node:assert/strict";
import { test } from "node:test";
import { unavailableLinkPage } from "../checkout/pages.ts";
import { hydrogenRoutes } from "./routes.ts";

test("a malformed link keeps the missing result for API callers and offers the cart in a browser", async () => {
  const storefrontUrl = "https://shop.example";
  const app = hydrogenRoutes({} as Parameters<typeof hydrogenRoutes>[0], { publicUrl: storefrontUrl, storefrontUrl, checkoutOrigin: storefrontUrl });
  const api = await app.request("/buy/!");
  assert.equal(api.status, 404);
  assert.deepEqual(await api.json(), { error: "not found" });
  const browser = await app.request("/buy/!", { headers: { accept: "text/html,application/xhtml+xml" } });
  assert.equal(browser.status, 404);
  assert.equal(browser.headers.get("cache-control"), "no-store");
  assert.match(await browser.text(), /href="https:\/\/shop.example\/cart">Return to cart/);
});

test("checkout link limits remain distinct from inventory and expiry", () => {
  const exhausted = unavailableLinkPage("exhausted", "/");
  assert.match(exhausted, /role="alert">This link is sold out<\/p>\s*<a class="button" href="\/">Back to the shop/);
  assert.doesNotMatch(exhausted, /out of stock|expired|turned off|invalid/i);
  assert.match(unavailableLinkPage("missing", "/", "A & B"), /A &amp; B.*This link is invalid.*href="\/cart">Return to cart/s);
  assert.match(unavailableLinkPage("expired", "/"), /expired/);
  assert.match(unavailableLinkPage("disabled", "/"), /turned off/);
});
