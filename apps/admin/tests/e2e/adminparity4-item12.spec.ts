// ADMINPARITY4 Item 12 (P1): Growth and Markets
// Proves Markets management UI (list, filters, create/edit/delete with country/currency assignment and checkout/delivery impact)
// and Marketing overview (KPIs, channel & discount attribution, automations, date range switching) at 1440x900 and 1280x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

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

test.describe("ADMINPARITY4 Item 12: Growth and Markets", () => {
  test("Markets: lists, filters, creates a foreign-currency market with checkout & delivery impact, edits, reloads, and deletes", async ({ page }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 6);
    const marketName = `Europe ${tag}`;

    await signIn(page, fx.keys.owner);
    await page.goto("/markets");
    await expect(page.getByRole("heading", { name: "Markets", exact: true })).toBeVisible();
    await expect(page.getByTestId("markets-summary")).toBeVisible();

    // Create a new market (EUR, FR + DE, manual rate 0.92, tax-inclusive)
    await page.getByTestId("create-market-btn").click();
    const dialog = page.getByRole("dialog", { name: "Create market" });
    await expect(dialog).toBeVisible();

    await dialog.getByLabel("Market name").fill(marketName);
    await dialog.getByLabel(/France \(FR\)/).check();
    await dialog.getByLabel(/Germany \(DE\)/).check();
    await dialog.getByLabel("Checkout currency").selectOption("EUR");
    await dialog.getByLabel(/Exchange rate/).fill("0.92");
    await dialog.getByLabel("Tax pricing strategy").selectOption("INCLUDES_TAXES_IN_PRICE");
    await dialog.getByLabel("Price rounding").selectOption("ends_99");

    // Checkout & delivery impact preview updates live before saving
    await expect(dialog.getByTestId("market-impact-preview")).toContainText("EUR");
    await expect(dialog.getByTestId("market-impact-preview")).toContainText("taxes are included in item prices");
    await expect(dialog.getByTestId("market-impact-preview")).toContainText(/Delivery:/);
    await shots(page, "item12-markets-create-dialog");

    await dialog.getByTestId("save-market-btn").click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("markets-banner")).toContainText(`Created market ${marketName}`);

    // Verify persistence after reload + filter by search & currency
    await page.reload();
    const table = page.getByTestId("markets-table");
    await expect(table).toContainText(marketName);
    await expect(table).toContainText("France (FR)");
    await expect(table).toContainText("EUR");
    await expect(table).toContainText("Tax-inclusive prices");
    await shots(page, "item12-markets-list");

    await page.getByLabel("Filter by currency").selectOption("EUR");
    await expect(table).toContainText(marketName);
    await page.getByLabel("Search markets").fill("Germany");
    await expect(table).toContainText(marketName);
    await page.getByLabel("Search markets").fill("");
    await page.getByLabel("Filter by currency").selectOption("all");

    // Edit market to Draft and add Spain (ES)
    await page.getByRole("button", { name: `Edit ${marketName}` }).click();
    const editDialog = page.getByRole("dialog", { name: `Edit market: ${marketName}` });
    await expect(editDialog).toBeVisible();
    await editDialog.getByLabel(/Spain \(ES\)/).check();
    await editDialog.getByLabel("Status").selectOption("DRAFT");
    await editDialog.getByTestId("save-market-btn").click();
    await expect(editDialog).toBeHidden();
    await expect(table).toContainText("Spain (ES)");
    await expect(table).toContainText("Draft");

    // Filter by Draft
    await page.getByLabel("Filter by status").selectOption("DRAFT");
    await expect(table).toContainText(marketName);
    await page.getByLabel("Filter by status").selectOption("all");

    // Delete the synthetic market cleanly
    await page.getByRole("button", { name: `Delete ${marketName}` }).click();
    const deleteDialog = page.getByRole("dialog", { name: `Delete ${marketName}?` });
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByTestId("confirm-delete-market-btn").click();
    await expect(deleteDialog).toBeHidden();
    await expect(page.getByTestId("markets-banner")).toContainText(`Deleted market ${marketName}`);
  });

  test("Marketing: shows KPIs, channel and discount attribution, automations, and date presets", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.staff);
    await page.goto("/marketing");
    const main = page.locator("#admin-main");
    await expect(page.getByRole("heading", { name: "Marketing", exact: true })).toBeVisible();
    await expect(main.getByTestId("marketing-kpis")).toHaveCount(1);
    await expect(main.getByTestId("marketing-kpis")).toBeVisible();
    await expect(page.getByTestId("marketing-channels")).toBeVisible();
    await expect(page.getByTestId("marketing-campaigns")).toBeVisible();
    await expect(page.getByTestId("marketing-automations")).toBeVisible();
    await expect(page.getByRole("link", { name: "Review checkouts" })).toHaveAttribute("href", "/abandoned-checkouts");
    await expect(page.getByRole("link", { name: "Open segments" })).toHaveAttribute("href", "/segments");
    await shots(page, "item12-marketing-overview");

    // Switch reporting preset to 7d
    // Wait for the 7-day page to replace the old one: the link is current, and the shell's main holds one KPI grid.
    await main.getByRole("link", { name: "Last 7 days" }).click();
    await expect(page).toHaveURL(/preset=7d/);
    await expect(main.getByRole("link", { name: "Last 7 days" })).toHaveAttribute("aria-current", "page");
    await expect(main.getByTestId("marketing-kpis")).toHaveCount(1);
    await expect(main.getByTestId("marketing-kpis")).toBeVisible();
  });
});
