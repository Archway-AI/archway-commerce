// ADMINPARITY4 Item 43 (P2): Settings > Webhooks — searchable DOM Event combobox (keyboard & pointer, no native OS popup),
// disabled Save with blank fields, URL validation error, create with More options, Send test (200 & 404 against local engine),
// edit, and staff permission gate.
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

test.describe("ADMINPARITY4 Item 43: Settings > Webhooks", () => {
  test("verifies searchable Event combobox, disabled Save on blanks, URL error, create/edit, Send test 200 and 404 on local engine, and staff gate", async ({ page }) => {
    const fx = loadFixture();
    const okUrl = "https://example.com/hooks/adminparity4-ok";
    const failUrl = "https://example.com/fail-404";

    await signIn(page, fx.keys.owner);
    const main = page.getByRole("main");
    await page.goto("/settings/notifications/webhooks");
    await expect(page.getByRole("heading", { name: "Webhooks", exact: true })).toBeVisible();

    // 1. Open Create webhook: Save/Create button is disabled while required fields are blank
    await main.getByRole("button", { name: "Create webhook" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Create webhook" });
    await expect(dialog).toBeVisible();
    const submitBtn = dialog.getByRole("button", { name: "Create webhook" });
    await expect(submitBtn).toBeDisabled();

    // 2. Event combobox: type-to-filter, DOM listbox visible, Escape closes listbox without closing dialog, keyboard Enter selects option
    const eventInput = dialog.getByRole("combobox", { name: "Event" });
    await eventInput.click();
    const listbox = dialog.getByRole("listbox", { name: "Webhook events" });
    await expect(listbox).toBeVisible();
    await eventInput.fill("products/update");
    await expect(listbox.getByRole("option", { name: /products\/update/ })).toBeVisible();

    // Capture Create webhook dialog with open searchable Event combobox at 1440 & 1280
    await shots(page, "item43-webhooks-event-combobox");

    await eventInput.press("Escape");
    await expect(listbox).toBeHidden();
    await expect(dialog).toBeVisible();

    await eventInput.click();
    await eventInput.fill("products/update");
    await eventInput.press("Enter");
    await expect(eventInput).toHaveValue("products/update");
    await expect(listbox).toBeHidden();
    // Still disabled because URL is blank
    await expect(submitBtn).toBeDisabled();

    // 3. Invalid URL enables Submit and surfaces inline URL error
    const urlInput = dialog.getByLabel("URL");
    await urlInput.fill("not a url");
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();
    await expect(dialog.getByText("Enter a URL that starts with https://")).toBeVisible();

    // 4. Valid URL + More options (name, include fields, filter) creates the webhook
    await urlInput.fill(okUrl);
    await dialog.getByRole("button", { name: "More options" }).click();
    await dialog.getByLabel("Name (optional)").fill("Catalog sync");
    await dialog.getByLabel("Fields to include (optional)").fill("id, title, status");
    await dialog.getByLabel("Filter (optional)").fill("status:active");
    await submitBtn.click();
    await expect(dialog).toBeHidden();
    await expect(main.getByText("Webhook created.")).toBeVisible();

    // Persists across reload
    await page.reload();
    const row = main.getByRole("row").filter({ hasText: okUrl }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText("products/update");
    await expect(row).toContainText("Catalog sync");

    // 5. Open detail page and run Send test notification -> 200 OK from local engine receiver
    await row.getByRole("link").first().click();
    await expect(page).toHaveURL(/\/settings\/notifications\/webhooks\?subscription=/);
    await expect(main.getByText("id, title, status")).toBeVisible();
    await expect(main.getByText("status:active")).toBeVisible();

    await main.getByRole("button", { name: "Send test notification" }).click();
    await expect(main.getByRole("status").filter({ hasText: /Test notification sent .* answered 200/i })).toBeVisible();
    await shots(page, "item43-webhooks-detail-sendtest");

    // 6. Edit webhook: blank URL disables Save; switching URL to /fail-404 yields a 404 test notification error
    await main.getByRole("button", { name: "Edit" }).click();
    const editDialog = page.getByRole("dialog", { name: "Edit webhook" });
    await expect(editDialog).toBeVisible();
    const saveBtn = editDialog.getByRole("button", { name: "Save" });
    await editDialog.getByLabel("URL").fill("");
    await expect(saveBtn).toBeDisabled();
    await editDialog.getByLabel("URL").fill(failUrl);
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(editDialog).toBeHidden();
    await expect(main.getByText("Webhook saved.")).toBeVisible();

    await main.getByRole("button", { name: "Send test notification" }).click();
    await expect(main.getByRole("alert").filter({ hasText: /answered 404/i })).toBeVisible();

    // 7. Staff permission gate: staff sees read-only notice and cannot create or test webhooks
    await signIn(page, fx.keys.staff);
    await page.goto("/settings/notifications/webhooks");
    await expect(main.getByText(/Only an owner can create/i)).toBeVisible();
    await expect(main.getByRole("button", { name: "Create webhook" })).toHaveCount(0);
  });
});
