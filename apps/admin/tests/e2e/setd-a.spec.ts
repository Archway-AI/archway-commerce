// Checkout and Customer accounts share one sign-in setting. Run these tests in order and restore the original values.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const titles = (page: Page) => page.getByRole("main").locator("section[aria-label] > div h2");
/** Only disabling sign-in links requires confirmation. */
const confirmTurnOff = (page: Page) => page.getByRole("alertdialog", { name: "Turn off sign-in links?" }).getByRole("button", { name: "Turn off" }).click();

test.describe.configure({ mode: "serial" });

test.describe("Payments, Checkout, Customer accounts", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("Payments lists Stripe, manual methods and capture settings without exposing keys", async ({ page }) => {
    await page.goto("/settings/payments");
    await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();
    await expect(titles(page)).toHaveText([
      "Stripe",
      "Payment reconciliation",
      "Direct PayPal",
      "Manual payment methods",
      "Payment configuration",
      "Provider capabilities",
      "Smart payment routing rules",
      "Acceptance telemetry",
    ]);
    const main = page.getByRole("main");
    const stripe = main.getByRole("region", { name: "Stripe", exact: true });
    await expect(stripe.getByText("Accepting payments", { exact: true })).toBeVisible();
    await expect(stripe.getByText("Test mode", { exact: true })).toBeVisible();
    await expect(stripe.getByRole("link", { name: "Manage payment provider credentials" })).toHaveAttribute("href", "/settings/archway/payment-provider");
    await expect(stripe.getByRole("link", { name: /^Payouts The payout/ })).toHaveAttribute("href", "/settings/archway/payment-provider");
    await expect(main.getByText("Mark draft orders as paid")).toBeVisible();
    await expect(main.getByText("Payment capture method")).toBeVisible();
    const capture = main.getByLabel("Payment capture method");
    await expect(capture).toHaveValue("automatic");
    await expect(capture.locator("option:checked")).toHaveText("Automatically at checkout");
    await expect(main.getByRole("radio")).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    await stripe.getByRole("button", { name: /Payment methods/ }).click();
    const dialog = page.getByRole("dialog", { name: "Payment methods" });
    await expect(dialog.getByText("Cards and wallets through Stripe")).toBeVisible();
    await expect(dialog.getByText("Apple Pay", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Gift cards", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Manual payments", { exact: true })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(dialog).toHaveCount(0);

    const html = await page.content();
    expect(html).not.toMatch(/sk_test_[0-9a-f]{8}/);
    expect(html).not.toMatch(/whsec_[0-9a-f]{8}/);
  });

  test("Checkout lists design through cart settings and leaves Order processing on General", async ({ page }) => {
    await page.goto("/settings/checkout");
    await expect(page.getByRole("heading", { name: "Checkout", level: 1 })).toBeVisible();
    await expect(titles(page)).toHaveText(["Checkout design", "Customer contact method", "Customer information", "Marketing opt-in", "Order actions", "Tipping", "Cart"]);
    await expect(page.getByText("Order processing")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Customize", exact: true })).toHaveAttribute("href", "/settings/checkout/theme");
    await expect(page.getByLabel("Preselect email marketing in these countries")).toBeVisible();
    await expect(page.getByLabel("Email checkbox label")).toBeVisible();
  });

  test("Checkout: shipping phone select; Discard restores; Save keeps it after reload", async ({ page }) => {
    await page.goto("/settings/checkout");
    const phone = page.getByLabel("Shipping address phone number");
    const before = await phone.inputValue();
    const next = before === "REQUIRED" ? "DONT_INCLUDE" : "REQUIRED";
    await expect(bar(page)).toHaveCount(0);
    await phone.selectOption(next);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(phone).toHaveValue(before);
    await expect(bar(page)).toHaveCount(0);
    await phone.selectOption(next);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Shipping address phone number")).toHaveValue(next);
    // Put it back.
    await page.getByLabel("Shipping address phone number").selectOption(before);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Shipping address phone number")).toHaveValue(before);
  });

  test("Checkout: the sign-in checkbox writes the customer accounts setting; Customer accounts shows it", async ({ page }) => {
    await page.goto("/settings/checkout");
    const box = page.getByLabel("Require customers to sign in to their account before checkout");
    const before = await box.isChecked();
    await box.setChecked(!before);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    expect(await box.isChecked()).toBe(before);
    await expect(bar(page)).toHaveCount(0);
    await box.setChecked(!before);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByLabel("Require customers to sign in to their account before checkout").isChecked()).toBe(!before);

    await page.goto("/settings/customer-accounts");
    if (!before) {
      await expect(page.getByRole("switch", { name: "Show sign-in links" })).toBeChecked();
      await expect(page.getByText(/Customers must sign in to check out/)).toBeVisible();
    } else {
      await expect(page.getByText(/Customers must sign in to check out/)).toHaveCount(0);
    }

    await page.goto("/settings/checkout");
    await page.getByLabel("Require customers to sign in to their account before checkout").setChecked(before);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByLabel("Require customers to sign in to their account before checkout").isChecked()).toBe(before);
  });

  test("Customer accounts: sections in order; the sign-in links toggle round trip", async ({ page }) => {
    await page.goto("/settings/customer-accounts");
    await expect(page.getByRole("heading", { name: "Customer accounts", level: 1 })).toBeVisible();
    await expect(titles(page)).toHaveText(["Sign-in links", "Customer accounts", "Storefront connections"]);
    await expect(page.getByRole("radio")).toHaveCount(0);
    await expect(page.getByText(/one-time code sent to their email/)).toBeVisible();
    await expect(page.getByText("Show sign-in links in the header of online store and at checkout")).toBeVisible();

    const toggle = page.getByRole("switch", { name: "Show sign-in links" });
    const before = await toggle.isChecked();
    await toggle.setChecked(!before);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    expect(await toggle.isChecked()).toBe(before);
    await expect(bar(page)).toHaveCount(0);
    await toggle.setChecked(!before);
    await save(page).click();
    if (before) await confirmTurnOff(page);
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByRole("switch", { name: "Show sign-in links" }).isChecked()).toBe(!before);

    await page.getByRole("switch", { name: "Show sign-in links" }).setChecked(before);
    await save(page).click();
    if (!before) await confirmTurnOff(page);
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByRole("switch", { name: "Show sign-in links" }).isChecked()).toBe(before);
  });

  test("a staff key's sign-in change needs an owner and changes nothing", async ({ page }) => {
    await signIn(page, loadFixture().keys.staff);
    await page.goto("/settings/checkout");
    const box = page.getByLabel("Require customers to sign in to their account before checkout");
    const before = await box.isChecked();
    await box.setChecked(!before);
    await save(page).click();
    await expect(page.getByText("Needs approval from an owner", { exact: true })).toBeVisible();
    await page.reload();
    expect(await page.getByLabel("Require customers to sign in to their account before checkout").isChecked()).toBe(before);
  });

  test("an agent key cannot open these pages", async ({ page }) => {
    await signIn(page, loadFixture().keys.agent);
    for (const url of ["/settings/payments", "/settings/checkout", "/settings/customer-accounts"]) {
      await page.goto(url);
      await expect(page.getByText(/Agent credentials cannot open store settings/)).toBeVisible();
    }
  });
});
