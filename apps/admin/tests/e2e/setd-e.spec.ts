// Users and permissions, Billing, Plan, Payouts, Partner billing, Approvals and the Archway Commerce pages.
// One save round trip on an Archway page with a plain setting (Hosting and URLs, Checkout URL), the add-user modal with its one-time key,
// and structure checks elsewhere. Nothing here types a real secret. Each test restores what it changed, so the file passes when run again.
import { expect, test, type Page } from "@playwright/test";
import { chooseOption, menuColumn, loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/ });

test.describe("Users, billing, approvals and Archway Commerce", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("Hosting and URLs: Discard restores a value, Save keeps it after a reload", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/settings/archway/hosting");
    const field = () => page.getByLabel("Checkout URL", { exact: true });
    await expect(field()).toBeVisible();
    const original = await field().inputValue();
    const a = "https://checkout-a.setd-e.example";
    const next = original === a ? "https://checkout-b.setd-e.example" : a;

    await field().fill(next);
    await expect(bar(page)).toBeVisible();
    await bar(page).getByRole("button", { name: "Discard" }).click();
    await expect(field()).toHaveValue(original);
    await expect(bar(page)).toHaveCount(0);

    await field().fill(next);
    await bar(page).getByRole("button", { name: "Save" }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(field()).toHaveValue(next);

    // Put the store back as it was.
    await field().fill(original);
    await bar(page).getByRole("button", { name: "Save" }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(field()).toHaveValue(original);
  });

  test("Archway Commerce pages: section cards, one save bar, real agentic and backup controls", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/settings/archway/hosting");
    await expect(page.getByRole("main").getByRole("heading", { level: 3 })).toHaveText(["Deployment health", "Addresses", "Headless storefront revalidation"]);
    await page.getByLabel("Checkout URL", { exact: true }).fill("https://checkout-x.setd-e.example");
    await expect(bar(page)).toHaveCount(1);
    await bar(page).getByRole("button", { name: "Discard" }).click();
    await expect(bar(page)).toHaveCount(0);
    // No per-card Save button: the secret fields only offer Add or Replace.
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    for (const [id, section] of [["agentic", "Test payment vault"], ["data", "Snapshot history"]] as const) {
      await page.goto(`/settings/archway/${id}`);
      await expect(page.getByText("Not available yet", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("region", { name: section })).toBeVisible();
      await expect(page.locator("main ul.list-disc, #admin-main ul.list-disc")).toHaveCount(0);
    }
    await page.goto("/settings/archway/data");
    await expect(page.getByRole("button", { name: "Run backup now" })).toBeVisible();
    await page.goto("/settings/archway/agentic");
    await expect(page.getByRole("form", { name: "Register an agent platform" })).toBeVisible();

    await page.goto("/settings/archway/email");
    await expect(page.getByRole("link", { name: "Notifications", exact: true }).last()).toHaveAttribute("href", "/settings/notifications");
  });

  test("Old Organization address leads to General", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/settings/organization");
    await expect(page).toHaveURL(/\/settings\/general$/);
    await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
  });

  for (const [url, heading] of [
    ["/settings/plan", "Plan"], ["/settings/billing", "Billing"], ["/settings/payouts", "Payouts"], ["/settings/partner-billing", "Partner billing"],
  ] as const) {
    test(`${heading}: real figures, no placeholder and no payment control`, async ({ page }) => {
      await signIn(page, loadFixture().keys.owner);
      await page.goto(url);
      await expect(page.getByRole("heading", { name: heading === "Payouts" ? heading : "Plan and billing", level: 1 })).toBeVisible();
      await expect(page.getByText("Not available yet", { exact: true })).toHaveCount(0);
      if (heading !== "Payouts") await expect(page.getByRole("tab", { name: heading === "Partner billing" ? "Partner charges" : heading, selected: true })).toBeVisible();
      const card = page.getByRole("main").locator("section[aria-label]").first();
      await expect(card).toBeVisible();
      await expect(card.locator("button, input, select, textarea, form")).toHaveCount(0);
    });
  }

  test("Users and permissions: tabs, columns, and the add-user modal shows the key once", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/keys");
    await expect(page.getByRole("heading", { name: "People and access", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab")).toHaveText(["People", "Agent keys", "All", "Active", "Agents"]);
    await page.getByRole("tab", { name: "All", exact: true }).click();
    await expect(page.getByRole("columnheader")).toHaveText(["User", "Status", "Role", "Actions"]);
    await expect(page.getByTestId("key-row").filter({ hasText: "Olive Owner" })).toContainText("Owner");
    // The signed-in owner cannot revoke themselves, and the old always-open mint card and signed-in card are gone.
    await expect(page.getByRole("button", { name: "More actions for Olive Owner" })).toHaveCount(0);
    await expect(page.getByText("You are signed in as")).toHaveCount(0);
    await expect(page.getByText("Mint a key")).toHaveCount(0);

    await page.getByRole("tab", { name: "Agents" }).click();
    await expect(page.getByTestId("key-row").filter({ hasText: "Olive Owner" })).toHaveCount(0);
    await page.getByRole("tab", { name: "All" }).click();

    // Cancel closes the modal without adding anything.
    await page.getByRole("button", { name: "Add API key" }).click();
    let dialog = page.getByRole("dialog", { name: "Add API or agent key" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);

    const name = `Settings E ${Date.now()}`;
    await page.getByRole("button", { name: "Add API key" }).click();
    dialog = page.getByRole("dialog", { name: "Add API or agent key" });
    await chooseOption(page, dialog.getByLabel("Type", { exact: true }), "Person");
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByRole("button", { name: "Add user", exact: true }).click();
    const key = dialog.getByTestId("minted-key");
    await expect(key).toHaveText(/^cmk_[A-Za-z0-9_-]{43}$/);
    const secret = (await key.textContent())!;

    // The modal cannot be dismissed by accident while the key is on screen.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "I have copied it" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate((s) => document.documentElement.innerHTML.includes(s), secret)).toBe(false);
    await page.reload();
    await page.getByRole("tab", { name: "All", exact: true }).click();
    expect(await page.evaluate((s) => document.documentElement.innerHTML.includes(s), secret)).toBe(false);

    // Revoke it from the row's "..." menu, after a confirmation.
    const row = page.getByTestId("key-row").filter({ hasText: name });
    await expect(row).toContainText("Active");
    await expect(row).toContainText("Staff");
    await row.getByRole("button", { name: `More actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Revoke" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: `Revoked "${name}"` })).toBeVisible();
    await expect(row).toContainText("Revoked");
    await expect(row.getByRole("button", { name: /More actions/ })).toHaveCount(0);
  });

  test("Approvals: the list sits in the settings frame with plain status words", async ({ page }) => {
    await signIn(page, loadFixture().keys.owner);
    await page.goto("/approvals");
    await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
    await expect(menuColumn(page).getByRole("link", { name: /^Approvals/ })).toBeVisible();
    await expect(page.getByRole("link", { name: "View" }).first()).toBeVisible();
    await expect(page.getByText(/^(pending|approved|rejected|executed|failed|expired)$/)).toHaveCount(0);
  });

  test("a staff key sees no owner-only page, and an agent key is turned away", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.staff);
    await page.goto("/settings/general");
    const menu = page.getByRole("navigation", { name: "Settings", exact: true });
    await expect(menu.getByRole("link", { name: "General" })).toBeVisible();
    for (const label of ["Organization", "Users and permissions", "People and access", "Plan and billing", "Payouts", "Partner billing"]) {
      await expect(menu.getByRole("link", { name: label, exact: true })).toHaveCount(0);
    }
    for (const url of ["/keys", "/settings/plan", "/settings/billing", "/settings/payouts", "/settings/partner-billing"]) {
      await page.goto(url);
      await expect(page.getByRole("alert").filter({ hasText: "Owner access required" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add API key" })).toHaveCount(0);
    }

    await signIn(page, fx.keys.agent);
    for (const url of ["/keys", "/settings/organization", "/settings/archway/hosting"]) {
      await page.goto(url);
      await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot open store settings" })).toBeVisible();
    }
  });
});
