// No Settings form submit path sends a stale write or shows a false conflict. Each test holds the page's refresh back (`holdRefresh`), so the
// window "Saved is on screen, the refresh has not landed" is open on any build, and then does what a person does inside it. Each test cleans up after
// itself, so it passes when run again (--repeat-each=2).
//   V2  Checkout: two saves in a row from one tab (phone, and the sign-in box) are not a conflict.
//   V4  Currency formats: two saves in a row from one tab are not a conflict.
//   V1b Checkout: another tab turns customer accounts off while this tab ticks "Require sign-in" from OPTIONAL: the form shows the conflict and sends nothing.
//   V5  General: Cancel on a dialog opened before the refresh landed does not put back the value from before another tab's change.
import { expect, test, type Page } from "@playwright/test";
import { chooseOption, openDisclosure, openCurrencyFormats, conflict, frames, holdRefresh, loadFixture, signIn } from "./helpers.ts";

type Shop = { version: number; name: string; orderNumberFormatSuffix: string; currencyFormats: Record<string, string | null> };
type Checkout = { version: number; shippingPhone: string };
type Accounts = { version: number; customerAccounts: "DISABLED" | "OPTIONAL" | "REQUIRED" };

const saved = (page: Page) => page.getByText("Saved", { exact: true });
const tag = () => String(Date.now() % 100000);
const get = async <T,>(page: Page, path: string) => (await (await page.request.get(`/api/admin${path}`)).json()) as T;
const shop = (page: Page) => get<Shop>(page, "/shop");
const checkout = async (page: Page) => { const j = await get<{ settings?: Checkout } & Checkout>(page, "/checkout-settings"); return j.settings ?? j; };
const accounts = async (page: Page) => { const j = await get<{ settings?: Accounts } & Accounts>(page, "/customer-account/settings"); return j.settings ?? j; };
const patch = async (page: Page, path: string, data: Record<string, unknown>) => {
  const res = await page.request.patch(`/api/admin${path}`, { data });
  expect(res.status(), await res.text()).toBe(200);
};
const setAccounts = async (page: Page, to: Accounts["customerAccounts"]) => {
  const a = await accounts(page);
  if (a.customerAccounts !== to) await patch(page, "/customer-account/settings", { customerAccounts: to, expectedVersion: a.version });
};
const phoneLabel = (value: string) => {
  switch (value) {
    case "DONT_INCLUDE": return "Don't include";
    case "REQUIRED": return "Required";
    case "OPTIONAL": return "Optional";
    default: throw new Error("Unexpected phone setting");
  }
};
const flip = (v: string) => (v === "REQUIRED" ? "DONT_INCLUDE" : "REQUIRED");

test.describe("a Settings form never sends a stale write or shows a false conflict", () => {
  const errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors.length = 0;
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await signIn(page, loadFixture().keys.owner);
  });
  test.afterEach(() => { expect(errors).toEqual([]); });

  test("V2 Checkout: two phone saves in a row before the refresh lands are not a conflict", async ({ page }) => {
    const c0 = await checkout(page);
    await page.goto("/settings/checkout");
    const select = page.getByLabel("Shipping address phone number");
    const save = page.getByRole("button", { name: "Save", exact: true });
    const refresh = await holdRefresh(page, "/settings/checkout");
    try {
      await chooseOption(page, select, phoneLabel(flip(c0.shippingPhone)));
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      await chooseOption(page, select, phoneLabel(c0.shippingPhone));
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      await expect.poll(async () => (await checkout(page)).shippingPhone).toBe(c0.shippingPhone);
    } finally {
      await refresh.release();
      const c = await checkout(page);
      await patch(page, "/checkout-settings", { shippingPhone: c0.shippingPhone, expectedVersion: c.version });
    }
  });

  test("V2b Checkout: ticking Require sign-in and unticking it again before the refresh lands is not a conflict", async ({ page }) => {
    const a0 = await accounts(page);
    await setAccounts(page, "OPTIONAL");
    await page.goto("/settings/checkout");
    const box = page.getByLabel("Require customers to sign in before checkout");
    const save = page.getByRole("button", { name: "Save", exact: true });
    const refresh = await holdRefresh(page, "/settings/checkout");
    try {
      await box.check();
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      await box.uncheck();
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      await expect.poll(async () => (await accounts(page)).customerAccounts).toBe("OPTIONAL");
    } finally {
      await refresh.release();
      await setAccounts(page, a0.customerAccounts);
    }
  });

  for (const when of ["before", "after"] as const) {
    test(`V1b Checkout: from OPTIONAL, another tab turns accounts off; this tab ticks Require sign-in ${when} the refresh lands`, async ({ page }) => {
      const c0 = await checkout(page);
      const a0 = await accounts(page);
      await setAccounts(page, "OPTIONAL");
      await page.goto("/settings/checkout");
      const box = page.getByLabel("Require customers to sign in before checkout");
      await expect(box).not.toBeChecked();
      const select = page.getByLabel("Shipping address phone number");
      const save = page.getByRole("button", { name: "Save", exact: true });
      const refresh = await holdRefresh(page, "/settings/checkout");
      try {
        await chooseOption(page, select, phoneLabel(flip(c0.shippingPhone)));
        await save.click();
        await expect(saved(page)).toBeVisible();
        await expect.poll(refresh.heldCount).toBeGreaterThan(0);
        await patch(page, "/customer-account/settings", { customerAccounts: "DISABLED", expectedVersion: (await accounts(page)).version });
        if (when === "before") await box.check();
        await refresh.release();
        await frames(page);
        if (when === "before") {
          // The tick was made without seeing that accounts are off: the form says so and writes nothing. It must not turn DISABLED into REQUIRED.
          await expect(conflict(page)).toBeVisible();
          await save.click().catch(() => {});
          await page.waitForTimeout(800);
          expect((await accounts(page)).customerAccounts).toBe("DISABLED");
        } else {
          // The tick is made on a page that shows accounts are off ("requiring sign-in turns them on"), so it is not a conflict.
          await expect(page.getByText("This turns off guest checkout and turns on customer accounts. Email is still required.", { exact: true })).toBeVisible();
          await box.check();
          await save.click();
          await expect(saved(page)).toBeVisible();
          await expect(conflict(page)).toHaveCount(0);
          await expect.poll(async () => (await accounts(page)).customerAccounts).toBe("REQUIRED");
        }
      } finally {
        await refresh.release();
        await patch(page, "/checkout-settings", { shippingPhone: c0.shippingPhone, expectedVersion: (await checkout(page)).version });
        await setAccounts(page, a0.customerAccounts);
      }
    });
  }

  test("V4 Currency formats: two saves in a row before the refresh lands are not a conflict", async ({ page }) => {
    const s0 = await shop(page);
    await page.goto("/markets");
    const formats = await openCurrencyFormats(page);
    const html = formats.getByLabel("Without currency", { exact: true });
    const save = page.getByRole("button", { name: "Save", exact: true });
    const t = tag();
    const refresh = await holdRefresh(page, "/markets");
    try {
      await html.fill(`S${t} {{amount}}`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      await html.fill(`T${t} {{amount}}`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect(conflict(page)).toHaveCount(0);
      await expect.poll(async () => (await shop(page)).currencyFormats.moneyFormat).toBe(`T${t} {{amount}}`);
    } finally {
      await refresh.release();
      await patch(page, "/shop", { currencyFormats: { moneyFormat: s0.currencyFormats.moneyFormat }, expectedVersion: (await shop(page)).version });
    }
  });

  test("V5 General: a dialog opened before the refresh lands, cancelled after it, keeps the other tab's value and leaves no unsaved edit", async ({ page }) => {
    const s0 = await shop(page);
    await page.goto("/settings/general");
    const suffix = page.getByLabel("Suffix", { exact: true });
    const save = page.getByRole("button", { name: "Save", exact: true });
    const t = tag();
    const refresh = await holdRefresh(page, "/settings/general");
    try {
      await suffix.fill(`S${t}`);
      await save.click();
      await expect(saved(page)).toBeVisible();
      await expect.poll(refresh.heldCount).toBeGreaterThan(0);
      await openDisclosure(page, "More");
      await page.getByRole("button", { name: "Edit profile" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByLabel("Store name")).toHaveValue(s0.name);
      await patch(page, "/shop", { name: `Other ${t}`, expectedVersion: (await shop(page)).version });
      await refresh.release();
      await frames(page);
      await expect(dialog.getByLabel("Store name")).toHaveValue(`Other ${t}`);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      // Cancel took back nothing the person had typed, so the other tab's name is what the page shows and there is nothing to save.
      await expect(page.getByLabel("Store name", { exact: true })).toHaveValue(`Other ${t}`);
      await expect(save).toBeDisabled();
      await expect(conflict(page)).toHaveCount(0);
      expect((await shop(page)).name).toBe(`Other ${t}`);
    } finally {
      await refresh.release();
      await patch(page, "/shop", { name: s0.name, orderNumberFormatSuffix: s0.orderNumberFormatSuffix, expectedVersion: (await shop(page)).version });
    }
  });

  test("V5b General: Cancel puts back an unsaved edit that was there before the dialog opened", async ({ page }) => {
    const s0 = await shop(page);
    await page.goto("/settings/general");
    const t = tag();
    const save = page.getByRole("button", { name: "Save", exact: true });
    await openDisclosure(page, "More");
    await page.getByRole("button", { name: "Edit profile" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Store name").fill(`Typed ${t}`);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(save).toBeVisible();
    await expect(page.getByLabel("Store name", { exact: true })).toHaveValue(`Typed ${t}`);
    await page.getByRole("button", { name: "Edit profile" }).click();
    await dialog.getByLabel("Store name").fill(`Typed more ${t}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByLabel("Store name", { exact: true })).toHaveValue(`Typed ${t}`);
    await expect(save).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    expect((await shop(page)).name).toBe(s0.name);
  });
});
