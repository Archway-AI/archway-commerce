import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { customerTool, engine, ENGINE, loadFixture, signIn } from "./helpers.ts";

// Browser in America/Chicago while the seeded shop is UTC: every clock time on the page must still match the shop's time zone.
test.use({ timezoneId: "America/Chicago" });

async function patchCustomer(request: APIRequestContext, key: string, orgId: string, customerId: string, body: Record<string, unknown>) {
  const res = await request.patch(`${ENGINE}/admin/v1/orgs/${orgId}/customers/${customerId}`, {
    data: body,
    headers: { authorization: `Bearer ${key}`, "idempotency-key": `custui1-${Math.random().toString(36).slice(2)}` },
  });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as { version?: number };
}

test("CUSTUI1: customer detail page layout, deduplication, formatting, timezone, timeline and privacy", async ({ page, request }) => {
  const fx = loadFixture();

  // Seed two back-to-back customer updates so the timeline has adjacent "Customer details updated" events.
  const initialRes = await request.get(`${ENGINE}/admin/v1/orgs/${fx.orgId}/customers/${fx.customerId}`, {
    headers: { authorization: `Bearer ${fx.keys.owner}` },
  });
  expect(initialRes.status()).toBe(200);
  const initial = (await initialRes.json()) as { version: number };
  const afterTags = await patchCustomer(request, fx.keys.owner, fx.orgId, fx.customerId, {
    tags: ["Dogfood"],
    expectedVersion: initial.version,
  });
  await patchCustomer(request, fx.keys.owner, fx.orgId, fx.customerId, {
    note: "Dogfood test note. Safe to remove.",
    expectedVersion: afterTags.version ?? initial.version + 1,
  });

  await signIn(page, fx.keys.owner);
  await page.goto(`/customers/${fx.customerId}`);
  await page.waitForLoadState("networkidle");
  await expect(page.getByText(/Placed order #1001/).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Loading store credit")).toHaveCount(0, { timeout: 20_000 });

  const devBadge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await devBadge.isVisible().catch(() => false)) await devBadge.click().catch(() => {});

  // 1. Two-column detail layout (no nested lg:grid-cols-3 inside DetailLayout).
  const nestedGrids = await page.locator('[data-testid="detail-layout"] .lg\\:grid-cols-3').count();
  expect(nestedGrids).toBe(0);

  await customerTool(page, "Marketing and tax");
  // 2. Email marketing appears once (only in Marketing and tax, never Mark subscribed / Mark unsubscribed).
  await expect(page.getByRole("button", { name: "Mark subscribed" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark unsubscribed" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Email marketing" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Update email consent", exact: true })).toHaveCount(1);

  await page.getByRole("button", { name: "Done", exact: true }).click();
  // 3. Default address is not repeated in the Customer card.
  await expect(page.getByText("No address on file")).toHaveCount(0);
  await expect(page.getByText("Default address")).toHaveCount(0);
  await expect(page.getByText("This customer has no saved addresses.")).toBeVisible();

  // 5. Timeline money uses the admin formatter ($45.00, not 45.0 USD).
  const orderTimelineRow = page.locator("ol li", { hasText: "Placed order #1001" }).first();
  await expect(orderTimelineRow).toContainText("Placed order #1001 for $45.00");
  await expect(orderTimelineRow).not.toContainText("45.0 USD");

  // The seeded shop uses UTC even when the browser is in Chicago.
  const clock = orderTimelineRow.locator("time");
  const order = await engine(request, fx.keys.owner, fx.orgId, "get", `/orders/${fx.plainOrder.number}`);
  expect(order.status).toBe(200);
  const placed = new Date(order.json.order.placedAt);
  expect(Date.parse((await clock.getAttribute("datetime"))!)).toBe(placed.getTime());
  for (const event of await page.locator("ol li time[datetime]").all()) {
    const at = new Date((await event.getAttribute("datetime"))!);
    const expected = `${at.getUTCHours()}:${String(at.getUTCMinutes()).padStart(2, "0")}`;
    await expect(event).toHaveAttribute("title", expected);
    if (at.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)) {
      await expect(event).toHaveText(`Today, ${expected}`);
    }
  }

  // 7. Adjacent identical "Customer details updated" events collapse into a single row with a count.
  const updateRows = page.locator("ol li", { hasText: "Customer details updated" });
  await expect(updateRows).toHaveCount(1);
  await expect(updateRows.first()).toContainText("Customer details updated (2 times)");

  // 8. Privacy requests card shows its state and existing actions.

  await customerTool(page, "Privacy requests");
  const privacyCard = page.locator('[data-slot="card"]', { has: page.getByRole("heading", { name: "Privacy requests" }) });
  await expect(privacyCard).toBeVisible();
  await expect(privacyCard.getByText("No privacy requests")).toBeVisible();
  await expect(privacyCard.getByRole("button", { name: "Record data request" })).toBeVisible();
  await expect(privacyCard.getByRole("button", { name: "Erase personal details" })).toBeVisible();

  // No UUIDs or cm.* codes leak into visible text.
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  expect(bodyText).not.toMatch(/\bcm\.[a-z_]+\.[a-z_]+/);

  await customerTool(page, "Marketing and tax");
  // 4. Exemption search box and every card input fit inside their cards at both 1440 px and 1024 px wide.
  const shotsDir = process.env.E2E_SHOTS_DIR;
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  for (const width of [1440, 1024] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(200);
    const layout = await page.evaluate(() => {
      const exemptionInput = document.querySelector<HTMLInputElement>('input[placeholder*="Search exemptions"]');
      const exemptionCard = exemptionInput?.closest('section, [data-slot="card"]');
      const exemptionOverflow =
        exemptionInput && exemptionCard
          ? Math.round(exemptionInput.getBoundingClientRect().right - exemptionCard.getBoundingClientRect().right)
          : null;
      const overflowingInputs: string[] = [];
      for (const el of document.querySelectorAll(':is(section, [data-slot="card"]) :is(input, textarea, button)')) {
        const card = el.closest('section, [data-slot="card"]');
        if (!card) continue;
        const r = el.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        if (r.width > 0 && r.right > cr.right + 1) {
          overflowingInputs.push(`${el.tagName}:${(el.textContent || el.getAttribute("placeholder") || "").slice(0, 30)}:${Math.round(r.right - cr.right)}px`);
        }
      }
      return {
        exemptionOverflow,
        overflowingInputs,
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(layout.exemptionOverflow, `exemption input overflow at ${width}px`).not.toBeNull();
    expect(layout.exemptionOverflow!, `exemption input wider than card at ${width}px`).toBeLessThanOrEqual(0);
    expect(layout.overflowingInputs, `controls overflowing cards at ${width}px`).toEqual([]);
    expect(layout.docOverflow, `horizontal page overflow at ${width}px`).toBeLessThanOrEqual(1);
    if (shotsDir) {
      await page.screenshot({ path: path.join(shotsDir, `after-${width}.png`), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 9. Existing governed routes still work end-to-end: Email consent (unsubscribed & subscribed) and Record data request.
  const emailSection = page.getByRole("region", { name: "Email marketing" });
  await expect(emailSection.getByText("Not subscribed", { exact: true })).toBeVisible();

  await emailSection.getByRole("button", { name: "Update email consent", exact: true }).click();
  const emailDialog = page.getByRole("dialog", { name: "Update email consent" });
  await expect(emailDialog).toBeVisible();
  await expect(emailDialog.getByLabel("Email marketing")).toHaveValue("");
  await expect(emailDialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await emailDialog.getByLabel("Email marketing").selectOption("unsubscribed");
  const unsubReqPromise = page.waitForRequest(
    (req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith(`/customers/${fx.customerId}/marketing-consent`),
  );
  await emailDialog.getByRole("button", { name: "Save", exact: true }).click();
  const unsubReq = await unsubReqPromise;
  expect(unsubReq.postDataJSON()).toEqual({ state: "unsubscribed", source: "admin" });
  await expect(emailDialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "The customer is now unsubscribed from marketing emails." })).toBeVisible();
  await expect(emailSection.getByText("Unsubscribed", { exact: true })).toBeVisible();

  await emailSection.getByRole("button", { name: "Update email consent", exact: true }).click();
  await expect(emailDialog).toBeVisible();
  await expect(emailDialog.getByLabel("Email marketing")).toHaveValue("");
  await expect(emailDialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await emailDialog.getByLabel("Email marketing").selectOption("subscribed");
  await emailDialog.getByRole("button", { name: "Continue", exact: true }).click();
  const confirmSubscribeDialog = page.getByRole("dialog", { name: "Subscribe to marketing emails" });
  await expect(confirmSubscribeDialog).toBeVisible();
  const subReqPromise = page.waitForRequest(
    (req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith(`/customers/${fx.customerId}/marketing-consent`),
  );
  await confirmSubscribeDialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  const subReq = await subReqPromise;
  expect(subReq.postDataJSON()).toEqual({ state: "subscribed", source: "admin" });
  await expect(confirmSubscribeDialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "The customer is now subscribed to marketing emails." })).toBeVisible();
  await expect(emailSection.getByText("Subscribed", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Done", exact: true }).click();
  await customerTool(page, "Privacy requests");
  await privacyCard.getByLabel("Audit reason").fill("Ticket #42");
  await privacyCard.getByRole("button", { name: "Record data request" }).click();
  await expect(privacyCard.getByText("Privacy data export recorded.")).toBeVisible();
  await expect(privacyCard.getByText("Data export recorded")).toBeVisible();
  await expect(privacyCard.getByText("Ticket #42")).toBeVisible();
});

test("CUSTUI2: staff sees read-only Privacy requests card without owner mutation controls", async ({ page }) => {
  const fx = loadFixture();
  await signIn(page, fx.keys.staff);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/customers/${fx.customerId}`);
  await page.waitForLoadState("networkidle");
  await expect(page.getByText("Loading store credit")).toHaveCount(0, { timeout: 20_000 });

  const devBadge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await devBadge.isVisible().catch(() => false)) await devBadge.click().catch(() => {});


  await customerTool(page, "Privacy requests");
  const privacyCard = page.locator('[data-slot="card"]', { has: page.getByRole("heading", { name: "Privacy requests" }) });
  await expect(privacyCard).toBeVisible();
  await expect(privacyCard.getByText("Only an owner can record a data request or redact personal data.")).toBeVisible();
  await expect(privacyCard.getByRole("button", { name: "Record data request" })).toHaveCount(0);
  await expect(privacyCard.getByRole("button", { name: "Erase personal details" })).toHaveCount(0);
  await expect(privacyCard.getByLabel("Audit reason")).toHaveCount(0);

  const shotsDir = process.env.E2E_SHOTS_DIR;
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({ path: path.join(shotsDir, "after-staff-1440.png"), fullPage: true });
  }
});

test("CUSTUI3: consent dialog starts unselected, sends no POST when Save is pressed without choosing, and requires Subscribe confirmation", async ({ page, request }) => {
  const fx = loadFixture();
  const freshEmail = `custui3.fresh.${Date.now()}@example.com`;
  const createRes = await request.post(`${ENGINE}/admin/v1/orgs/${fx.orgId}/customers`, {
    data: { email: freshEmail, firstName: "Nora", lastName: "Fresh", source: "admin", taxExempt: false },
    headers: { authorization: `Bearer ${fx.keys.owner}`, "idempotency-key": `custui3-create-${Date.now()}` },
  });
  expect([200, 201], await createRes.text()).toContain(createRes.status());
  const created = (await createRes.json()) as { id: string };

  const consentPosts: unknown[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname.endsWith(`/customers/${created.id}/marketing-consent`)) {
      consentPosts.push(req.postDataJSON());
    }
  });

  await signIn(page, fx.keys.owner);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/customers/${created.id}`);
  await page.waitForLoadState("networkidle");
  await expect(page.getByText("Loading store credit")).toHaveCount(0, { timeout: 20_000 });

  const devBadge = page.getByRole("button", { name: "Collapse issues badge" });
  if (await devBadge.isVisible().catch(() => false)) await devBadge.click().catch(() => {});

  await customerTool(page, "Marketing and tax");
  const emailSection = page.getByRole("region", { name: "Email marketing" });
  await expect(emailSection.getByText("Not subscribed", { exact: true })).toBeVisible();

  await emailSection.getByRole("button", { name: "Update email consent", exact: true }).click();
  const emailDialog = page.getByRole("dialog", { name: "Update email consent" });
  await expect(emailDialog).toBeVisible();
  await expect(emailDialog.getByLabel("Email marketing")).toHaveValue("");
  const saveButton = emailDialog.getByRole("button", { name: "Save", exact: true });
  await expect(saveButton).toBeDisabled();

  const shotsDir = process.env.E2E_SHOTS_DIR;
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({ path: path.join(shotsDir, "consent-dialog-open-1440.png"), fullPage: false });
  }

  // Pressing Save (or submitting the form) without picking a state must never POST or record consent.
  await saveButton.click({ force: true });
  await emailDialog.getByLabel("Email marketing").press("Enter");
  await page.waitForTimeout(300);
  expect(consentPosts).toEqual([]);
  await expect(emailDialog).toBeVisible();

  const stillFreshRes = await request.get(`${ENGINE}/admin/v1/orgs/${fx.orgId}/customers/${created.id}`, {
    headers: { authorization: `Bearer ${fx.keys.owner}` },
  });
  expect(stillFreshRes.status()).toBe(200);
  const stillFresh = (await stillFreshRes.json()) as { emailMarketingConsent: { marketingState: string; consentUpdatedAt: string | null } };
  expect(stillFresh.emailMarketingConsent.marketingState).toBe("NOT_SUBSCRIBED");
  expect(stillFresh.emailMarketingConsent.consentUpdatedAt).toBeNull();

  // Choosing Subscribed requires an explicit confirmation step before any POST is sent.
  await emailDialog.getByLabel("Email marketing").selectOption("subscribed");
  await emailDialog.getByRole("button", { name: "Continue", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", { name: "Subscribe to marketing emails" });
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toContainText("Only do this if the customer agreed to receive marketing emails from your store.");
  await page.waitForTimeout(200);
  expect(consentPosts).toEqual([]);

  await confirmDialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect(emailDialog).toBeVisible();
  expect(consentPosts).toEqual([]);

  // Recording unsubscribed for a never-subscribed customer still works.
  await emailDialog.getByLabel("Email marketing").selectOption("unsubscribed");
  await emailDialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(emailDialog).toHaveCount(0);
  await expect(emailSection.getByText("Unsubscribed", { exact: true })).toBeVisible();
  expect(consentPosts).toEqual([{ state: "unsubscribed", source: "admin" }]);

  // Confirming Subscribe sends {"state":"subscribed","source":"admin"}.
  await emailSection.getByRole("button", { name: "Update email consent", exact: true }).click();
  await expect(emailDialog).toBeVisible();
  await expect(emailDialog.getByLabel("Email marketing")).toHaveValue("");
  await expect(emailDialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await emailDialog.getByLabel("Email marketing").selectOption("subscribed");
  await emailDialog.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(emailSection.getByText("Subscribed", { exact: true })).toBeVisible();
  expect(consentPosts).toEqual([
    { state: "unsubscribed", source: "admin" },
    { state: "subscribed", source: "admin" },
  ]);
});
