// Check shared settings navigation, page titles and staff access.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { breadcrumbsForPath, navForRole } from "../../src/lib/nav.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const SETTINGS_DIR = join(import.meta.dirname, "../../src/app/(admin)/settings");
const read = (path: string) => readFileSync(join(SETTINGS_DIR, path), "utf8");
const pagesUnder = (dir: string): string[] => readdirSync(join(SETTINGS_DIR, dir)).flatMap((name) => {
  const rel = dir ? `${dir}/${name}` : name;
  return statSync(join(SETTINGS_DIR, rel)).isDirectory() ? pagesUnder(rel) : name === "page.tsx" ? [rel] : [];
});

/** Store settings routes and page titles. */
const SET1_PAGES = { general: "General", policies: "Policies", checkout: "Checkout", "customer-accounts": "Customer accounts" } as const;

describe("Settings layout and navigation", () => {
  it("each page supplies its title and uses the Settings menu for navigation", () => {
    for (const [dir, title] of Object.entries(SET1_PAGES)) {
      const page = read(`${dir}/page.tsx`);
      // SettingsFrame wraps Page.
      expect(page, dir).toMatch(/from "\.\.\/\.\.\/\.\.\/\.\.\/components\/(page|settings-screen)\.tsx"/);
      expect(page, dir).toMatch(new RegExp(`<(Page|SettingsFrame) title="${title}"`));
      expect(page, dir).not.toContain('breadcrumb=');
      expect(page, dir).not.toMatch(/BackToSettings|PageHeader/);
    }
  });

  it("settings subpages share a single Page layout", () => {
    const pages = pagesUnder("").filter((p) => p !== "page.tsx");
    expect(pages.length).toBeGreaterThan(4);
    const frame = readFileSync(join(import.meta.dirname, "../../src/components/settings-screen.tsx"), "utf8");
    expect(frame).toContain("<Page title={title}");
    // Locations uses PageFrame to adapt inventory props to Page.
    const inventoryFrame = readFileSync(join(import.meta.dirname, "../../src/components/inv-ui/page-frame.tsx"), "utf8");
    expect(inventoryFrame).toMatch(/import \{ Page \} from "\.\.\/page\.tsx";[\s\S]*return \(\s*<Page\b/);
    for (const p of pages) {
      // The import page still uses PageHeader.
      if (p.startsWith("migrate-from-shopify/")) continue;
      // A page that only redirects renders nothing.
      if (/^\s*redirect\(/m.test(read(p)) && !/return\s*\(/.test(read(p))) continue;
      // A page may hand its frame to a screen beside it (the webhook list does), so the folder is what must use Page.
      const dir = p.slice(0, p.lastIndexOf("/"));
      const text = readdirSync(join(SETTINGS_DIR, dir)).filter((f) => f.endsWith(".tsx")).map((f) => read(`${dir}/${f}`)).join("\n");
      // SettingsFrame links back to the parent page.
      // Routed panels delegate the title to the parent screen.
      expect(text, p).toMatch(/<(Page|SettingsFrame|PageFrame|AppsPage|GeneralPage|ShippingAndDelivery)\b/);
      expect(text, p).not.toMatch(/set2-ui|BackToSettings|settings-links/);
    }
  });

  it("each form names its governed action in the shared save bar or policy panel", () => {
    const forms = { general: "cm.shop.update",  checkout: "cm.checkout.settings_update", "customer-accounts": "cm.customer_account.settings_update" };
    const policy = read("policies/[type]/policy-editor.tsx");
    expect(policy).toContain('import { EditorPanel } from "../../../../../components/editor-panel.tsx";');
    expect(policy).toContain('data-archway-action="cm.policy.set"');
    for (const [dir, action] of Object.entries(forms)) {
      const form = readdirSync(join(SETTINGS_DIR, dir)).find((f) => f.endsWith("-form.tsx"))!;
      const text = read(`${dir}/${form}`);
      expect(text, dir).toContain(`import { ${dir === "general" ? "LeaveGuard, " : ""}SaveBar } from "../../../../components/save-bar.tsx";`);
      expect(text, dir).toContain(`action="${action}"`);
    }
    expect(readFileSync(join(import.meta.dirname, "../../src/components/settings-kit.tsx"), "utf8")).not.toMatch(/export function (SaveBar|BackToSettings)/);
  });

  it("breadcrumbs include the title of each store settings page", () => {
    for (const [dir, title] of Object.entries(SET1_PAGES)) {
      expect(breadcrumbsForPath(`/settings/${dir}`).map((c) => c.label)).toEqual(["Home", "Settings", title]);
    }
  });

  it("the proxy allows store settings routes and limits /settings to GET and PATCH", () => {
    for (const prefix of ["shop", "policies", "checkout-settings", "customer-account", "settings"]) expect(proxyPathProblem([prefix]), prefix).toBeNull();
    expect(proxyPathProblem(["settings"], "PATCH")).toBeNull();
    expect(proxyPathProblem(["settings"], "PUT")?.status).toBe(403);
    expect(proxyPathProblem(["settings", "secret"], "GET")?.status).toBe(403);
  });

  it("the proxy allows sealed secret writes and denies agent access to settings", () => {
    for (const prefix of ["metafield-definitions", "metaobject-definitions", "payments", "domains", "customer-events"]) expect(proxyPathProblem([prefix]), prefix).toBeNull();
    expect(proxyPathProblem(["settings", "secrets"], "POST")).toBeNull();
    expect(proxyPathProblem(["settings", "secrets"], "GET")?.status).toBe(403);
    for (const prefix of ["payments", "domains", "customer-events", "settings", "checkout-settings"]) expect(proxyPathProblem([prefix], "GET", "agent")?.status, prefix).toBe(403);
    expect(proxyPathProblem(["products"], "GET", "agent")).toBeNull();
    const src = join(import.meta.dirname, "../../src");
    for (const gone of ["app/api/set2", "components/set2-ui", "lib/set2"]) expect(() => statSync(join(src, gone)), gone).toThrow();
  });

  it("breadcrumbs name Payments, Domains, Customer events and custom data", () => {
    const pages = { payments: "Payments", domains: "Domains", "customer-events": "Customer events", "custom-data": "Metafields and metaobjects" };
    for (const [dir, title] of Object.entries(pages)) {
      expect(breadcrumbsForPath(`/settings/${dir}`).map((c) => c.label)).toEqual(["Home", "Settings", title]);
    }
  });
});

describe("Staff navigation and access", () => {
  const hrefs = (role: "owner" | "staff" | "agent") => navForRole(role).flatMap((g) => g.items.flatMap((i) => [i.href, ...(i.children ?? []).map((c) => c.href)]));

  it("staff see Markets, Content and Orders (order edits live on the order) as an owner does, and Settings, where the import starts", () => {
    const staff = hrefs("staff");
    for (const href of ["/markets", "/content", "/content/pages", "/content/blog-posts", "/orders", "/settings"]) expect(staff, href).toContain(href);
    // Archway Commerce links to the import page under Data.
    expect(read("archway/[page]/page.tsx")).toContain('href="/settings/migrate-from-shopify"');
  });

  it("only Users and permissions and Finance stay an owner's", () => {
    const owner = new Set(hrefs("owner"));
    const staff = new Set(hrefs("staff"));
    // Finance needs an owner or a key with the finance scope (src/finance/routes.ts), so a plain staff key does not see it.
    expect([...owner].filter((h) => !staff.has(h))).toEqual(["/finance", "/finance/payouts", "/finance/transactions", "/finance/disputes"]);
  });

  it("people enter Settings through the gear in the primary navigation", () => {
    for (const role of ["owner", "staff"] as const) {
      expect(hrefs(role)).toContain("/settings");
      expect(hrefs(role)).not.toContain("/keys");
      expect(hrefs(role)).not.toContain("/approvals");
    }
  });
});

it("shows policy conflicts as warnings with reload and explicit overwrite choices", () => {
  const editor = read("policies/[type]/policy-editor.tsx");
  expect(editor).toMatch(/Overwrite and save[\s\S]*role="alert"\s+data-testid="policy-overwrite-warning"[^>]+bg-warning[\s\S]*Reload latest/);
});

it("opens the unsaved product change list on validation and batch errors", () => {
  const bulk = read("../products/bulk/bulk-editor.tsx");
  expect(bulk).toMatch(/<details open=\{action\.feedback\?\.kind === "error" \|\| Boolean\(error\)\}[^>]*>[\s\S]*?<ChangeList [^>]*\/>\s*<\/details>/);
});
