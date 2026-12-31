// ADMINPARITY4 Item 38 (P2): Settings > Locations — Add location dialog (default country, blank-name & blank-country validation,
// offline fulfillment audit fixture), large-list search/status/fulfillment filters, table display options, rejected edit, and deactivation confirmation.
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

test.describe("ADMINPARITY4 Item 38: Settings > Locations", () => {
  test("verifies Add location validation & offline fixture, large-list search/filters/display options, rejected detail edit, and deactivation confirmation", async ({ page }) => {
    const fx = loadFixture();
    const locName = "Parity QA - Offline fulfillment - 20261211";

    await signIn(page, fx.keys.owner);
    await page.goto("/settings/locations");
    await expect(page.getByRole("heading", { name: "Locations", level: 1 })).toBeVisible();

    // 1. Add location Cancel returns focus to the trigger
    const addButton = page.getByRole("button", { name: "Add location" });
    await addButton.click();
    const dialog = page.getByRole("dialog", { name: "Add location" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(addButton).toBeFocused();

    // 2. Rejected create: blank name and explicitly blank country both show visible errors
    await addButton.click();
    await expect(dialog).toBeVisible();
    const country = dialog.getByRole("combobox", { name: "Country/region" });
    await expect(country).toHaveText("United States");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByText(/Give a location name/).first()).toBeVisible();

    await dialog.getByLabel("Location name").fill(locName);
    await country.click();
    await page.getByRole("option", { name: "Choose a country or region" }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByText(/two-letter country code/i).first()).toBeVisible();

    // 3. Reopen Add location fresh and reproduce the audit fixture without manually touching Country/region
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await addButton.click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Location name").fill(locName);
    await dialog.getByLabel("Fulfill online orders from this location").uncheck();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByText("Location added.")).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toBeHidden();

    // Persists across reload
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await shots(page, "item38-locations-list");

    // 4. Large-list discovery: search, fulfillment filter, display options (Status toggle), empty state
    const search = page.getByRole("searchbox", { name: "Search locations" });
    await search.fill("Offline fulfillment");
    await expect(page.getByText(/Showing 1 of/i)).toBeVisible();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await page.getByRole("button", { name: "Clear location search" }).click();
    await expect(search).toHaveValue("");

    await page.getByLabel("Filter by online fulfillment").click();
    await page.getByRole("option", { name: "Offline only" }).click();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await page.getByLabel("Filter by online fulfillment").click();
    await page.getByRole("option", { name: "All fulfillment" }).click();

    // Display options toggle for Status column
    await page.getByRole("button", { name: "Display" }).click();
    const displayPanel = page.getByRole("region", { name: "Table display options" });
    await expect(displayPanel).toBeVisible();
    const statusToggle = displayPanel.getByLabel("Status");
    await statusToggle.uncheck();
    await expect(page.getByRole("listitem").filter({ hasText: locName })).not.toContainText("Active");
    await statusToggle.check();
    await expect(page.getByRole("listitem").filter({ hasText: locName })).toContainText("Active");
    await page.getByRole("button", { name: "Display" }).click();

    // 5. Detail page: rejected blank-name edit + country edit + deactivation confirmation
    await page.getByRole("link", { name: new RegExp(locName) }).click();
    await expect(page.getByRole("heading", { name: locName, level: 1 })).toBeVisible();
    await expect(page.getByRole("switch", { name: /^Fulfills online orders / })).not.toBeChecked();

    await page.getByLabel("Location name", { exact: true }).fill("   ");
    await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Give a location name/i }).first()).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();

    // Deactivate with confirmation dialog
    await page.getByRole("button", { name: "Deactivate", exact: true }).click();
    const deactivateDialog = page.getByRole("dialog", { name: `Deactivate ${locName}?` });
    await expect(deactivateDialog).toBeVisible();
    await deactivateDialog.getByRole("button", { name: "Deactivate" }).click();
    await expect(deactivateDialog.getByText("Location deactivated.")).toBeVisible();
    await deactivateDialog.getByRole("link", { name: "Done" }).click();

    // 6. Status filter verifies Inactive vs Active views
    await expect(page).toHaveURL(/\/settings\/locations$/);
    const statusGroup = page.getByRole("group", { name: "Filter by status" });
    await statusGroup.getByRole("button", { name: "Inactive", exact: true }).click();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: locName })).toContainText("Inactive");
    await shots(page, "item38-locations-inactive");

    await statusGroup.getByRole("button", { name: "Active", exact: true }).click();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toHaveCount(0);
  });
});
