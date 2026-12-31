// Check that the proxy and forms keep store settings separate from Archway Commerce credentials.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { breadcrumbsForPath } from "../../src/lib/nav.ts";
import { settingsPatchBody, visibleSections } from "../../src/lib/platform-settings.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import type { SettingsSection } from "../../src/lib/settings-types.ts";

const SETTINGS_DIR = join(import.meta.dirname, "../../src/app/(admin)/settings");
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? filesUnder(p) : /\.tsx?$/.test(n) ? [p] : []; });

describe("the proxy opens the settings registry to people only", () => {
  it("reads the index and a page, and runs the settings checks", () => {
    expect(proxyPathProblem(["settings-pages"])).toBeNull();
    expect(proxyPathProblem(["settings-pages", "media"])).toBeNull();
    expect(proxyPathProblem(["settings-pages", "email", "test-send"], "POST")).toBeNull();
    expect(proxyPathProblem(["settings-pages", "media", "test-connection"], "POST")).toBeNull();
  });
  it("allows only people to POST a payment provider check", () => {
    const path = ["settings-pages", "payment-provider", "test-connection"];
    for (const role of ["owner", "staff"]) expect(proxyPathProblem(path, "POST", role)).toBeNull();
    expect(proxyPathProblem(path, "POST", "agent")?.status).toBe(403);
    expect(proxyPathProblem(path, "GET", "owner")?.status).toBe(403);
    expect(proxyPathProblem([...path, "other"], "POST", "owner")?.status).toBe(403);
  });
  it("refuses an agent's key", () => {
    expect(proxyPathProblem(["settings-pages"], "GET", "agent")?.status).toBe(403);
    expect(proxyPathProblem(["settings-pages", "email", "test-send"], "POST", "agent")?.status).toBe(403);
  });
  it("allows only backup and UCP platform writes through the browser proxy, never their server-only GET reads", () => {
    const uuid = "01950000-0000-7000-8000-000000000001";
    for (const role of ["owner", "staff"]) {
      expect(proxyPathProblem(["backups"], "GET", role)?.status).toBe(403);
      expect(proxyPathProblem(["ucp", "platforms"], "GET", role)?.status).toBe(403);
      expect(proxyPathProblem(["backups"], "POST", role)).toBeNull();
      expect(proxyPathProblem(["backups", "schedule"], "PUT", role)).toBeNull();
      expect(proxyPathProblem(["ucp", "platforms"], "POST", role)).toBeNull();
      expect(proxyPathProblem(["ucp", "platforms", uuid, "revoke"], "POST", role)).toBeNull();
    }
    expect(proxyPathProblem(["backups"], "POST", "agent")?.status).toBe(403);
    expect(proxyPathProblem(["ucp", "platforms"], "POST", "agent")?.status).toBe(403);
  });
});

describe("the platform page form", () => {
  const sections: SettingsSection[] = [
    { title: "Storage", fields: [{ name: "media.storage", label: "Storage", input: [{ value: "s3", label: "S3" }] }] },
    { title: "S3", when: [{ name: "media.storage", is: ["s3"] }], fields: [{ name: "media.s3Bucket", label: "Bucket", input: "text" }] },
    { title: "Cloudinary", when: [{ name: "media.storage", is: ["cloudinary"] }, { name: "media.transform", is: ["cloudinary"] }], fields: [] },
  ];
  it("shows a card only while one of its conditions holds", () => {
    expect(visibleSections(sections, {}).map((s) => s.title)).toEqual(["Storage"]);
    expect(visibleSections(sections, { "media.storage": "s3" }).map((s) => s.title)).toEqual(["Storage", "S3"]);
    expect(visibleSections(sections, { "media.storage": "local", "media.transform": "cloudinary" }).map((s) => s.title)).toEqual(["Storage", "Cloudinary"]);
  });
  it("sends only the changed settings, grouped as the settings route takes them", () => {
    expect(settingsPatchBody({ "email.provider": "smtp", "email.smtpHost": "smtp.example.com", "email.from": "x" }, ["email.provider", "email.smtpHost"]))
      .toEqual({ email: { provider: "smtp", smtpHost: "smtp.example.com" } });
  });
  it("an emptied field is sent as null, which clears it back to its default", () => {
    expect(settingsPatchBody({ "media.s3Endpoint": "  ", "media.s3Bucket": "b" }, ["media.s3Endpoint", "media.s3Bucket"])).toEqual({ media: { s3Endpoint: null, s3Bucket: "b" } });
  });
});

describe("store settings pages never show provider plumbing", () => {
  // Platform settings include Archway Commerce and the import page. Other pages belong to the store.
  const parity = filesUnder(SETTINGS_DIR).filter((f) => { const rel = f.slice(SETTINGS_DIR.length); return !rel.startsWith("/archway/") && !rel.startsWith("/migrate-from-shopify/") && rel !== "/page.tsx"; });
  it("has pages to check", () => expect(parity.length).toBeGreaterThan(20));
  it.each(parity.map((f) => [f.slice(SETTINGS_DIR.length), readFileSync(f, "utf8")]))("%s reads neither the raw settings API nor a platform page", (_f, text) => {
    expect(text).not.toMatch(/engineOrgFetch<[^>]*>\([^,]+,\s*["'`]\/settings["'`]/);
    expect(text).not.toMatch(/\/settings-pages\/(media|email|payment-provider|hosting|server-events|agentic|api-access|data)\b/);
    expect(text).not.toMatch(/stripe\.(secretKey|webhookSecret|publishableKey)|settings\/secrets/);
  });

  it("Payments links to provider credentials instead of rendering a credentials form", () => {
    const payments = readFileSync(join(SETTINGS_DIR, "payments/page.tsx"), "utf8");
    expect(payments).toContain('href="/settings/archway/payment-provider?connection=1"');
    expect(() => statSync(join(SETTINGS_DIR, "payments/payments-forms.tsx"))).toThrow();
  });
});

describe("the Settings index and the Archway Commerce pages", () => {
  it("the index lists the pages the engine's registry names, in both groups", () => {
    const index = readFileSync(join(SETTINGS_DIR, "layout.tsx"), "utf8");
    expect(index).toContain('engineOrgFetch<SettingsIndexView>(session, "/settings-pages")');
    expect(index).not.toMatch(/\["\/settings\/payments", "Payments"/);
  });
  it("every Archway Commerce page is named in the breadcrumbs", () => {
    const pages = { media: "Media", email: "Email delivery", "payment-provider": "Payment provider credentials", hosting: "Hosting and URLs", "server-events": "Server-side events", agentic: "Agentic commerce", "api-access": "API and MCP access", data: "Data" };
    for (const [id, title] of Object.entries(pages)) expect(breadcrumbsForPath(`/settings/archway/${id}`).map((c) => c.label)).toEqual(["Home", "Settings", "Archway Commerce", title]);
  });
  it("the platform pages name no governed action code to the person", () => {
    for (const f of filesUnder(join(SETTINGS_DIR, "archway"))) {
      const text = readFileSync(f, "utf8").replace(/action="cm\.[a-z_]+\.[a-z_]+"/g, "");
      expect(text, f).not.toMatch(/\bcm\.[a-z_]+\.[a-z_]+/);
    }
  });
});
