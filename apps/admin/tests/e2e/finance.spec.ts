// The Finance screens on the real engine, with "Stripe" played by FakeFinance (scripts/e2e-engine.mjs seeds one paid payout holding a
// $45.00 charge and a $5.00 refund on order #1001, a scheduled payout, a pending charge on #1002, and a dispute on #1001 sent through the webhook).
import { expect, test } from "@playwright/test";
import { loadFixture, menuColumn, shoot, signIn } from "./helpers.ts";

function metric(main: import("@playwright/test").Locator, name: string) {
  return main.locator('[data-slot="metric-strip"] > div, [aria-label="Fee breakdown"] > div').filter({ hasText: new RegExp("^" + name) });
}

test.describe("Finance on real engine data", () => {
  test("summary: balance, next payout, recent payouts, period totals and open disputes", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/finance");
    await expect(page.getByRole("heading", { name: "Finance" })).toBeVisible();
    await expect(metric(main, "Available balance")).toContainText("$123.45");
    await expect(metric(main, "Pending balance")).toContainText("$23.97");
    await expect(metric(main, "Next payout")).toContainText("$123.45");
    await expect(metric(main, "Next payout")).toContainText("In transit");
    await expect(main.getByTestId("open-disputes")).toContainText("1");
    const recent = main.getByTestId("recent-payouts");
    await expect(recent.getByRole("row")).toHaveCount(3);
    await expect(recent).toContainText("$38.39");
    await expect(recent).toContainText("Paid");
    // Period totals for the default 30 days.
    await expect(metric(main, "Charges").getByRole("definition").first()).toHaveText("$70.00");
    await expect(metric(main, "Refunds")).toContainText("$5.00");
    await expect(metric(main, "Fees")).toContainText("$2.64");
    await expect(main.getByTestId("finance-stale")).toHaveCount(0);

    // A shorter period still holds the charge from five days ago; a custom range that misses everything shows none.
    await page.getByRole("link", { name: "Last 7 days" }).click();
    await expect(page).toHaveURL(/range=7d/);
    await expect(metric(main, "Charges").getByRole("definition").first()).toHaveText("$70.00");
    await page.goto("/finance?from=2020-01-01&to=2020-01-31");
    await expect(page.getByText("No payments in this period.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "From" })).toHaveValue("2020-01-01");

    // Finance opens its views as tabs.
    const nav = menuColumn(page);
    await expect(nav.getByRole("link", { name: "Finance", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Payouts", exact: true })).toBeVisible();
    await expect(main.getByRole("link", { name: "Payouts", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Transactions", exact: true })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Chargebacks and inquiries" })).toHaveCount(0);
    await shoot(page, "finance-summary", "/finance");
  });

  test("payouts: Pending first, a payout's total and breakdown, its transactions link to the order, tabs and search narrow them", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/finance/payouts");
    await expect(main.getByTestId("payout-title")).toHaveText("Pending balance transactions");
    await expect(main.getByRole("link", { name: "View pending transactions" })).toHaveAttribute("href", "/finance/transactions?payoutId=none");
    await expect(main.getByTestId("payout-total")).toHaveText("$23.97");
    await expect(main.getByRole("region", { name: "Payout detail" }).getByText("Balances may change as payments settle.", { exact: true })).toBeVisible();
    await expect(main.getByTestId("transactions-table")).toContainText("Order 1002");
    await expect(page.getByRole("link", { name: "View transactions" })).toHaveAttribute("href", "/finance/transactions");
    await expect(page.getByRole("link", { name: "Export", exact: true })).toHaveAttribute("href", /\/api\/admin\/finance\/payouts\/export\.csv/);

    // Select the paid payout from the list.
    const rows = main.getByTestId("payout-row");
    await expect(rows).toHaveCount(2);
    await expect(main.getByRole("columnheader", { name: "Fees", exact: true })).toBeVisible();
    await expect(rows.filter({ hasText: "$38.39" }).getByRole("cell").nth(5)).toHaveText("−$1.61");
    await rows.filter({ hasText: "$38.39" }).getByRole("link").click();
    await expect(page).toHaveURL(/\/finance\/payouts\/[^/?]+$/);
    await expect(main.getByTestId("payout-title")).toHaveText("Paid");
    await expect(main.getByTestId("payout-summary")).toContainText("$38.39");
    await expect(metric(main, "Charges").getByRole("definition").first()).toHaveText("$45.00");
    await expect(metric(main, "Refunds")).toContainText("$5.00");
    await main.getByText("More", { exact: true }).click();
    await expect(metric(main, "Charge fees")).toContainText("$1.61");
    await expect(metric(main, "Refund fees")).toContainText("$0.00");
    await expect(metric(main, "Adjustment fees")).toContainText("$0.00");
    await expect(metric(main, "Net").getByRole("definition").first()).toHaveText("$38.39");
    const payoutUrl = page.url();

    const table = main.getByTestId("transactions-table");
    await expect(table.getByRole("row")).toHaveCount(3); // header, charge, refund
    await expect(table).toContainText("Charge");
    await expect(table).toContainText("Refund");
    await expect(table).toContainText("$45.00");

    // Search narrows, a tab narrows (both transactions are older than a week's start only on some days, so use Today, which they never are).
    await page.getByLabel("Search transactions").fill("refund");
    await page.getByLabel("Search transactions").press("Enter");
    await expect(table.getByRole("row")).toHaveCount(2);
    await page.goto(payoutUrl);
    await main.getByText("More", { exact: true }).click();
    await page.getByRole("tab", { name: "Today" }).click();
    await expect(main.getByTestId("payout-empty")).toBeVisible();
    await page.goto(payoutUrl);

    // Export transactions is the engine's CSV through the proxy.
    const exportLink = page.getByRole("link", { name: "Export transactions" });
    const csv = await page.request.get((await exportLink.getAttribute("href"))!);
    expect(csv.status()).toBe(200);
    expect(csv.headers()["content-type"]).toContain("text/csv");
    expect(await csv.text()).toContain("1001");
    const list = await page.request.get("/api/admin/finance/payouts/export.csv");
    expect(list.status()).toBe(200);
    const listCsv = await list.text();
    expect(listCsv).toContain("Payout Date,Status");
    expect(listCsv).toContain("38.39");

    // Each transaction links to its order.
    await table.getByRole("link", { name: "Order 1001" }).first().click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    // Named exactly: once #1001 is fulfilled (adminfix1.spec does it) its fulfilment card has a heading "Fulfilled #1001-F1" too (as fe516fef did for fidelity).
    await expect(page.getByRole("heading", { name: "1001", exact: true })).toBeVisible();
    await shoot(page, "finance-payouts-pending", "/finance/payouts");
    await shoot(page, "finance-payout-detail", new URL(payoutUrl).pathname);
  });

  test("transactions: the list shows the seven columns and a type filter narrows it", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/finance/transactions");
    const table = main.getByTestId("index-transactions");
    for (const col of ["Date", "Type", "Order", "Payout date", "Charge", "Fee", "Net"]) await expect(table.getByRole("columnheader", { name: col, exact: true })).toBeVisible();
    await expect(table.getByRole("row")).toHaveCount(5); // header + 4
    await expect(table).toContainText("Chargeback");
    await expect(table.getByRole("link", { name: "Order 1002" })).toBeVisible();

    await page.goto("/finance/transactions?type=REFUND");
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table.getByRole("row").nth(1)).toContainText("Refund");
    await expect(table.getByRole("row").nth(1)).toContainText("Order 1001");
    await expect(main.getByTestId("filter-chips")).toContainText("Type: Refund");

    // Date range and payout filters.
    await page.goto("/finance/transactions?from=2020-01-01&to=2020-01-31");
    await expect(main.getByTestId("index-empty")).toBeVisible();
    await page.goto("/finance/payouts");
    await main.getByTestId("payout-row").filter({ hasText: "$38.39" }).getByRole("link").click();
    await expect(page).toHaveURL(/\/finance\/payouts\/\d+$/);
    const payoutId = new URL(page.url()).pathname.split("/").pop()!;
    await page.goto(`/finance/transactions?payoutId=${payoutId}`);
    await expect(table.getByRole("row")).toHaveCount(3);
    await shoot(page, "finance-transactions", "/finance/transactions");
  });

  test("chargebacks and inquiries: the list and the detail with its evidence date, order and Stripe link", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/finance/disputes");
    const table = main.getByTestId("index-disputes");
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table).toContainText("Needs response");
    await expect(table).toContainText("$45.00");
    await expect(table).toContainText("Fraudulent");
    await page.goto("/finance/disputes?status=WON");
    await expect(main.getByTestId("index-empty")).toBeVisible();
    await page.goto("/finance/disputes?status=NEEDS_RESPONSE");
    await table.getByRole("link", { name: "1001", exact: true }).click();

    await expect(main.getByTestId("dispute-amount")).toHaveText("$45.00");
    await expect(main.getByTestId("dispute-status")).toHaveText("Needs response");
    await expect(main.getByTestId("dispute-reason")).toHaveText("Fraudulent");
    await expect(main.getByTestId("dispute-due")).toContainText(/Due in [67] days/);
    const respond = page.getByRole("link", { name: "Respond in Stripe" }).first();
    await expect(respond).toHaveAttribute("href", new RegExp(`^https://dashboard\\.stripe\\.com/.*${fx.finance.disputeStripeId}`));
    await expect(respond).toHaveAttribute("target", "_blank");
    const detailPath = new URL(page.url()).pathname;
    await shoot(page, "finance-dispute-detail", detailPath);
    await page.goto(detailPath);
    await main.getByTestId("dispute-order").click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
    // The order shows its chargeback and links back to it.
    await expect(main.getByTestId("order-dispute")).toContainText("Needs response");
    await main.getByTestId("order-dispute").getByRole("link", { name: /View chargeback/ }).click();
    await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
    await shoot(page, "finance-disputes", "/finance/disputes");

    // The summary links here.
    await page.goto("/finance");
    await main.getByTestId("open-disputes").click();
    await expect(page).toHaveURL(/\/finance\/disputes\?status=NEEDS_RESPONSE/);
  });

  test("staff without the finance scope does not see Finance and is refused on every page", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.staff);
    const main = page.getByRole("main");
    await expect(page.getByRole("link", { name: "Finance", exact: true })).toHaveCount(0);
    for (const path of ["/finance", "/finance/payouts", "/finance/transactions", "/finance/disputes"]) {
      await page.goto(path);
      await expect(main.getByTestId("finance-forbidden")).toContainText("Finance access required");
    }
    await page.goto(`/orders/${fx.plainOrder.number}`);
    await expect(page.getByRole("heading", { name: `${fx.plainOrder.number}`, exact: true })).toBeVisible();
    await expect(main.getByTestId("order-dispute")).toHaveCount(0);
    // The CSV proxy passes the engine's refusal on.
    const csv = await page.request.get("/api/admin/finance/payouts/export.csv");
    expect(csv.status()).toBe(403);
    await shoot(page, "finance-forbidden", "/finance");
  });
});
