import { expect, test } from "@playwright/test";
import { engine, idOf, loadFixture, signIn } from "./helpers.ts";
import { checkBackWithDraft, checkOptionRemoval } from "./product-guards.ts";

test("Back asks about draft text and removing Size warns before saving", async ({ page, request }) => {
  const fx = loadFixture();
  const handle = `sizes-${Date.now()}`;
  const created = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
    title: handle, handle,
    variants: ["Large", "Small"].map(value => ({ priceMinor: 900, options: [{ name: "Size", value }] })),
  });
  expect(created.status).toBe(201);
  await signIn(page, fx.keys.owner);
  await page.goto(`/products/${idOf(created.json, "id")}`, { waitUntil: "networkidle" });
  await checkBackWithDraft(page);
  await checkOptionRemoval(page);
});
