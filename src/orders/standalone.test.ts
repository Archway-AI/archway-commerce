import assert from "node:assert/strict";
import test from "node:test";
import { checkoutRoutes } from "../checkout/routes.ts";
import { fakeDeps, FakeStripe } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { orderPageRoutes } from "./page-routes.ts";
import { signInPage } from "./pages.ts";

test("staff sign-in uses a bundled font without contacting a third party", async () => {
  const app = orderPageRoutes({} as Db);
  const page = await app.request("/admin/orders");
  assert.equal(page.status, 401);
  const font = (await page.text()).match(/@font-face[^}]*url\(['"]?(\/checkout-assets\/[^'")]+\.woff2)/);
  assert.ok(font?.[1]);
  assert.match(page.headers.get("content-security-policy")!, /font-src 'self';/);
  const assets = checkoutRoutes({} as Db, fakeDeps(new FakeStripe()));
  const response = await assets.request(font[1]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "font/woff2");
  assert.equal(Buffer.from(await response.arrayBuffer()).toString("ascii", 0, 4), "wOF2");
});

test("only a rejected staff key takes focus on the engine sign-in page", () => {
  assert.doesNotMatch(String(signInPage("/admin/orders")), /autofocus/);
  assert.match(String(signInPage("/admin/orders", "Rejected")), /name="key"[^>]*aria-invalid="true"[^>]*autofocus/);
});
