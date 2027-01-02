// Platform settings use the real engine seeded by scripts/e2e-setx-engine.mjs.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

type Fixture = { orgId: string; keys: { owner: string; staff: string; agent: string } };
const fixture = (): Fixture => JSON.parse(readFileSync(process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-setx-e2e-fixture.json", "utf8")) as Fixture;
const SHOTS = process.env.E2E_SHOTS_DIR ?? path.join(process.cwd(), "shots");

async function signIn(page: Page, key: string) {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Staff key").fill(key);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForLoadState("networkidle");
    const badge = page.getByRole("button", { name: "Collapse issues badge" });
    if (await badge.isVisible().catch(() => false)) await badge.click().catch(() => {});
    await page.screenshot({ path: path.join(SHOTS, `setx-${name}-${width}.png`), fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `${name} at ${width}px scrolls sideways`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** No secret value, and no governed action code, ever reaches the page. */
async function nothingLeaks(page: Page) {
  const html = await page.content();
  expect(html).not.toMatch(/sk_test_[0-9a-f]{8}|whsec_[0-9a-f]{8}|re_[0-9a-f]{8}/);
  expect(await page.locator("body").innerText()).not.toMatch(/\bcm\.[a-z_]+\.|Level \d|governed/i);
}

const PAGES = [
  ["media", "Media"],
  ["shipping-providers", "Shipping providers"],
  ["email", "Email delivery"],
  ["payment-provider", "Payment provider credentials"],
  ["hosting", "Hosting and URLs"],
  ["server-events", "Server-side events"],
  ["agentic", "Agentic commerce"],
  ["api-access", "API and MCP access"],
  ["data", "Data"],
] as const;

test.describe.configure({ mode: "serial" });

test.describe("Archway Commerce settings", () => {
  test("the menu lists store settings before Archway Commerce", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings");
    const nav = page.getByRole("navigation", { name: "Settings", exact: true });
    const storeLinks = ["General", "Users and permissions", "Plan", "Billing", "Payments", "Payouts", "Checkout", "Customer accounts", "Shipping and delivery", "Taxes and duties", "Locations", "Apps", "Bulk operations", "Sales channels", "Domains", "Customer events", "Notifications", "Metafields and metaobjects", "Languages", "Customer privacy", "Return rules", "Policies"]; // Return rules: 824725d2; Partner billing hidden in standalone mode (5d1e1611)
    await expect(nav.getByRole("link")).toHaveText([
      "Back to admin", ...storeLinks, ...PAGES.map(([, title]) => title), "Approvals", "Storefront filters", "Search and discovery",
    ]);
    const archway = nav.locator("#archway-commerce");
    await expect(archway.getByRole("heading", { name: "Archway Commerce" })).toBeVisible();
    for (const [id, title] of PAGES) await expect(archway.getByRole("link", { name: title, exact: true })).toHaveAttribute("href", `/settings/archway/${id}`);
    await shoot(page, "index");
  });

  for (const [id, title] of PAGES) {
    test(`${title} opens directly and shows no secret`, async ({ page }) => {
      await signIn(page, fixture().keys.owner);
      await page.goto(`/settings/archway/${id}`);
      await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
      await nothingLeaks(page);
      await shoot(page, id);
    });
  }

  test("Payments shows capture settings and links to provider credentials", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/payments");
    const main = page.getByRole("main");
    const capture = main.getByLabel("Payment capture method");
    await expect(capture).toHaveValue("automatic");
    await expect(capture.locator("option:checked")).toHaveText("Automatically at checkout");
    await expect(main.getByLabel("Secret key")).toHaveCount(0);
    await page.getByRole("link", { name: "Manage payment provider credentials" }).click();
    await expect(page).toHaveURL(/\/settings\/archway\/payment-provider$/);
    await shoot(page, "payments");
  });

  test("Payment provider credentials: a key is only Set or Not set, and replacing it never shows it", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/archway/payment-provider");
    const main = page.getByRole("main");
    await expect(main.getByRole("region", { name: "Provider readiness" }).getByText("Test mode", { exact: true })).toBeVisible();
    const secret = "sk_test_e2e" + "z".repeat(16);
    await main.getByRole("button", { name: "Replace secret key" }).click();
    await main.getByLabel("Secret key", { exact: true }).fill(secret);
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "stored encrypted" })).toBeVisible();
    expect(await page.content()).not.toContain(secret);
    await page.reload();
    await expect(main.getByRole("button", { name: "Replace secret key" })).toBeVisible();
    expect(await page.content()).not.toContain(secret);
  });

  test("a private key in the publishable field is masked and refused, then a public key saves", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/archway/payment-provider");
    const main = page.getByRole("main");
    const field = main.getByLabel("Publishable key", { exact: true });
    const save = page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" });
    const invalid = "rk_" + crypto.randomUUID();
    await field.fill(invalid);
    await expect(field).toHaveAttribute("type", "password");
    await save.click();
    const refusal = page.getByRole("alert").filter({ hasText: "Expected a publishable key" });
    await expect(refusal).toContainText("pk_");
    expect((await refusal.innerText()).includes(invalid)).toBe(false);
    const valid = "pk_test_" + crypto.randomUUID();
    await field.fill(valid);
    await expect(field).toHaveAttribute("type", "text");
    await save.click();
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await page.reload();
    await expect(field).toHaveValue(valid);
  });

  test("a stored value the engine ignores shows as not in use, beside its field, and the field reads empty", async ({ page }) => {
    // The seed stores a number in serverEvents.tiktokPixelCode (scripts/e2e-setx-engine.mjs): not text, so the engine reads it as unset.
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/archway/server-events");
    const main = page.getByRole("main");
    await expect(main.getByLabel("Pixel code", { exact: true })).toHaveValue("");
    await expect(main.getByText("Not in use: invalid")).toHaveCount(1);
    await expect(main.getByText("The engine ignores the stored value")).toBeVisible();
    await page.goto("/settings/archway/media");
    await expect(main.getByText("Not in use")).toHaveCount(0);
  });

  test("Media: a choice saves through the save bar, and Test connection answers in plain words", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/archway/media");
    const main = page.getByRole("main");
    await main.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Connected" })).toBeVisible();
    const storage = main.locator("select").first();
    const current = await storage.inputValue();
    const options = await storage.locator("option").evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value).filter(Boolean));
    // The database outlives a run: pick a value other than the saved one, or the page has nothing to save the second time.
    const choice = options.find((value) => value !== current) ?? options[0]!;
    await storage.selectOption(choice);
    const bar = page.getByRole("region", { name: "Unsaved changes" });
    await expect(bar).toBeVisible();
    await bar.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await page.reload();
    await expect(main.locator("select").first()).toHaveValue(choice);
  });

  test("Email delivery shows log-only delivery for a store without an email service", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    const cleared = await page.request.patch("/api/admin/settings", {
      headers: { origin: new URL(page.url()).origin, "idempotency-key": crypto.randomUUID() },
      data: { email: { provider: null } },
    });
    expect(cleared.status()).toBe(200);
    await page.goto("/settings/archway/email");
    const main = page.getByRole("main");
    const service = main.getByLabel("Service", { exact: true });
    await expect(service).toHaveValue("log");
    await expect(service.locator('option[value=""]')).toHaveCount(0);
    await expect(service.locator("option:checked")).toHaveText(/don't send/i);
    await service.selectOption("resend");
    await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await page.reload();
    await expect(service).toHaveValue("resend");
    const legacy = await page.request.patch("/api/admin/settings", {
      headers: { origin: new URL(page.url()).origin, "idempotency-key": crypto.randomUUID() }, data: { email: { provider: " Resend " } },
    });
    expect(legacy.status()).toBe(200);
    await page.reload();
    await expect(service).toHaveValue("resend");
  });

  test("Email delivery: Send test goes to the sender and says so", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    await page.goto("/settings/archway/email");
    const main = page.getByRole("main");
    await expect(main.getByText("orders@archwaygoods.example").first()).toBeVisible();
    await main.getByRole("button", { name: "Send test email" }).click();
    await expect(page.getByRole("status").filter({ hasText: /Test email sent to or\*\*\*@archwaygoods\.example/ })).toBeVisible();
    await nothingLeaks(page);
  });

  test("a staff key's secret needs an owner, said in plain words; an agent key is turned away", async ({ page }) => {
    const fx = fixture();
    await signIn(page, fx.keys.staff);
    await page.goto("/settings/archway/payment-provider");
    const main = page.getByRole("main");
    const secret = "sk_test_staff" + "q".repeat(16);
    await main.getByRole("button", { name: /(Replace|Add) secret key/ }).click();
    await main.getByLabel("Secret key").fill(secret);
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Needs approval from an owner" })).toBeVisible();
    expect(await page.content()).not.toContain(secret);
    await nothingLeaks(page);

    await signIn(page, fx.keys.agent);
    await page.goto("/settings/archway/media");
    await expect(page.getByRole("alert").filter({ hasText: "Agent credentials cannot open store settings" })).toBeVisible();
    expect((await page.request.get("/api/admin/settings-pages")).status()).toBe(403);
    expect((await page.request.post("/api/admin/settings-pages/email/test-send", {
      headers: { origin: new URL(page.url()).origin },
      data: {},
    })).status()).toBe(403);
  });

  for (const kind of ["smtp", "webhook"] as const) {
    test(`${kind} saves a replacement with its destination in either edit order`, async ({ page }) => {
      await signIn(page, fixture().keys.owner);
      const smtp = kind === "smtp";
      await page.goto(`/settings/archway/${smtp ? "email" : "hosting"}`);
      const main = page.getByRole("main");
      if (smtp) await main.getByLabel("Service", { exact: true }).selectOption("smtp");
      const address = main.getByLabel(smtp ? "Host" : "Revalidation webhook URL", { exact: true });
      const label = smtp ? "Password" : "Deployment protection bypass";
      const save = async () => {
        await page.getByRole("region", { name: "Unsaved changes" }).getByRole("button", { name: "Save" }).click();
        await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
        await page.reload();
      };
      for (const edit of ["add", "destination first", "secret first"]) {
        const host = `mail-${crypto.randomUUID()}.example`;
        const endpoint = smtp ? host : `https://${host}/revalidate`;
        const replace = async () => {
          await main.getByRole("button", { name: `${edit === "add" ? "Add" : "Replace"} ${label.toLowerCase()}` }).click();
          await main.getByLabel(label, { exact: true }).fill(crypto.randomUUID());
        };
        if (edit === "secret first") await replace();
        await address.fill(endpoint);
        if (smtp) await main.getByLabel("User name").fill("operator");
        if (edit !== "secret first") await replace();
        await save();
        await expect(address).toHaveValue(endpoint);
        await expect(main.getByRole("button", { name: `Replace ${label.toLowerCase()}` })).toBeVisible();
      }
      await address.fill("");
      await save();
      await expect(main.getByRole("button", { name: `Add ${label.toLowerCase()}` })).toBeVisible();
    });
  }

  test("an unknown Archway Commerce page is not found", async ({ page }) => {
    await signIn(page, fixture().keys.owner);
    // The admin's loading screen streams first, so the status is already sent: the page itself says it is not found.
    await page.goto("/settings/archway/general");
    await expect(page.getByText("This page could not be found.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "General", level: 1 })).toHaveCount(0);
  });
});
