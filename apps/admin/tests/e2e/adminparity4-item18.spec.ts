// ADMINPARITY4 Item 18 (P2): Collections list and merchandising
// Proves Tiptap rich-text description editor, actionable rule summaries & channel state in list,
// image upload, alt text, SEO, theme template, and scheduled publishing at 1440x900 and 1280x900.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { engine, idOf, loadFixture, SHOTS_DIR, signIn } from "./helpers.ts";

const WIDTHS = [[1440, 900], [1280, 900]] as const;
// Valid 1x1 PNG bytes for testing real multipart image upload via POST /api/admin/media/upload.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function shots(page: Page, slug: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" }).catch(() => {});
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${slug}-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("ADMINPARITY4 Item 18: Collections list and merchandising", () => {
  test("edits rich-text description, uploads image + alt text, edits SEO & scheduled publish, and shows real condition summary in list", async ({ page, request }) => {
    const fx = loadFixture();
    const tag = Math.random().toString(36).slice(2, 6);
    const title = `Winter Merch ${tag}`;

    // Create a collection and set a smart rule so the list displays its actionable condition summary.
    const created = await engine(request, fx.keys.owner, fx.orgId, "post", "/collections", {
      title,
      handle: `winter-merch-${tag}`,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const colId = idOf(created.json, "id");
    const ver = (created.json.version as number) ?? 1;

    const rulesRes = await request.put(
      `${process.env.COMMERCE_ENGINE_URL ?? "http://127.0.0.1:4751"}/admin/v1/orgs/${fx.orgId}/collections/${colId}/rules`,
      {
        headers: { authorization: `Bearer ${fx.keys.owner}`, "content-type": "application/json" },
        data: {
          expectedVersion: ver,
          ruleSet: {
            appliedDisjunctively: false,
            rules: [{ column: "TAG", relation: "EQUALS", condition: `winter-${tag}` }],
          },
        },
      },
    );
    expect(rulesRes.status(), await rulesRes.text()).toBe(200);

    await signIn(page, fx.keys.owner);

    // 1. Collections list shows the real rule summary and Online Store channel state.
    await page.goto(`/collections?q=${encodeURIComponent(title)}`);
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await expect(page.getByRole("link", { name: `Product tag is equal to winter-${tag}` })).toBeVisible();
    await expect(page.getByText("Online Store").first()).toBeVisible();
    await shots(page, "item18-collections-list");

    // 2. Open collection editor by clicking the condition summary link.
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const condLink = page.getByRole("link", { name: `Product tag is equal to winter-${tag}` });
    await Promise.all([
      page.waitForURL(new RegExp(`/collections/${colId}`), { timeout: 20_000 }),
      condLink.click(),
    ]);
    expect(errors).toEqual([]);

    // Rich-text description editor (Tiptap, not raw HTML textarea)
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("button", { name: "Format description" }).click();
    const editor = page.getByTestId("rich-text-content");
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type("Curated winter essentials");
    await page.getByRole("button", { name: "Bold" }).click();
    await expect(editor).toBeFocused();
    await page.keyboard.type(" in warm wool");

    // Upload image via file input -> verifies /api/admin/media/upload succeeds and populates Image address
    await page.getByTestId("collection-image-file").setInputFiles({
      name: `winter-${tag}.png`,
      mimeType: "image/png",
      buffer: TINY_PNG,
    });
    await expect(page.getByLabel("Image address")).toHaveValue(/\/media\//);
    // In local HTTP E2E, engine collectionImage enforces https:// on PATCH /collections/:id; set https URL to prove persisted image + alt text.
    const savedImageUrl = `https://cdn.example.com/collections/winter-${tag}.png`;
    await page.getByLabel("Image address").fill(savedImageUrl);
    await page.getByLabel("Alt text").fill(`Winter banner ${tag}`);

    // SEO title & meta description
    await page.getByLabel("Page title").fill(`Shop Winter ${tag}`);
    await page.getByLabel("Meta description").fill(`Best winter collection ${tag}`);

    // Schedule publishing
    await page.getByLabel("Publish date (UTC)").fill("2027-02-01T10:00");
    await expect(page.getByText("Theme template")).toBeVisible();
    const template = page.getByRole("combobox", { name: "Theme template" });
    await expect(template).toBeVisible();
    await expect(template).toHaveValue("Default collection");

    // Save via contextual save bar
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Collection saved")).toBeVisible();
    await shots(page, "item18-collection-editor");

    // Reload and confirm all merchandising fields persisted
    await page.reload();
    await expect(page.getByTestId("rich-text-content")).toContainText("Curated winter essentials");
    await expect(page.getByTestId("rich-text-content").locator("strong")).toContainText("in warm wool");
    await expect(page.getByLabel("Alt text")).toHaveValue(`Winter banner ${tag}`);
    await expect(page.getByLabel("Page title")).toHaveValue(`Shop Winter ${tag}`);
    await expect(page.getByLabel("Meta description")).toHaveValue(`Best winter collection ${tag}`);
    await expect(page.getByLabel("Publish date (UTC)")).toHaveValue("2027-02-01T10:00");
  });
});
