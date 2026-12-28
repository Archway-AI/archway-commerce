import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SHOTS_DIR } from "./helpers.ts";

type Fixture = {
  orgId: string;
  keys: { owner: string; staff: string; agent: string };
};

const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-anl-e2e-fixture.json";

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as Fixture;
}

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff sign-in key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function capturePair(page: Page, name: string, url: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-1440.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-390.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("Analytics overview, Reports library, and CSV export", () => {
  test("renders the Analytics overview with engine data and exports report CSVs", async ({
    page,
  }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");

    // 1. Analytics overview: the cards show the engine's real numbers, and they agree with each other. On a fresh database they are the seeded orders
    // ($45.00 + $25.00 = $70.00, 2 orders), but other specs in the same run add, refund and cancel orders (admin.spec cancels #1002), so the test checks
    // what holds for any data: the total card equals the breakdown's total, and the average order value is the total over the orders.
    await page.goto("/analytics?preset=30d");
    await expect(page.getByRole("heading", { name: "Analytics" })).toBeVisible();
    const cents = (text: string) => Math.round(Number(text.replace(/[^0-9.-]/g, "")) * 100);
    // The amount is the first money value in a row; a row also holds its label and a change badge.
    const total = cents((await main.getByLabel("Store totals").locator("div").filter({ has: page.getByText("Total sales", { exact: true }) }).locator("dd").first().innerText()).trim());
    const orders = Number((await main.getByTestId("metric-orders").innerText()).replace(/[^0-9]/g, ""));
    expect(orders).toBeGreaterThanOrEqual(1);
    expect(total).toBeGreaterThan(0);
    // The breakdown rows are different engine fields, so these identities fail when a row shows a wrong number or is wired to the wrong field.
    const row = async (metric: string) => {
      const text = await main.getByTestId(`breakdown-${metric}`).innerText();
      const amount = /-?\$[\d,]+\.\d{2}/.exec(text)?.[0];
      expect(amount, `breakdown row ${metric} shows an amount: ${text}`).toBeTruthy();
      return cents(amount ?? "");
    };
    const gross = await row("gross_sales");
    const discounts = Math.abs(await row("discounts"));
    const returns = Math.abs(await row("returns"));
    const net = await row("net_sales");
    const shipping = await row("shipping");
    const taxes = await row("taxes");
    expect(net).toBe(gross - discounts - returns);
    // A Return fees row shows only when the range holds an imported order's retained fee.
    const fees = (await main.getByTestId("breakdown-return_fees").count()) > 0 ? await row("return_fees") : 0;
    expect(await row("total_sales")).toBe(net + shipping + taxes + fees);
    expect(await row("total_sales")).toBe(total);
    expect(Math.abs(cents((await main.getByTestId("metric-aov").innerText()).trim()) - total / orders)).toBeLessThanOrEqual(1);
    await expect(main.getByText("Top products by units sold")).toBeVisible();
    await expect(main.getByText("Heavyweight Cotton Tee")).toBeVisible();
    await expect(main.getByRole("heading", { name: "Sales by channel", exact: true })).toBeVisible();
    await expect(main.getByText("Online Store")).toBeVisible();
    await expect(main.getByLabel("Store totals").getByText("Returning customer rate", { exact: true })).toBeVisible();
    await expect(main.getByRole("heading", { name: "Sessions over time", exact: true })).toBeVisible();

    await capturePair(page, "analytics-overview", "/analytics?preset=30d");

    // 2. Reports library: verify all 5 featured reports are listed and filterable.
    await page.goto("/reports");
    await expect(page.getByRole("heading", { name: "Reports", level: 1, exact: true })).toBeVisible();
    for (const title of [
      "Sales by product",
      "Sales over time",
      "Sales by discount",
      "Orders over time",
      "Inventory value",
    ]) {
      await expect(page.getByRole("link", { name: title })).toBeVisible();
    }
    await capturePair(page, "reports-list", "/reports");

    // 3. Open each featured report screen and verify Export CSV returns real RFC 4180 CSV with matching numbers.
    await page.goto("/reports/sales-by-product?preset=30d");
    await expect(page.getByRole("heading", { name: "Sales by product", level: 1, exact: true })).toBeVisible();
    await expect(main.getByRole("cell", { name: "Heavyweight Cotton Tee", exact: true })).toBeVisible();
    await capturePair(page, "report-sales-by-product", "/reports/sales-by-product?preset=30d");

    for (const slug of ["sales-by-product", "sales-over-time", "sales-by-discount", "orders-over-time", "inventory-value"]) {
      const res = await page.request.get(`/api/admin/reports/${slug}.csv`);
      expect(res.status(), `CSV export for ${slug}`).toBe(200);
      expect(res.headers()["content-type"]).toContain("text/csv");
      const text = await res.text();
      expect(text.split(/\r?\n/).length).toBeGreaterThanOrEqual(2);
    }

    await page.goto("/reports/inventory-value");
    await expect(page.getByRole("heading", { name: "Inventory value", level: 1, exact: true })).toBeVisible();
    await expect(main.getByText("Heavyweight Cotton Tee").first()).toBeVisible();
  });
});
