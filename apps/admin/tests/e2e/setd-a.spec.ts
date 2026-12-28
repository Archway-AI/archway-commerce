// Checkout and Customer accounts share one sign-in setting. Run these tests in order and restore the original values.
import { expect, test, type Page } from "@playwright/test";
import { chooseOption, openDisclosure, loadFixture, signIn } from "./helpers.ts";

const bar = (page: Page) => page.getByRole("region", { name: "Unsaved changes" });
const saved = (page: Page) => page.getByText("Saved", { exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save", exact: true });
const titles = (page: Page) => page.getByRole("main").getByRole("heading", { level: 3 });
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
    await expect(page).toHaveTitle(/Payments/);
    await openDisclosure(page.getByRole("main"), "More");
    await expect(page.getByRole("heading", { name: /^(Payment providers|Manual payment methods|Smart payment routing rules)$/ })).toHaveText(["Payment providers", "Manual payment methods", "Smart payment routing rules"]);
    await expect(page.getByRole("region", { name: "Payment providers" }).getByText("Connected", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Test mode", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Manage payment provider credentials" })).toHaveAttribute("href", "/settings/archway/payment-provider");
    await expect(page.getByRole("link", { name: /^Payouts Your payment provider/ })).toHaveAttribute("href", "/settings/payouts");
    await expect(page.getByText("Mark draft orders as paid")).toBeVisible();
    await page.getByRole("button", { name: /^Payment capture/ }).click();
    const capture = page.getByRole("combobox", { name: "Capture method" });
    await expect(capture).toContainText("Automatically at checkout");
    await capture.click();
    await expect(page.getByRole("option", { name: "Manually", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "Automatically at first fulfillment" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Payment capture/ })).toContainText("Automatically at checkout");
    await expect(page.getByRole("radio")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: /Payment methods/ }).click();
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

  test("Checkout lists design through cart and payment settings and leaves Order processing on General", async ({ page }) => {
    await page.goto("/settings/checkout");
    await expect(page.getByRole("heading", { name: "Checkout", level: 1 })).toBeVisible();
    await expect(titles(page)).toHaveText(["Checkout design", "Customer contact method", "Customer information", "Marketing", "Order actions", "Tipping and cart"]);
    await expect(page.getByText("Order processing")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Customize", exact: true })).toHaveAttribute("href", "/settings/checkout/theme");
    await expect(page.getByLabel("Preselect email marketing in these countries")).toBeVisible();
    await expect(page.getByLabel("Email checkbox label")).toBeVisible();
  });

  test("Checkout: shipping phone select; Discard restores; Save keeps it after reload", async ({ page }) => {
    await page.goto("/settings/checkout");
    const phone = page.getByLabel("Shipping address phone number");
    const before = await phone.innerText();
    const next = before === "Required" ? "Don't include" : "Required";
    await expect(bar(page)).toHaveCount(0);
    await chooseOption(page, phone, next);
    await expect(bar(page)).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await expect(phone).toHaveText(before);
    await expect(bar(page)).toHaveCount(0);
    await chooseOption(page, phone, next);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(phone).toHaveText(next);
    // Put it back.
    await chooseOption(page, phone, before);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    await expect(phone).toHaveText(before);
  });

  test("Checkout: the sign-in checkbox writes the customer accounts setting; Customer accounts shows it", async ({ page }) => {
    await page.goto("/settings/checkout");
    const box = page.getByLabel("Require customers to sign in before checkout");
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
    expect(await page.getByLabel("Require customers to sign in before checkout").isChecked()).toBe(!before);

    await page.goto("/settings/customer-accounts");
    if (!before) {
      await expect(page.getByRole("checkbox", { name: "Show sign-in links" })).toBeChecked();
      await expect(page.getByText(/Customers must sign in to check out/)).toBeVisible();
    } else {
      await expect(page.getByText(/Customers must sign in to check out/)).toHaveCount(0);
    }

    await page.goto("/settings/checkout");
    await page.getByLabel("Require customers to sign in before checkout").setChecked(before);
    await save(page).click();
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByLabel("Require customers to sign in before checkout").isChecked()).toBe(before);
  });

  test("Customer accounts: sections in order; the sign-in links toggle round trip", async ({ page }) => {
    await page.goto("/settings/customer-accounts");
    await expect(page.getByRole("heading", { name: "Customer accounts", level: 1 })).toBeVisible();
    await expect(titles(page)).toHaveText(["Sign-in links", "Order status page", "Storefront connections"]);
    await expect(page.getByRole("radio")).toHaveCount(0);
    await expect(page.getByText(/Customers get a code by email/)).toBeVisible();
    await expect(page.getByText("When off, customers cannot sign in or see orders. Everyone checks out as a guest.", { exact: true })).toBeVisible();

    const toggle = page.getByRole("checkbox", { name: "Show sign-in links" });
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
    expect(await page.getByRole("checkbox", { name: "Show sign-in links" }).isChecked()).toBe(!before);

    await page.getByRole("checkbox", { name: "Show sign-in links" }).setChecked(before);
    await save(page).click();
    if (!before) await confirmTurnOff(page);
    await expect(saved(page)).toBeVisible();
    await page.reload();
    expect(await page.getByRole("checkbox", { name: "Show sign-in links" }).isChecked()).toBe(before);
  });

  test("a staff key's sign-in change needs an owner and changes nothing", async ({ page }) => {
    await signIn(page, loadFixture().keys.staff);
    await page.goto("/settings/checkout");
    const box = page.getByLabel("Require customers to sign in before checkout");
    const before = await box.isChecked();
    await box.setChecked(!before);
    await save(page).click();
    await expect(page.getByText("Needs approval from an owner", { exact: true })).toBeVisible();
    await page.reload();
    expect(await page.getByLabel("Require customers to sign in before checkout").isChecked()).toBe(before);
  });

  test("an agent key cannot open these pages", async ({ page }) => {
    await signIn(page, loadFixture().keys.agent);
    for (const url of ["/settings/payments", "/settings/checkout", "/settings/customer-accounts"]) {
      await page.goto(url);
      await expect(page.getByText(/Agent credentials cannot open store settings/)).toBeVisible();
    }
  });
});
