// Exercise General, Policies, Checkout and Customer accounts against the real engine.
// The run starts on a freshly seeded database (apps/admin/scripts/run-e2e.sh resets it): the saves change what the next run would find.
// Screenshots at 1440 and 390 px go to E2E_SHOTS_DIR as settings-<page>-<width>.png.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-u-e2e-fixture.json";
const SHOTS_DIR = process.env.E2E_SHOTS_DIR ?? "/tmp/commerce-set1-shots";
const owner = () => (JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as { keys: { owner: string } }).keys.owner;

async function signIn(page: Page) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff key").fill(owner());
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function shoot(page: Page, name: string, url: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(url, { waitUntil: "networkidle" });
    const badge = page.getByRole("button", { name: "Collapse issues badge" });
    if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** An owner's key is the approver, so its saves run at once and the page says so. */
const saved = (page: Page) => page.getByText("Saved", { exact: true });

test.describe("Settings pages", () => {
  // A page error includes a failed hydration (a list the server and the browser build differently), which the screenshots alone would not show.
  const pageErrors: string[] = [];
  test.beforeEach(async ({ page }) => {
    pageErrors.length = 0;
    page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
    await signIn(page);
  });
  test.afterEach(() => { expect(pageErrors).toEqual([]); });

  test("settings home links to the four pages", async ({ page }) => {
    await shoot(page, "settings-home", "/settings");
    const links: [string, string][] = [["General", "/settings/general"], ["Checkout", "/settings/checkout"], ["Customer accounts", "/settings/customer-accounts"], ["Policies", "/settings/policies"]];
    for (const [title, href] of links) {
      await expect(page.locator(`a[href="${href}"]`).filter({ hasText: title }).first()).toBeVisible();
    }
  });

  test("General: the save bar appears on a change, discard puts it back, a bad format is refused beside its field, a good save is answered", async ({ page }) => {
    await shoot(page, "settings-general", "/settings/general");
    await expect(page.getByRole("heading", { name: "General" })).toBeVisible();
    const bar = page.getByRole("region", { name: "Unsaved changes" });
    // Store contact details are a summary row that opens an editor; Done keeps the edit for the page's save bar.
    await page.getByRole("region", { name: "Store contact details" }).getByRole("button").first().click();
    const dialog = page.getByRole("dialog", { name: "Edit profile" });
    const name = dialog.getByLabel("Store name");
    const original = await name.inputValue();
    await expect(bar).toHaveCount(0);
    await name.fill(`${original} 2`);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(bar).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(page.getByRole("region", { name: "Store contact details" })).toContainText(original);
    await expect(bar).toHaveCount(0);

    // Markets holds currency formats and Notifications holds sender details.
    await page.goto("/markets");
    await page.getByRole("main").getByLabel("HTML without currency").fill("no placeholder here");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("#shop-moneyFormat-error")).toContainText(/amount placeholder/i);
    await expect(page.locator("#shop-moneyWithCurrencyFormat-error")).toHaveCount(0);
    await page.getByRole("button", { name: "Discard" }).click();

    const main = page.getByRole("main");
    await page.goto("/settings/notifications");
    await main.getByRole("textbox", { name: "Sender email" }).fill("not an address");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main.getByRole("textbox", { name: "Sender email" })).toHaveAccessibleDescription("Expected a sender email address");
    // Restore the shared sender so Email delivery can send its test message.
    await main.getByLabel("Sender name").fill("Archway Goods");
    await main.getByRole("textbox", { name: "Sender email" }).fill("orders@archwaygoods.example");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(main.getByRole("textbox", { name: "Sender email" })).toHaveValue("orders@archwaygoods.example");
    await expect(main.getByLabel("Sender name")).toHaveValue("Archway Goods");

    await page.goto("/settings/general");
    await main.getByLabel("Prefix").fill("AW-");
    await expect(main.getByText(/AW-1001, AW-1002, AW-1003/)).toBeVisible();
    await main.getByRole("region", { name: "Store contact details" }).getByRole("button").first().click();
    await page.getByRole("dialog", { name: "Edit profile" }).getByLabel("Store email").fill("hello@example.com");
    await page.getByRole("dialog", { name: "Edit profile" }).getByRole("button", { name: "Done" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await expect(bar).toHaveCount(0);
    await page.reload();
    await expect(main.getByLabel("Prefix")).toHaveValue("AW-");
    await expect(main.getByRole("region", { name: "Store contact details" })).toContainText("hello@example.com");
  });

  test("Policies: every policy has a text box, and a save is answered", async ({ page }) => {
    await shoot(page, "settings-policies", "/settings/policies");
    // Each written policy links to its dedicated routed editor where Save commits and publishes directly.
    const row = (title: string) => page.getByRole("list", { name: "Written policies" }).getByRole("link", { name: new RegExp(`^${title}`) });
    const main = page.getByRole("main");
    for (const title of ["Return and refund policy", "Privacy policy", "Terms of service", "Shipping policy", "Contact information", "Legal notice", "Purchase options cancellation policy", "Terms of sale"]) {
      await expect(row(title)).toBeVisible();
      await row(title).click();
      await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
      await expect(main.getByLabel(`${title} text`)).toBeVisible();
      await main.getByRole("link", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL(/\/settings\/policies$/);
    }
    const edit = async (text: string) => {
      await row("Return and refund policy").click();
      await expect(page.getByRole("heading", { name: "Return and refund policy", level: 1 })).toBeVisible();
      await main.getByRole("button", { name: "Show HTML" }).click();
      const refund = main.getByRole("textbox", { name: "Return and refund policy text HTML" });
      if (text === "") {
        await refund.click();
        await refund.press("ControlOrMeta+a");
        await refund.press("Backspace");
      } else {
        await refund.fill(text);
      }
      await expect(refund).toHaveValue(text);
      await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save", exact: true }).click();
      await expect(saved(page)).toBeVisible();
      await page.reload();
      await main.getByRole("button", { name: "Show HTML" }).click();
      await expect(refund).toHaveValue(text);
      await main.getByRole("link", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL(/\/settings\/policies$/);
    };
    await edit("<p>Returns within 30 days.</p>");
    await expect(row("Return and refund policy")).toContainText("Published");
    await edit("");
    await expect(row("Return and refund policy")).toContainText("No policy set");
  });

  test("Checkout: phone number is a choice, order processing lives on General, and each save is answered", async ({ page }) => {
    await shoot(page, "settings-checkout", "/settings/checkout");
    await expect(page.getByRole("heading", { name: "Checkout", exact: true })).toBeVisible();
    const main = page.getByRole("main");
    const phone = main.getByLabel("Shipping address phone number");
    await expect(phone).toHaveValue("DONT_INCLUDE");
    await phone.selectOption("REQUIRED");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(main.getByLabel("Shipping address phone number")).toHaveValue("REQUIRED");

    await page.goto("/settings/general");
    await main.getByLabel("Automatically fulfill the order's line items").check();
    await main.getByLabel(/Automatically archive the order/).check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(main.getByLabel("Automatically fulfill the order's line items")).toBeChecked();
    await expect(main.getByLabel(/Automatically archive the order/)).toBeChecked();
  });

  test("Customer accounts: sign-in links, requiring sign-in at checkout, the sign-in method and the connected storefronts", async ({ page }) => {
    await shoot(page, "settings-customer-accounts", "/settings/customer-accounts");
    await expect(page.getByRole("heading", { name: "Customer accounts" }).first()).toBeVisible();
    const main = page.getByRole("main");
    await expect(main.getByRole("switch", { name: "Show sign-in links" })).toBeChecked();
    await expect(main.getByText(/one-time code sent to their email/)).toBeVisible();
    // "Require customers to sign in" is a Checkout checkbox; the engine keeps it as the REQUIRED account mode, which this page then explains.
    await page.goto("/settings/checkout");
    const require = main.getByLabel("Require customers to sign in to their account before checkout");
    await expect(require).not.toBeChecked();
    await require.check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(main.getByLabel("Require customers to sign in to their account before checkout")).toBeChecked();
    await page.goto("/settings/customer-accounts");
    await expect(main.getByRole("switch", { name: "Show sign-in links" })).toBeChecked();
    await expect(main.getByText(/Customers must sign in to check out/)).toBeVisible();
  });

  test("a staff key's save needs an owner: the page says so in plain words and the setting is not changed", async ({ page }) => {
    const staff = (JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as { keys: { staff: string } }).keys.staff;
    await page.context().clearCookies();
    await page.goto("/sign-in");
    await page.getByLabel("Staff key").fill(staff);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.goto("/settings/customer-accounts");
    await expect(page.getByRole("switch", { name: "Show sign-in links" })).toBeChecked();
    await page.getByRole("switch", { name: "Show sign-in links" }).uncheck();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alertdialog", { name: "Turn off sign-in links?" }).getByRole("button", { name: "Turn off" }).click();
    await expect(page.getByText("Needs approval from an owner", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "View the approval request" })).toBeVisible();
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, "settings-needs-approval-1440.png") });
    await page.reload();
    await expect(page.getByRole("switch", { name: "Show sign-in links" })).toBeChecked();
  });

  test("an agent key cannot open a settings page", async ({ page }) => {
    const agent = (JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as { keys: { agent: string } }).keys.agent;
    await page.context().clearCookies();
    await page.goto("/sign-in");
    await page.getByLabel("Staff key").fill(agent);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.goto("/settings/checkout");
    await expect(page.getByText(/Agent credentials cannot open store settings/)).toBeVisible();
  });
});
