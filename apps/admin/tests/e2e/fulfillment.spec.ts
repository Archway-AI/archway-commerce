import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

// The fulfilment screens against the real engine (scripts/e2e-ful-engine.mjs), with 1440 and 390 px screenshots of each.
type Fixture = { orgId: string; ownerKey: string; orders: { partial: number; hold: number; split: number; shipped: number; local: number } };
const fx = JSON.parse(readFileSync(process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-ful-e2e-fixture.json", "utf8")) as Fixture;
const SHOTS = process.env.E2E_SHOTS_DIR ?? "/tmp/commerce-ful-shots";

async function signIn(page: Page) {
  await page.goto("/sign-in");
  await page.getByLabel("Staff key").fill(fx.ownerKey);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}
async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  const badge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
}
async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  const original = page.viewportSize() ?? { width: 1440, height: 900 };
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize(original);
}

test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
});

test("fulfil part of an order with a tracking number, edit it, update its status, cancel the fulfilment", async ({ page }) => {
  await page.goto(`/orders/${fx.orders.partial}`);
  await settle(page);
  const cards = page.getByTestId("fulfillment-cards");
  await expect(cards.getByRole("heading", { name: "Unfulfilled" })).toBeVisible();
  await expect(cards.getByText("Main warehouse").first()).toBeVisible();
  await shoot(page, "order-fulfillment-unfulfilled");

  await cards.getByRole("button", { name: "Fulfill items" }).click();
  const form = cards.getByRole("form", { name: "Fulfill items" });
  const first = form.locator('input[type="number"]').first();
  await first.fill("1");
  await form.locator('input[type="number"]').nth(1).fill("0");
  await form.getByLabel("Tracking number").fill("1Z999AA10123456784");
  await shoot(page, "order-fulfillment-fulfil-panel");
  await form.getByRole("button", { name: /^Fulfill 1 item$|^Fulfill \d+ items?$/ }).click();
  await expect(cards.getByRole("heading", { name: /Partially fulfilled \(1 of 5\)/ })).toBeVisible();
  const shipment = cards.getByTestId("shipment").first();
  await expect(shipment.getByText("UPS", { exact: false })).toBeVisible();
  await expect(shipment.getByText("1Z999AA10123456784")).toBeVisible();
  await shoot(page, "order-fulfillment-partial");

  await shipment.getByRole("button", { name: "Edit tracking" }).click();
  await shipment.getByLabel("Tracking number").fill("1Z999AA10123456785");
  await shipment.getByRole("button", { name: "Save tracking" }).click();
  await expect(shipment.getByText("1Z999AA10123456785")).toBeVisible();

  await shipment.getByLabel("Shipment status").selectOption("delivered");
  await shipment.getByRole("button", { name: "Update status" }).click();
  await expect(cards.getByTestId("shipment").first().getByText("Delivered").first()).toBeVisible();
  await shoot(page, "order-fulfillment-delivered");

  await shipment.getByRole("button", { name: "Cancel fulfillment" }).click();
  await shipment.getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(cards.getByRole("heading", { name: "Unfulfilled" })).toBeVisible();
  await expect(cards.getByTestId("shipment")).toHaveCount(0);
});

test("hold a fulfillment, see it block fulfilling, release it", async ({ page }) => {
  await page.goto(`/orders/${fx.orders.hold}`);
  await settle(page);
  await page.getByRole("button", { name: "Hold fulfillment" }).click();
  const dialog = page.getByRole("dialog", { name: "Hold fulfillment" });
  await dialog.getByLabel("Reason").selectOption("incorrect_address");
  await dialog.getByLabel("Additional notes").fill("Buyer wrote to fix the postcode.");
  await shoot(page, "order-fulfillment-hold-dialog");
  await dialog.getByRole("button", { name: "Hold fulfillment" }).click();
  // Since fd17338a the card says it is on hold in one line and lists each hold, with its reason, as its own item.
  await expect(page.getByText("On hold. Items cannot be fulfilled until every hold is released.")).toBeVisible();
  await expect(page.getByTestId("fulfillment-hold").filter({ hasText: "Incorrect address" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fulfill items" })).toHaveCount(0);
  await shoot(page, "order-fulfillment-on-hold");
  await page.getByRole("button", { name: "Release hold" }).click();
  await expect(page.getByTestId("fulfillment-hold")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fulfill items" })).toBeVisible();
});

test("an order split over two locations shows a card for each, and a move to another location works", async ({ page }) => {
  await page.goto(`/orders/${fx.orders.split}`);
  await settle(page);
  const cards = page.getByTestId("fulfillment-cards");
  await expect(cards.getByText("Main warehouse").first()).toBeVisible();
  await expect(cards.getByText("Downtown store").first()).toBeVisible();
  await shoot(page, "order-fulfillment-two-locations");
  await cards.getByRole("button", { name: "Move items" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Move items to another location" });
  await expect(dialog.getByLabel("New location")).toBeVisible();
  await shoot(page, "order-fulfillment-move-dialog");
  await dialog.getByRole("button", { name: "Move items" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a shipped order shows its tracking and the shipment events", async ({ page }) => {
  await page.goto(`/orders/${fx.orders.shipped}`);
  await settle(page);
  const shipment = page.getByTestId("shipment").first();
  await expect(shipment.getByText("In transit").first()).toBeVisible();
  await expect(shipment.getByRole("list", { name: "Shipment events" }).getByRole("listitem")).toHaveCount(2);
  await shoot(page, "order-fulfillment-shipped");
});

test("local delivery settings: switch, instructions, zones, add a zone", async ({ page }) => {
  await page.goto("/settings/local-delivery");
  await settle(page);
  const main = page.getByTestId("local-delivery-location").filter({ hasText: "Waterfront" });
  await expect(main.getByRole("cell", { name: "Within 5 km (CA)" })).toBeVisible();
  await expect(main.getByLabel("Delivery instructions")).toHaveValue(/Ring the bell/);
  await shoot(page, "settings-local-delivery");
  await main.getByLabel("Zone name").fill("Harbour");
  await main.getByLabel("Postcodes").fill("M5E*, M5G 1A1");
  await main.getByLabel("Price (USD)").fill("3.50");
  await main.getByLabel("Minimum order").fill("15");
  await main.getByRole("button", { name: "Add zone" }).click();
  await expect(main.getByRole("cell", { name: "Harbour" })).toBeVisible();
  await expect(main.getByRole("cell", { name: "$3.50" })).toBeVisible();
  await shoot(page, "settings-local-delivery-added");
});

test("packing slip template: edit, save, preview; bulk print opens one page", async ({ page, context }) => {
  await page.goto("/settings/packing-slips");
  await settle(page);
  await expect(page.getByText("Built-in template", { exact: true })).toBeVisible();
  await shoot(page, "settings-packing-slips");
  const editor = page.getByLabel("Liquid template");
  const body = await editor.inputValue();
  await editor.fill(body.replace("Packing slip", "Packing list"));
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByText("Your template", { exact: true })).toBeVisible();
  const bad = page.getByLabel("Liquid template");
  await bad.fill("{% if %}");
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "does not render" })).toBeVisible();
  await bad.fill(body.replace("Packing slip", "Packing list"));

  await page.goto("/orders/packing-slips");
  await settle(page);
  await expect(page.getByRole("button", { name: "Print slips" })).toHaveCount(0);
  await page.getByLabel("Select all orders").check();
  await shoot(page, "orders-print-packing-slips");
  const link = page.getByRole("link", { name: /Print \d+ slips/ });
  const href = (await link.getAttribute("href")) ?? "";
  expect(href).toMatch(/^\/api\/packing-slips\?orders=\d+(,\d+)+$/);

  const slips = await context.request.get(href);
  expect(slips.status()).toBe(200);
  expect(slips.headers()["content-type"]).toContain("text/html");
  expect(slips.headers()["content-security-policy"]).toContain("default-src 'none'");
  const html = await slips.text();
  expect((html.match(/<!doctype html>/gi) ?? []).length).toBe(1);
  expect(html).toContain("Packing list");
  expect(html).toContain("Main warehouse");
  await page.goto(href);
  await shoot(page, "packing-slips-print");
  expect(await (await context.request.get(`/api/packing-slips?orders=${fx.orders.local}`)).text()).toContain("Ring the bell twice");
});

test("the packing slip route needs a signed-in person", async ({ browser }) => {
  const anon = await browser.newContext();
  expect((await anon.request.get(`${process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:4883"}/api/packing-slips?orders=1001`)).status()).toBe(401);
  await anon.close();
});
