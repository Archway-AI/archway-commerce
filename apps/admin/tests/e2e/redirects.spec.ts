import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect as baseExpect, test, type Page } from "@playwright/test";
import { ENGINE, loadFixture, SHOTS_DIR } from "./helpers";

const expect = baseExpect.configure({ timeout: 30_000 });
const ORIGIN = process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3751";

test.use({ viewport: { width: 1440, height: 900 }, trace: "off" });
test.describe.configure({ timeout: 240_000 });
test.beforeEach(async ({ page }) => {
  const session = await page.request.post("/api/auth/sign-in", {
    headers: { origin: ORIGIN },
    data: { key: loadFixture().keys.owner },
  });
  expect(session.status()).toBe(200);
});

async function createRedirect(page: Page, from: string, to: string) {
  const response = await page.request.post("/api/admin/redirects", {
    headers: { origin: ORIGIN },
    data: { path: from, target: to },
  });
  expect(response.status()).toBe(201);
  return await response.json() as { id: string; version: number };
}

type Redirect = { path: string; target: string };
type StorefrontResponse = {
  errors?: unknown[];
  data: { urlRedirects: { nodes: Redirect[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
};

async function storefront(page: Page, query: string) {
  const nodes: Redirect[] = [];
  let after: string | null = null;
  do {
    const response = await page.request.post(`${ENGINE}/api/2026-10/graphql.json`, {
      headers: { "X-Shopify-Storefront-Access-Token": loadFixture().storefrontToken },
      data: { query: `query Redirects($query: String!, $after: String) {
        urlRedirects(first: 250, after: $after, query: $query) { nodes { path target } pageInfo { hasNextPage endCursor } }
      }`, variables: { query, after } },
    });
    expect(response.status()).toBe(200);
    const body: StorefrontResponse = await response.json();
    expect(body.errors).toBeUndefined();
    const connection = body.data.urlRedirects;
    nodes.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    expect(connection.pageInfo.endCursor).toBeTruthy();
    expect(connection.pageInfo.endCursor).not.toBe(after);
    after = connection.pageInfo.endCursor;
  } while (after);
  return nodes;
}

async function screenshot(page: Page, name: string) {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await page.screenshot({ path: path.join(SHOTS_DIR, `redirects-${name}-1440.png`) });
}

async function downloadCsv(page: Page, scope: "All redirects" | "Current filter") {
  await page.getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export redirects" });
  await dialog.getByLabel(scope, { exact: true }).check();
  const download = page.waitForEvent("download");
  await dialog.getByRole("link", { name: "Export CSV" }).click();
  const file = await (await download).path();
  if (!file) throw new Error("The redirect CSV download has no file");
  return (await readFile(file, "utf8")).replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
}

test("a merchant edits a redirect, filters by date, exports the view, and bulk deletes two redirects", async ({ page }) => {
  const prefix = `/spring-${Date.now().toString(36)}`;
  const old = `${prefix}-catalog`;
  const updated = `${prefix}-lookbook`;
  const remove = [`${prefix}-clearance`, `${prefix}-outlet`];
  await createRedirect(page, old, "/collections/all");
  for (const from of remove) await createRedirect(page, from, "/collections/sale");
  await page.goto("/content/redirects?q=" + encodeURIComponent(prefix));
  const row = page.getByRole("row").filter({ hasText: old });
  await row.getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit URL redirect" });
  await edit.getByLabel("Redirect from").fill(updated);
  await edit.getByLabel("Redirect to").fill("/collections/spring");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByText(updated, { exact: true })).toBeVisible();
  expect(await storefront(page, `path:${old}`)).toEqual([]);
  expect(await storefront(page, `path:${updated}`)).toEqual([{ path: updated, target: "/collections/spring" }]);

  await screenshot(page, "list");
  const date = "Created on or before (UTC)";
  await page.getByRole("button", { name: "Add filter" }).click();
  await page.getByRole("menuitem", { name: date }).click();
  await page.getByLabel(date, { exact: true }).fill("2001-01-01");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByText(updated, { exact: true })).toHaveCount(0);
  const filtered = await downloadCsv(page, "Current filter");
  expect(filtered.map(line => line.replaceAll('"', ''))).toEqual(["Redirect from,Redirect to"]);
  const all = await downloadCsv(page, "All redirects");
  expect(all.map(line => line.replaceAll('"', ''))).toContain(`${updated},/collections/spring`);

  await page.goto("/content/redirects?q=" + encodeURIComponent(prefix));
  for (const from of remove) await page.getByRole("checkbox", { name: `Select redirect ${from}`, exact: true }).check();
  await page.getByRole("button", { name: "Delete redirects", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete redirects" });
  await expect(confirm).toContainText("2");
  await screenshot(page, "bulk-delete");
  await confirm.getByRole("button", { name: "Delete redirects", exact: true }).click();
  await expect(confirm).toBeHidden();
  for (const from of remove) await expect(page.getByText(from, { exact: true })).toHaveCount(0);
  expect(await storefront(page, prefix)).toEqual([{ path: updated, target: "/collections/spring" }]);
});

test("a stale redirect edit keeps the merchant's draft", async ({ page }) => {
  const from = `/archive-${Date.now().toString(36)}`;
  const item = await createRedirect(page, from, "/pages/original");
  await page.goto("/content/redirects?q=" + encodeURIComponent(from));
  await page.getByRole("row").filter({ hasText: from }).getByRole("button", { name: "Edit", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit URL redirect" });
  await edit.getByLabel("Redirect from").fill(`${from}-draft`);
  await edit.getByLabel("Redirect to").fill("/pages/draft");
  const concurrent = await page.request.patch(`/api/admin/redirects/${item.id}`, {
    headers: { origin: new URL(page.url()).origin },
    data: { expectedVersion: item.version, target: "/pages/current" },
  });
  expect(concurrent.status()).toBe(200);
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  await expect(edit.getByRole("alert")).toContainText(/changed since you opened it|version conflict/i);
  await expect(edit.getByLabel("Redirect from")).toHaveValue(`${from}-draft`);
  await expect(edit.getByLabel("Redirect to")).toHaveValue("/pages/draft");
  expect(await storefront(page, `path:${from}`)).toEqual([{ path: from, target: "/pages/current" }]);
  await screenshot(page, "conflict");
  await edit.getByRole("button", { name: "Review current redirect" }).click();
  await expect(edit.getByText("Currently saved redirect")).toBeVisible();
  await expect(edit.getByLabel("Redirect to")).toHaveValue("/pages/draft");
  await edit.getByRole("button", { name: "Save", exact: true }).click();
  const saved = page.getByRole("row").filter({ hasText: `${from}-draft` });
  await expect(saved).toContainText("/pages/draft");
  expect(await storefront(page, from)).toEqual([{ path: `${from}-draft`, target: "/pages/draft" }]);
  await saved.getByRole("button", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete redirect" });
  await confirm.getByRole("button", { name: "Delete redirect" }).click();
  await expect(confirm).toBeHidden();
  await expect(saved).toHaveCount(0);
  expect(await storefront(page, from)).toEqual([]);
});

test("a merchant previews 1,001 CSV rows and publishes the 1,000 valid redirects to Storefront", async ({ page }) => {
  test.setTimeout(20 * 60_000);
  const prefix = `/summer-${Date.now().toString(36)}`;
  const valid = Array.from({ length: 1000 }, (_, i) => ({ path: `${prefix}-${i + 1}`, target: `/products/item-${i + 1}` }));
  const csv = ["Redirect from,Redirect to", "", "/cart,/collections/all", ...valid.map(row => `${row.path},${row.target}`)].join("\r\n");
  await page.goto("/content/redirects");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import redirects" });
  await dialog.getByLabel("CSV file").setInputFiles({ name: "summer.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const invalid = dialog.getByRole("row").filter({ hasText: "/cart" });
  await expect(invalid).toContainText(/reserved/i);
  await expect(invalid.getByRole("cell").first()).toHaveText("3");
  expect(await storefront(page, prefix)).toEqual([]);
  await screenshot(page, "preview");
  await dialog.getByRole("button", { name: "Import valid rows" }).click();
  await expect(page.getByText(/1,?000 created, 1 skipped, 0 failed\./)).toBeVisible({ timeout: 18 * 60_000 });
  const imported = await storefront(page, prefix);
  expect(imported.sort((a, b) => a.path.localeCompare(b.path))).toEqual(valid.sort((a, b) => a.path.localeCompare(b.path)));
  expect(await storefront(page, "path:/cart")).toEqual([]);
  await screenshot(page, "imported");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search", exact: true });
  await search.fill(prefix);
  await search.press("Enter");
  await expect(page).toHaveURL(url => url.searchParams.get("q") === prefix);
  const downloaded = await downloadCsv(page, "Current filter");
  expect(downloaded.shift()?.replaceAll('"', "")).toBe("Redirect from,Redirect to");
  expect(downloaded.map(line => line.replaceAll('"', "")).sort())
    .toEqual(valid.map(row => `${row.path},${row.target}`).sort());
});

test("a redirect created after preview fails only that CSV row", async ({ page }) => {
  const prefix = `/autumn-${Date.now().toString(36)}`;
  const existing = `${prefix}-offers`;
  const available = `${prefix}-new`;
  const csv = `Redirect from,Redirect to\r\n${existing},/collections/sale\r\n${available},/collections/new`;
  await page.goto("/content/redirects");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import redirects" });
  await dialog.getByLabel("CSV file").setInputFiles({ name: "offers.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(dialog.getByRole("status")).toContainText("2 ready to import");
  await createRedirect(page, existing, "/pages/current");
  await dialog.getByRole("button", { name: "Import valid rows" }).click();
  await expect(dialog.getByRole("status")).toContainText("1 created, 0 skipped, 1 failed.");
  const nodes = await storefront(page, prefix);
  expect(nodes).toEqual([
    { path: existing, target: "/pages/current" },
    { path: available, target: "/collections/new" },
  ]);
});

test("a CSV with a stray % and a spaced path imports both rows and shows each warning, not an error", async ({ page }) => {
  const suffix = Date.now().toString(36);
  const percent = `/100%-off-${suffix}`;
  const spaced = `/spring sale-${suffix}`;
  const csv = `Redirect from,Redirect to\r\n${percent},/collections/sale\r\n${spaced},/collections/spring`;
  await page.goto("/content/redirects");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import redirects" });
  await dialog.getByLabel("CSV file").setInputFiles({ name: "legacy.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(dialog.getByRole("status")).toContainText("2 ready to import. 0 will be skipped.");
  await expect(dialog.getByRole("row").filter({ hasText: percent })).toContainText(/Ready.*not a UTF-8 escape/);
  await expect(dialog.getByRole("row").filter({ hasText: spaced })).toContainText(/Ready.*contains a space/);
  await screenshot(page, "preview-warnings");
  await dialog.getByRole("button", { name: "Import valid rows" }).click();
  await expect(dialog.getByRole("status")).toContainText("2 created, 0 skipped, 0 failed.");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await page.goto("/content/redirects?q=" + encodeURIComponent(suffix));
  await expect(page.getByRole("row").filter({ hasText: percent })).toContainText("not a UTF-8 escape");
  await expect(page.getByRole("row").filter({ hasText: spaced })).toContainText("contains a space");
  expect(await storefront(page, `path:${percent}`)).toEqual([{ path: percent, target: "/collections/sale" }]);
});
