import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ENGINE, engine, idOf, loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

async function captureModes(page: Page, slug: string, viewports: readonly (readonly [number, number])[] = [[1440, 900], [1280, 900]]) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const mode of ["light", "dark"] as const) {
    await page.evaluate((m) => {
      document.documentElement.dataset.dsMode = m;
      document.documentElement.style.colorScheme = m;
    }, mode);
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}-${mode}.png`), fullPage: false });
    }
  }
  await page.evaluate(() => {
    document.documentElement.dataset.dsMode = "light";
    document.documentElement.style.colorScheme = "light";
  });
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("Collections and store settings", () => {
  test("1. Item 01: Collections titles link to editor (Tab+Enter), create lands on editor, returning keeps filtered list", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 7);

    const smartCol = await engine(request, fx.keys.owner, fx.orgId, "post", "/collections", {
      title: `TabTarget Smart ${tag}`,
      handle: `tabtarget-smart-${tag}`,
    });
    expect(smartCol.status).toBe(201);
    const smartId = idOf(smartCol.json, "id");
    const rulesRes = await request.put(`${ENGINE}/admin/v1/orgs/${fx.orgId}/collections/${smartId}/rules`, {
      headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
      data: { expectedVersion: smartCol.json.version, ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "never-match" }] } },
    });
    expect(rulesRes.status()).toBe(200);

    await signIn(page, fx.keys.owner);
    const filteredUrl = `/collections?kind=smart&q=${encodeURIComponent(tag)}`;
    await page.goto(filteredUrl);

    const titleLink = page.getByRole("link", { name: `TabTarget Smart ${tag}` });
    await expect(titleLink).toBeVisible();
    await captureModes(page, "01-collections-index-links");

    // Keyboard activation: focus the link via focus/Tab and press Enter
    await titleLink.focus();
    await expect(titleLink).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/collections/${smartId}\\?returnTo=`));
    await expect(page.getByRole("heading", { name: `TabTarget Smart ${tag}` })).toBeVisible();

    // Returning via breadcrumb keeps the exact filtered list
    await page.getByRole("banner").getByRole("link", { name: "Collections", exact: true }).click();
    await expect(page).toHaveURL(/\/collections\?/);
    await expect(page).toHaveURL(/kind=smart/);
    await expect(page).toHaveURL(new RegExp(`q=${tag}`));

    // Creating a new collection lands on its detail editor
    await page.getByRole("link", { name: "Create collection" }).first().click();
    await expect(page).toHaveURL(/\/collections\/new/);
    await page.getByLabel("Title").fill(`Created Direct ${tag}`);
    await page.getByRole("button", { name: "Save collection" }).click();
    await expect(page).toHaveURL(/\/collections\/[0-9a-f-]+/);
    await expect(page.getByRole("heading", { name: `Created Direct ${tag}` })).toBeVisible();
    await captureModes(page, "01-collections-created-editor");
  });

  test("2. Item 03: Collections server-side sort, search, and filter before paging (21+ collections)", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 6);
    const futureIso = new Date(Date.now() + 14 * 86_400_000).toISOString();

    // Seed 22 collections so total exceeds 1 page (20 rows)
    for (let i = 0; i < 22; i++) {
      const letter = String.fromCharCode(65 + ((i * 5) % 24));
      const title = i === 21
        ? `Zzz Beacon Past Page One ${tag}`
        : `${letter} W2 Collection ${String(i + 1).padStart(2, "0")} ${tag}`;
      const res = await engine(request, fx.keys.owner, fx.orgId, "post", "/collections", {
        title,
        handle: `w2-col-${tag}-${i + 1}`,
        ...(i % 7 === 0 ? { publishDate: futureIso } : {}),
      });
      expect(res.status).toBe(201);
      if (i % 4 === 0) {
        const cid = idOf(res.json, "id");
        const r = await request.put(`${ENGINE}/admin/v1/orgs/${fx.orgId}/collections/${cid}/rules`, {
          headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
          data: { expectedVersion: res.json.version, ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: `tag-${tag}` }] } },
        });
        expect(r.status()).toBe(200);
      }
    }

    await signIn(page, fx.keys.owner);
    await page.goto("/collections");

    // Search finds the 22nd collection (past page 1) immediately
    const searchBox = page.getByPlaceholder("Search and filter");
    await searchBox.fill(`Beacon Past Page One ${tag}`);
    await searchBox.press("Enter");
    await expect(page.getByRole("link", { name: `Zzz Beacon Past Page One ${tag}` })).toBeVisible();

    // Clear search and test reverse sort across pages
    await page.goto("/collections");
    await page.getByRole("button", { name: "Sort" }).click();
    await page.getByRole("menuitem", { name: /^Title/ }).click();
    await expect(page).toHaveURL(/sort=title_desc/);

    const readTitles = async () => page.getByRole("main").locator("tbody tr td:nth-child(2) a").allTextContents();
    const enginePage1 = await engine(request, fx.keys.owner, fx.orgId, "get", "/collections?first=20&sort=title_desc");
    expect(enginePage1.status).toBe(200);
    const expectedPage1 = (enginePage1.json.collections as { title: string }[]).map((c) => c.title);
    const nextCursor = (enginePage1.json.pageInfo as { nextCursor: string | null } | undefined)?.nextCursor;
    expect(nextCursor).toBeTruthy();

    const page1 = await readTitles();
    expect(page1.length).toBe(20);
    expect(page1[0]).toContain(`Zzz Beacon Past Page One ${tag}`);
    expect(page1).toEqual(expectedPage1);

    await captureModes(page, "02-collections-sorted-21plus");

    // Move to page 2 -> sort=title_desc preserved and matches the engine's exact sorted pagination
    await page.getByRole("link", { name: /Next/i }).click();
    await expect(page).toHaveURL(/sort=title_desc/);
    await expect(page).toHaveURL(/cursor=/);
    const enginePage2 = await engine(request, fx.keys.owner, fx.orgId, "get", `/collections?first=20&sort=title_desc&after=${encodeURIComponent(nextCursor!)}`);
    expect(enginePage2.status).toBe(200);
    const expectedPage2 = (enginePage2.json.collections as { title: string }[]).map((c) => c.title);

    const page2 = await readTitles();
    expect(page2.length).toBeGreaterThanOrEqual(2);
    expect(page2).toEqual(expectedPage2);

    // Every synthetic collection starts with a distinct uppercase ASCII letter (A..X, Z), so descending order across them is collation-invariant.
    const syntheticAcrossPages = [...page1, ...page2].filter((t) => t.endsWith(tag));
    const page2Cursor = (enginePage2.json.pageInfo as { nextCursor: string | null } | undefined)?.nextCursor ?? null;
    if (page2Cursor === null) {
      expect(syntheticAcrossPages.length).toBe(22);
    } else {
      expect(syntheticAcrossPages.length).toBeGreaterThanOrEqual(20);
    }
    for (let i = 1; i < syntheticAcrossPages.length; i++) {
      expect(syntheticAcrossPages[i - 1]!.charCodeAt(0)).toBeGreaterThan(syntheticAcrossPages[i]!.charCodeAt(0));
    }

    // Status tab (Scheduled) preserves sort
    await page.getByRole("tab", { name: "Scheduled" }).click();
    await expect(page).toHaveURL(/status=scheduled/);
    await expect(page).toHaveURL(/sort=title_desc/);
    await expect(page.locator("tbody tr").first()).toContainText("Scheduled");

    // Save sorted view and restore it
    await page.getByRole("button", { name: "Save as view" }).click();
    await page.getByLabel("View name").fill(`Scheduled desc ${tag}`);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("tab", { name: `Scheduled desc ${tag}` })).toBeVisible();
    await page.goto("/collections");
    await page.getByRole("tab", { name: `Scheduled desc ${tag}` }).click();
    await expect(page).toHaveURL(/status=scheduled/);
    await expect(page).toHaveURL(/sort=title_desc/);
  });

  test("3. Items 08-09: Smart rules preview (exact boundary prices), immediate vs Save/Discard, and partial-failure recovery", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 7);

    // Seed two-rule price fixture including exact boundary prices ($25.00 and $50.00)
    const fixtures = [
      { title: `Bound Below ${tag}`, handle: `bb-${tag}`, priceMinor: 2499, status: "active" },
      { title: `Bound Exact25 ${tag}`, handle: `be25-${tag}`, priceMinor: 2500, status: "active" },
      { title: `Bound MidActive ${tag}`, handle: `bm35-${tag}`, priceMinor: 3500, status: "active" },
      { title: `Bound MidDraft ${tag}`, handle: `bd49-${tag}`, priceMinor: 4999, status: "draft" },
      { title: `Bound Exact50 ${tag}`, handle: `be50-${tag}`, priceMinor: 5000, status: "active" },
    ];
    for (const f of fixtures) {
      const r = await engine(request, fx.keys.owner, fx.orgId, "post", "/products", {
        title: f.title,
        handle: f.handle,
        status: f.status,
        tags: [`pf-${tag}`],
        variants: [{ priceMinor: f.priceMinor, sku: `PF-${f.handle}` }],
      });
      expect(r.status).toBe(201);
    }

    const col = await engine(request, fx.keys.owner, fx.orgId, "post", "/collections", {
      title: `Scope Demo ${tag}`,
      handle: `scope-demo-${tag}`,
    });
    expect(col.status).toBe(201);
    const colId = idOf(col.json, "id");

    await signIn(page, fx.keys.owner);
    await page.goto(`/collections/${colId}`);

    // Manual collection clearly communicates immediate membership save vs Save/Discard details scope
    await expect(page.getByTestId("collection-membership-scope")).toContainText("saves immediately");

    // Dirty title shows SaveBar with scope note
    const titleInput = page.locator("#collection-title");
    await titleInput.fill(`Unsaved Title ${tag}`);
    await expect(page.getByTestId("save-bar")).toBeVisible();
    await expect(page.getByTestId("save-bar-note")).toContainText("save immediately");

    // Add a product manually -> commits immediately; Discard reverts ONLY title, product remains!
    await page.getByRole("button", { name: "Add products" }).click();
    const picker = page.getByRole("dialog", { name: "Add products" });
    await picker.getByLabel(`Select Bound MidActive ${tag}`).check();
    await picker.getByRole("button", { name: /^Add/ }).click();
    await expect(page.getByText(/saved immediately/i)).toBeVisible();

    await page.getByTestId("save-bar").getByRole("button", { name: "Discard" }).click();
    await expect(titleInput).toHaveValue(`Scope Demo ${tag}`);
    await expect(page.getByRole("list", { name: "Products in this collection" })).toContainText(`Bound MidActive ${tag}`);

    // Switch to Smart mode with 3 rules (tag + >25 + <50) and verify exact boundary preview
    await page.getByRole("radio", { name: /Smart/ }).check();
    await expect(page.getByTestId("collection-source-scope")).toContainText("Single automatic rule source");

    await page.getByLabel("Condition 1 column").selectOption("TAG");
    await page.getByLabel("Condition 1 value").fill(`pf-${tag}`);

    await page.getByRole("button", { name: "Add another condition" }).click();
    await page.getByLabel("Condition 2 column").selectOption("VARIANT_PRICE");
    await page.getByLabel("Condition 2 relation").selectOption("GREATER_THAN");
    await page.getByLabel("Condition 2 value").fill("25");

    await page.getByRole("button", { name: "Add another condition" }).click();
    await page.getByLabel("Condition 3 column").selectOption("VARIANT_PRICE");
    await page.getByLabel("Condition 3 relation").selectOption("LESS_THAN");
    await page.getByLabel("Condition 3 value").fill("50");

    const preview = page.getByTestId("collection-rules-preview");
    await expect(preview).toContainText("2 matching products");
    await expect(preview).toContainText(`Bound MidActive ${tag}`);
    await expect(preview).toContainText(`Bound MidDraft ${tag}`);
    await expect(preview).not.toContainText(`Bound Exact25 ${tag}`);
    await expect(preview).not.toContainText(`Bound Exact50 ${tag}`);

    // Filter preview by status = active -> shows only Active matching product
    await page.getByLabel("Filter preview by product status").selectOption("active");
    await expect(preview).toContainText("1 matching product");
    await expect(preview).toContainText(`Bound MidActive ${tag}`);
    await expect(preview).not.toContainText(`Bound MidDraft ${tag}`);
    await page.getByLabel("Filter preview by product status").selectOption("");
    await expect(preview).toContainText("2 matching products");

    await captureModes(page, "03-collection-rules-preview");

    // Partial failure (Item 09): edit metadata + rules, fail PUT /rules once after PATCH succeeds
    await titleInput.fill(`Committed Title ${tag}`);
    await page.route(`**/api/inv/collections/${colId}/rules`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated rules failure" }) }),
    );
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();

    const partialAlert = page.getByTestId("collection-partial-failure");
    await expect(partialAlert).toBeVisible();
    await expect(partialAlert).toContainText("Collection details were saved, but updating the conditions failed.");
    await expect(partialAlert).toContainText("Simulated rules failure");
    await captureModes(page, "03-collection-partial-failure");

    // Retry conditions after unrouting -> succeeds without losing unsaved rules
    await page.unroute(`**/api/inv/collections/${colId}/rules`);
    await partialAlert.getByRole("button", { name: "Retry conditions" }).click();
    await expect(partialAlert).toHaveCount(0);
    await expect(page.getByText("Collection saved")).toBeVisible();

    // Reload proves both committed metadata and retried smart rules persisted
    await page.reload();
    await expect(titleInput).toHaveValue(`Committed Title ${tag}`);
    await expect(page.getByRole("list", { name: "Products in this collection" })).toContainText(`Bound MidActive ${tag}`);
    await expect(page.getByRole("list", { name: "Products in this collection" })).toContainText(`Bound MidDraft ${tag}`);

    // Scope of Discard after partial failure: new title stays, unsaved rule change reverts
    await titleInput.fill(`Title Kept After Discard ${tag}`);
    await page.getByLabel("Condition 2 value").fill("40");
    await page.route(`**/api/inv/collections/${colId}/rules`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Rules still failing" }) }),
    );
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(partialAlert).toBeVisible();
    await page.unroute(`**/api/inv/collections/${colId}/rules`);

    await page.getByTestId("save-bar").getByRole("button", { name: "Discard" }).click();
    await expect(partialAlert).toHaveCount(0);
    await expect(titleInput).toHaveValue(`Title Kept After Discard ${tag}`);
    await expect(page.getByLabel("Condition 2 value")).toHaveValue("25");
  });

  test("4. Item 13: Settings Policies routed editor with direct Save, Cancel, overwrite protection, and storefront readback", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 7);

    await signIn(page, fx.keys.owner);
    await page.goto("/settings/policies");
    await page.getByRole("link", { name: /Shipping policy/ }).click();
    await expect(page).toHaveURL(/\/settings\/policies\/shipping_policy$/);

    const saveBtn = page.locator("section").getByRole("button", { name: "Save", exact: true });
    await expect(saveBtn).toBeDisabled();

    // Edit via HTML toggle, then Cancel restores clean state
    await page.getByRole("button", { name: "Show HTML" }).click();
    const htmlBox = page.getByRole("textbox", { name: "Shipping policy text HTML" });
    await htmlBox.fill(`<p>Draft cancel test ${tag}</p>`);
    await expect(page.getByTestId("policy-publish-status")).toHaveText("Unsaved changes");
    await expect(saveBtn).toBeEnabled();
    await page.locator("section").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(saveBtn).toBeDisabled();

    // Overwrite protection: update out-of-band before saving in UI
    await htmlBox.fill(`<p>Final shipping policy ${tag}</p>`);
    const concurrent = await request.put(`${ENGINE}/admin/v1/orgs/${fx.orgId}/policies`, {
      headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
      data: { type: "SHIPPING_POLICY", body: `<p>Concurrent edit ${tag}</p>` },
    });
    expect(concurrent.status()).toBe(200);

    await saveBtn.click();
    const overwriteWarn = page.getByTestId("policy-overwrite-warning");
    await expect(overwriteWarn).toBeVisible();
    await captureModes(page, "04-settings-policy-editor");

    await overwriteWarn.getByRole("button", { name: "Overwrite and save" }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(page.getByTestId("policy-publish-status")).toHaveText("Published");

    // Reload readback
    await page.reload();
    await page.getByRole("button", { name: "Show HTML" }).click();
    await expect(page.getByRole("textbox", { name: "Shipping policy text HTML" })).toHaveValue(`<p>Final shipping policy ${tag}</p>`);

    // Storefront GraphQL readback
    const sfRes = await request.post(`${ENGINE}/api/2026-10/graphql.json`, {
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": fx.storefrontToken },
      data: { query: "{ shop { shippingPolicy { body } } }" },
    });
    expect(sfRes.status()).toBe(200);
    const sfJson = (await sfRes.json()) as { data?: { shop?: { shippingPolicy?: { body?: string } } } };
    expect(sfJson.data?.shop?.shippingPolicy?.body).toContain(`Final shipping policy ${tag}`);
  });

  test("5. Item 14: Settings Shipping subpage entries, back links, conflicting zone/rate validation, and persistence", async ({ page }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 6);

    await signIn(page, fx.keys.owner);
    await page.goto("/settings?section=shipping");
    await expect(page.getByRole("heading", { name: "Shipping and delivery", level: 1 })).toBeVisible();

    // Check every subpage entry has a back link to Shipping and delivery
    for (const [linkName, expectedUrl] of [
      [/Pickup in store/, /\/settings\/shipping\/pickup$/],
      [/Local delivery/, /\/settings\/local-delivery$/],
      [/Packing slips/, /\/settings\/packing-slips$/],
      [/General profile/, /\/settings\/shipping\/profiles\/general$/],
    ] as const) {
      await page.goto("/settings?section=shipping");
      await page.locator("main").getByRole("link", { name: linkName }).click();
      await expect(page).toHaveURL(expectedUrl);
      await expect(page.getByRole("banner").getByRole("link", { name: "Shipping and delivery", exact: true })).toHaveAttribute("href", "/settings?section=shipping");
    }

    // Create a zone, reject a conflicting country zone, reject an inverted price rate, then save valid rate
    await page.getByRole("button", { name: "Create zone" }).click();
    const zDialog = page.getByRole("dialog", { name: "Create shipping zone" });
    await zDialog.getByLabel("Zone name").fill(`Zone Alpha ${tag}`);
    await zDialog.getByLabel("Countries").fill("GB, IE");
    await zDialog.getByRole("button", { name: "Create zone" }).click();
    await expect(zDialog).toBeHidden();
    await expect(page.getByText(`Zone Alpha ${tag}`)).toBeVisible();

    // Conflicting country (GB already covered by active Zone Alpha)
    await page.getByRole("button", { name: "Create zone" }).click();
    const conflictDialog = page.getByRole("dialog", { name: "Create shipping zone" });
    await conflictDialog.getByLabel("Zone name").fill(`Zone Conflict ${tag}`);
    await conflictDialog.getByLabel("Countries").fill("GB, FR");
    await conflictDialog.getByRole("button", { name: "Create zone" }).click();
    await expect(conflictDialog.getByRole("alert")).toContainText("already covered by another active shipping zone");
    await conflictDialog.getByRole("button", { name: "Cancel" }).click();

    // Add rate with inverted order price range -> rejected; valid range -> saved
    const zoneCard = page.locator("div.rounded-\\[var\\(--radius-md\\)\\]", { hasText: `Zone Alpha ${tag}` }).first();
    await zoneCard.getByRole("button", { name: "Add rate" }).click();
    const rDialog = page.getByRole("dialog", { name: "Add rate" });
    await rDialog.getByLabel("Rate name").fill(`Express ${tag}`);
    await rDialog.getByLabel(/Price \(/).fill("12.00");
    await rDialog.getByLabel("Conditions").selectOption("price");
    await rDialog.getByLabel(/Minimum order price/).fill("100");
    await rDialog.getByLabel(/Maximum order price/).fill("50");
    await rDialog.getByRole("button", { name: "Add rate" }).click();
    await expect(rDialog.getByRole("alert")).toContainText("Minimum order price cannot exceed maximum order price");

    await rDialog.getByLabel(/Minimum order price/).fill("25");
    await rDialog.getByLabel(/Maximum order price/).fill("100");
    await rDialog.getByRole("button", { name: "Add rate" }).click();
    await expect(rDialog).toBeHidden();
    await expect(page.getByText(`Express ${tag}`)).toBeVisible();

    await captureModes(page, "05-settings-shipping-general");
    await page.reload();
    await expect(page.getByText(`Express ${tag}`)).toBeVisible();
  });

  test("6. Item 15: Separate Staff/Roles (/users) from API Keys (/keys), owner vs staff access and denied links", async ({ page }) => {
    const fx = loadFixture();

    // Owner view
    await signIn(page, fx.keys.owner);
    await page.goto("/settings/general");
    const usersNavLink = page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Users and permissions" });
    await expect(usersNavLink).toHaveAttribute("href", "/users");
    await usersNavLink.click();
    await expect(page).toHaveURL(/\/users$/);

    await expect(page.getByTestId("store-scope-card")).toContainText("Archway Goods");
    await expect(page.getByTestId("store-scope-card")).toContainText("Olive Owner (Owner)");
    const staffTable = page.getByTestId("staff-table");
    await expect(staffTable).toContainText("Olive Owner");
    await expect(staffTable).toContainText("Sam Staff");
    await expect(staffTable).not.toContainText("Ops Bot");
    await captureModes(page, "06-users-roles-owner");

    // Cross-link to API and agent keys (/keys)
    await page.getByRole("link", { name: "Manage API and agent keys" }).click();
    await expect(page).toHaveURL(/\/keys$/);
    await expect(page.getByTestId("keys-scope-note")).toContainText("Users and permissions");
    await expect(page.getByTestId("keys-table")).toContainText("Ops Bot");
    await captureModes(page, "06-api-keys-owner");

    // Staff view: no owner-only links in menu or API-access, informative denied notice on direct navigation
    await signIn(page, fx.keys.staff);
    await page.goto("/settings/general");
    await expect(page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Users and permissions" })).toHaveCount(0);

    await page.goto("/settings/archway/api-access");
    await expect(page.getByRole("link", { name: "Manage API and agent keys" })).toHaveCount(0);
    await expect(page.getByTestId("owner-only-note")).toContainText("Only a store owner");

    await page.goto("/users");
    const denied = page.getByTestId("owner-access-denied");
    await expect(denied).toBeVisible();
    await expect(denied).toContainText("Owner access required");
    await expect(denied).toContainText("Sam Staff (Staff)");
    await expect(denied).toContainText("Archway Goods");
    await captureModes(page, "06-users-denied-staff");

    await denied.getByRole("link", { name: "Return to General settings" }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
  });

  test("7. Open 0.2.0 proofs: Webhooks native Event selector + Create/Send-test, Locations real keystroke-to-submit, 640px narrow Settings", async ({ page }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 7);

    await signIn(page, fx.keys.owner);

    // 7a. Webhooks: blank validation, native Event selector, Create, detail + Send test notification
    await page.goto("/settings/notifications/webhooks");
    await page.getByRole("button", { name: "Create webhook" }).first().click();
    const whDialog = page.getByRole("dialog", { name: "Create webhook" });
    // Blank required fields keep Create disabled (item 43); choosing an event alone does not enable it, the URL does.
    const whSubmit = whDialog.getByRole("button", { name: "Create webhook" });
    await expect(whSubmit).toBeDisabled();

    const eventInput = whDialog.getByRole("combobox", { name: "Event" });
    await eventInput.click();
    await eventInput.fill("products/update");
    await eventInput.press("Enter");
    await expect(eventInput).toHaveValue("products/update");
    await expect(whSubmit).toBeDisabled();
    const hookUrl = `https://example.com/hooks/adminparity2-${tag}`;
    await whDialog.getByLabel("URL").fill(hookUrl);
    await expect(whSubmit).toBeEnabled();
    await whSubmit.click();
    await expect(whDialog).toBeHidden();

    const hookRow = page.getByRole("row").filter({ hasText: hookUrl }).first();
    await expect(hookRow).toBeVisible();
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: hookUrl }).first()).toBeVisible();

    // Open webhook detail and click Send test notification
    await page.getByRole("row").filter({ hasText: hookUrl }).first().getByRole("link").first().click();
    await expect(page).toHaveURL(/\/settings\/notifications\/webhooks\?subscription=/);
    await page.getByRole("button", { name: "Send test notification" }).click();
    await expect(page.getByRole("status").filter({ hasText: /Test notification sent .* answered 200/i })).toBeVisible();
    await captureModes(page, "07-webhooks-detail-sendtest");

    // 7b. Locations modal: real keystroke-to-submit + list refresh + reload persistence
    await page.goto("/settings/locations");
    await page.getByRole("button", { name: "Add location" }).click();
    const locDialog = page.getByRole("dialog", { name: "Add location" });
    const locName = `Parity QA - Offline fulfillment - ${tag}`;
    const nameInput = locDialog.getByLabel("Location name");
    await nameInput.click();
    await nameInput.pressSequentially(locName);
    await locDialog.getByLabel("Country/region").selectOption("US");
    const fulfillCheckbox = locDialog.getByLabel("Fulfill online orders from this location");
    if (await fulfillCheckbox.isChecked()) await fulfillCheckbox.uncheck();
    await locDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(locDialog.getByText("Location added.")).toBeVisible();
    await locDialog.getByRole("button", { name: "Done" }).click();
    await expect(locDialog).toBeHidden();

    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();
    await captureModes(page, "07-locations-refreshed");
    await page.reload();
    await expect(page.getByRole("link", { name: new RegExp(locName) })).toBeVisible();

    // 7c. 640px narrow Settings index / nested detail / back navigation
    await page.setViewportSize({ width: 640, height: 900 });
    await page.goto("/orders");
    await page.goto("/settings");
    const settingsNav = page.getByRole("navigation", { name: "Settings", exact: true });
    await expect(settingsNav).toBeVisible();
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    await captureModes(page, "07-settings-narrow-index", [[640, 900]]);

    await page.setViewportSize({ width: 640, height: 900 });
    await settingsNav.getByRole("link", { name: "Locations", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/locations$/);
    await expect(settingsNav).toBeHidden();
    await expect(page.getByRole("heading", { name: "Locations", level: 1 })).toBeVisible();
    const narrowBack = page.getByRole("banner").getByRole("link", { name: "Back to Settings", exact: true });
    await expect(narrowBack).toBeVisible();
    await expect(narrowBack).toHaveAttribute("href", "/settings?selected=locations");
    await captureModes(page, "07-settings-narrow-locations", [[640, 900]]);

    await page.setViewportSize({ width: 640, height: 900 });
    await narrowBack.click();
    await expect(page).toHaveURL(/\/settings\?selected=locations$/);
    await expect(settingsNav).toBeVisible();
    await expect(settingsNav.getByRole("link", { name: "Locations", exact: true })).toHaveAttribute("aria-current", "page");
  });
});
