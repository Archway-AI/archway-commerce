// ADMINPARITY4 Item 11 (P1): Orders > Abandoned checkouts
// Proves list, filters, detail for incomplete and recovered fixtures, payment recovery with visible feedback & deduplication,
// and screenshots at 1440x900 and 1280x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ENGINE, loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

const CONTROL = `http://127.0.0.1:${Number(new URL(ENGINE).port) + 100}`;
const WIDTHS = [[1440, 900], [1280, 900]] as const;

async function shots(page: Page, slug: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("ADMINPARITY4 Item 11: Orders > Abandoned checkouts", () => {
  test("lists incomplete and recovered fixtures, filters by status, shows detail, and recovers paid checkout with feedback", async ({ page, request }) => {
    const fx = loadFixture();
    const seedRes = await request.post(`${CONTROL}/abandoned-fixtures`);
    const seeded = (await seedRes.json()) as {
      tag: string;
      unpaid: { id: string; email: string };
      stuck: { id: string; email: string };
      recovered: { id: string; email: string; orderNumber: number };
    };
    expect(seedRes.status(), JSON.stringify(seeded)).toBe(200);

    await signIn(page, fx.keys.staff);
    await page.goto("/abandoned-checkouts");
    await expect(page.getByRole("heading", { name: "Orders", level: 1 })).toBeVisible();
    const tabs = page.getByRole("navigation", { name: "Orders pages" });
    await expect(tabs.getByRole("link", { name: "Abandoned checkouts" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("table").getByText(seeded.unpaid.email)).toBeVisible();
    await expect(page.getByRole("table").getByText(seeded.stuck.email)).toBeVisible();
    await expect(page.getByRole("table").getByText(seeded.recovered.email)).toBeVisible();
    await shots(page, "item11-abandoned-list");

    // Filter to Recovered tab: shows recovered fixture with linked order, hides unpaid
    await page.getByRole("link", { name: "Recovered", exact: true }).click();
    await expect(page).toHaveURL(/recovery_status=recovered/);
    await expect(page.getByRole("table").getByText(seeded.recovered.email)).toBeVisible();
    await expect(page.getByRole("table").getByText(`Order #${seeded.recovered.orderNumber}`)).toBeVisible();
    await expect(page.getByRole("table").getByText(seeded.unpaid.email)).toBeHidden();

    // Open recovered checkout detail
    await page.getByRole("link", { name: `#${seeded.recovered.id.slice(-8)}` }).click();
    await expect(page).toHaveURL(new RegExp(`/abandoned-checkouts/${seeded.recovered.id}$`));
    await expect(page.getByRole("main").getByText("Recovered after reminder email")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open order", exact: true })).toBeVisible();
    await shots(page, "item11-abandoned-detail-recovered");

    // Open unpaid incomplete checkout detail and try recovery -> visible conflict error (not paid)
    await page.goto(`/abandoned-checkouts/${seeded.unpaid.id}`);
    await expect(page.getByRole("main").getByText("Not recovered")).toBeVisible();
    await expect(page.getByRole("main").getByTestId("recover-checkout-btn")).toBeVisible();
    await page.getByRole("main").getByTestId("recover-checkout-btn").click();
    await expect(page.getByRole("main").getByTestId("recovery-feedback")).toBeVisible();
    await expect(page.getByRole("main").getByTestId("recovery-feedback")).toHaveAttribute("role", "alert");

    // Open paid-but-webhook-missed checkout detail -> recover creates order with visible success feedback
    await page.goto(`/abandoned-checkouts/${seeded.stuck.id}`);
    await expect(page.getByRole("main").getByText("Not recovered")).toBeVisible();
    await shots(page, "item11-abandoned-detail-incomplete");
    await page.getByRole("main").getByTestId("recover-checkout-btn").click();
    const feedback = page.getByRole("main").getByTestId("recovery-feedback");
    await expect(feedback).toBeVisible();
    await expect(feedback).toContainText(/Recovered paid session and created Order #\d+/);
    await expect(page.getByRole("link", { name: "Open order", exact: true })).toBeVisible();
    await shots(page, "item11-abandoned-detail-after-recover");

    // Reload: status persists as Recovered with no duplicate recovery button
    await page.reload();
    await expect(page.getByRole("main").getByText("Recovered from Stripe payment")).toBeVisible();
    await expect(page.getByRole("main").getByTestId("recover-checkout-btn")).toHaveCount(0);
  });
});
