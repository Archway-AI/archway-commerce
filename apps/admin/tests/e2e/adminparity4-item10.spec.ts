// ADMINPARITY4 Item 10 (P1): Customers > Segments
// Proves segment definition, live preview, empty results, save, reload + reopen, and live membership refresh when fixtures change,
// with screenshots at 1440x900 and 1280x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { engine, loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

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

test.describe("ADMINPARITY4 Item 10: Customers > Segments", () => {
  test("creates, previews (including empty results), saves, reopens after reload, and refreshes live membership", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = `seg${Math.random().toString(36).slice(2, 6)}`;
    const segName = `VIP Segment ${tag}`;

    // Create two synthetic customers; only c1 has the segment tag initially.
    const c1Email = `vip1.${tag}@example.com`;
    const c2Email = `vip2.${tag}@example.com`;
    const mk1 = await engine(request, fx.keys.owner, fx.orgId, "post", "/customers", {
      email: c1Email, firstName: "Grace", lastName: "Hopper", tags: [tag],
    });
    expect(mk1.status, JSON.stringify(mk1.json)).toBe(201);
    const c1Id = mk1.json.id as string;
    const mk2 = await engine(request, fx.keys.owner, fx.orgId, "post", "/customers", {
      email: c2Email, firstName: "Alan", lastName: "Turing", tags: ["other"],
    });
    expect(mk2.status, JSON.stringify(mk2.json)).toBe(201);
    const c2Id = mk2.json.id as string;
    const c2Version = (mk2.json.version as number) ?? 1;
    expect((await engine(request, fx.keys.owner, fx.orgId, "post", `/customers/${c1Id}/marketing-consent`, { state: "subscribed", source: "admin" })).status).toBe(200);
    expect((await engine(request, fx.keys.owner, fx.orgId, "post", `/customers/${c2Id}/marketing-consent`, { state: "subscribed", source: "admin" })).status).toBe(200);

    await signIn(page, fx.keys.staff);
    await page.goto("/segments");
    await expect(page.getByRole("heading", { name: "Customers", exact: true })).toBeVisible();

    // Open builder and verify empty results state first
    await page.getByTestId("create-segment-btn").click();
    const builder = page.getByTestId("segment-builder");
    await expect(builder).toBeVisible();
    await builder.getByLabel("Customer tag").fill(`nonexistent-${tag}`);
    await expect(page.getByTestId("segment-empty-results")).toBeVisible();

    // Define matching segment (subscribed + tag) and preview live
    await builder.getByLabel("Group name").fill(segName);
    await builder.getByRole("button", { name: "Add condition", exact: true }).click();
    await builder.getByRole("combobox", { name: "Filter field" }).last().click();
    await page.getByRole("option", { name: "Gets email" }).click();
    await expect(builder.getByRole("combobox", { name: "Email marketing status" })).toHaveText("Yes");
    await builder.getByLabel("Customer tag").fill(tag);
    await builder.getByText("For developers", { exact: true }).click();
    await expect(builder.getByTestId("segment-query-preview")).toContainText(`Customer has the tag “${tag}”`);
    await page.getByTestId("preview-segment-btn").click();
    await expect(page.getByTestId("segment-preview-results").locator(`a[href="/customers/${c1Id}"]`)).toHaveAttribute("title", c1Email);
    await expect(page.getByTestId("segment-preview-results").getByTitle(c2Email)).toHaveCount(0);
    await shots(page, "item10-segments-builder");

    // Save segment
    await page.getByTestId("save-segment-btn").click();
    await expect(page.getByRole("heading", { level: 1, name: segName })).toBeVisible();
    await expect(page.getByTestId("segments-banner")).toContainText(`Saved group "${segName}"`);

    // Reload and reopen the saved segment
    await page.goto("/segments");
    const savedTable = page.getByTestId("saved-segments-table");
    await expect(savedTable).toContainText(segName);
    await expect(savedTable).toContainText(`Customer has the tag “${tag}”`);
    await shots(page, "item10-segments-list");

    await savedTable.getByRole("button", { name: segName, exact: true }).click();
    await expect(page.getByTestId("segment-builder")).toBeVisible();
    await expect(page.getByTestId("segment-preview-results").locator(`a[href="/customers/${c1Id}"]`)).toHaveAttribute("title", c1Email);

    // Mutate customer c2 to add the segment tag via engine API, then click Preview & refresh
    const c2Current = await engine(request, fx.keys.owner, fx.orgId, "get", `/customers/${c2Id}`);
    const latestVersion = (c2Current.json.version as number) ?? c2Version;
    const patchRes = await request.patch(
      `${process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751"}/admin/v1/orgs/${fx.orgId}/customers/${c2Id}`,
      {
        headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
        data: { expectedVersion: latestVersion, tags: [tag] },
      },
    );
    expect(patchRes.status(), await patchRes.text()).toBe(200);

    await page.getByTestId("preview-segment-btn").click();
    await expect(page.getByTestId("segment-preview-results").locator(`a[href="/customers/${c1Id}"]`)).toHaveAttribute("title", c1Email);
    await expect(page.getByTestId("segment-preview-results").locator(`a[href="/customers/${c2Id}"]`)).toHaveAttribute("title", c2Email);
    await expect(page.getByTestId("segment-preview-results")).toContainText("2 customers match");
  });
});
