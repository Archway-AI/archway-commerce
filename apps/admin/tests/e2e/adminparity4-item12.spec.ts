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

    await dialog.getByLabel("Search countries").fill("France");
    await expect(dialog.getByText("France (FR)")).toBeVisible();
    await expect(dialog.getByText("Germany (DE)")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.getByTestId("create-market-btn").click();
    await expect(dialog.getByLabel("Search countries")).toHaveValue("");
    await dialog.getByLabel("Market name").fill(marketName);
    await dialog.getByLabel(/France \(FR\)/).check();
    await dialog.getByLabel(/Germany \(DE\)/).check();
    await dialog.getByLabel("Checkout currency").click();
    await page.getByRole("option", { name: "EUR — Euro", exact: true }).click();
    await dialog.getByLabel(/Exchange rate/).fill("0.92");
    await dialog.getByLabel("Tax pricing strategy").click();
    await page.getByRole("option", { name: "Prices include tax", exact: true }).click();
    await dialog.getByLabel("Rounding").click();
    await page.getByRole("option", { name: "End in .99", exact: true }).click();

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
    await expect(table.getByRole("cell", { name: "DE, FR", exact: true })).toBeVisible();
    await expect(table).toContainText("EUR");
    await expect(table).toContainText("Prices include tax");
    await shots(page, "item12-markets-list");

    await page.getByLabel("Filter by currency").click();
    await page.getByRole("option", { name: "EUR", exact: true }).click();
    await expect(table).toContainText(marketName);
    await page.getByLabel("Search markets").fill("Germany");
    await expect(table).toContainText(marketName);
    await page.getByLabel("Search markets").fill("");
    await page.getByLabel("Filter by currency").click();
    await page.getByRole("option", { name: "All currencies", exact: true }).click();

    // Edit market to Draft and add Spain (ES)
    await page.getByRole("button", { name: `Edit ${marketName}` }).click();
    await expect(page).toHaveURL(/view=edit/);
    const edit = page.locator("#market-form");
    await expect(edit.getByLabel("Market name")).toHaveValue(marketName);
    await expect(edit.getByRole("checkbox", { name: "Spain (ES)" })).toBeVisible();
    await edit.getByRole("checkbox", { name: "Spain (ES)" }).check();
    await edit.getByLabel("Status", { exact: true }).click();
    await page.getByRole("option", { name: "Draft (hidden from shoppers)" }).click();
    await page.getByTestId("save-bar").getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("markets-banner")).toContainText(`Saved changes to ${marketName}`);
    await page.goto("/markets");
    await expect(edit).toBeHidden();
    await expect(table.getByRole("cell", { name: "DE, ES, FR", exact: true })).toBeVisible();
    await expect(table).toContainText("Draft");

    // Filter by Draft
    await page.getByLabel("Filter by status").click();
    await page.getByRole("option", { name: "Draft", exact: true }).click();
    await expect(table).toContainText(marketName);
    await page.getByLabel("Filter by status").click();
    await page.getByRole("option", { name: "All statuses", exact: true }).click();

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
    await expect(main.getByTestId("marketing-channels").filter({ visible: true })).toBeVisible();
    await expect(main.getByTestId("marketing-campaigns").filter({ visible: true })).toBeVisible();
    await expect(main.getByTestId("marketing-automations").filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Review checkouts" })).toHaveAttribute("href", "/abandoned-checkouts");
    await expect(page.getByRole("link", { name: "Open groups" })).toHaveAttribute("href", "/segments");
    await shots(page, "item12-marketing-overview");

    // Switch reporting preset to 7d
    // Wait for the 7-day page to replace the old one: the period button reflects the choice, and the shell's main holds one KPI grid.
    await page.getByRole("button", { name: "Last 30 days" }).click();
    await page.getByRole("menuitem", { name: "Last 7 days" }).click();
    await expect(page).toHaveURL(/preset=7d/);
    await expect(page.getByRole("button", { name: "Last 7 days", exact: true })).toBeVisible();
    await expect(main.getByTestId("marketing-kpis")).toHaveCount(1);
    await expect(main.getByTestId("marketing-kpis")).toBeVisible();
  });
});
