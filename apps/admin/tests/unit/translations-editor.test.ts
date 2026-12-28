import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LanguagesPage from "../../src/app/(admin)/settings/languages/page.tsx";
import TranslatePage from "../../src/app/(admin)/settings/languages/[locale]/page.tsx";
import { saveAll } from "../../src/app/(admin)/settings/languages/[locale]/translate-editor.tsx";
import {
  fieldRows, filterRows, pendingWrites, routeLocale, statusCounts, translatePath, type TranslatableResource,
} from "../../src/app/(admin)/settings/languages/[locale]/translate-model.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

const { read, session, api } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn(), api: vi.fn() }));
vi.mock("../../src/components/governed-notice.tsx", async (original) => ({
  ...(await original<typeof import("../../src/components/governed-notice.tsx")>()),
  callAdminApi: api,
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/settings/languages", useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: session }));

const D = (c: string) => c.repeat(64);
const tee: TranslatableResource = {
  resourceType: "product", resourceId: "p1", label: "Tee",
  content: [
    { key: "title", value: "Tee", digest: D("a"), type: "SINGLE_LINE_TEXT_FIELD" },
    { key: "body_html", value: "<p>Soft.</p>", digest: D("b"), type: "HTML" },
    { key: "meta_title", value: "Tee | Shop", digest: D("c"), type: "SINGLE_LINE_TEXT_FIELD" },
  ],
  translations: [
    { key: "title", value: "T-shirt", locale: "fr", marketId: null, outdated: false, updatedAt: "2026-12-01T00:00:00Z" },
    { key: "body_html", value: "<p>Doux.</p>", locale: "fr", marketId: null, outdated: true, updatedAt: "2026-12-01T00:00:00Z" },
    { key: "meta_title", value: "Pour le Québec", locale: "fr", marketId: "m-qc", outdated: false, updatedAt: "2026-12-01T00:00:00Z" },
  ],
};

beforeEach(() => {
  read.mockReset();
  api.mockReset();
  session.mockResolvedValue({ principal: { role: "owner" } });
});

describe("the Translate model", () => {
  it("makes one row per source field with its locale-wide translation and status; a market's own row is not the locale's", () => {
    const rows = fieldRows([tee]);
    expect(rows.map((r) => [r.label, r.source, r.saved, r.status])).toEqual([
      ["Title", "Tee", "T-shirt", "translated"],
      ["Description", "<p>Soft.</p>", "<p>Doux.</p>", "outdated"],
      ["SEO title", "Tee | Shop", "", "untranslated"],
    ]);
    expect(statusCounts(rows)).toEqual({ all: 3, untranslated: 1, outdated: 1 });
    expect(filterRows(rows, "outdated").map((r) => r.key)).toEqual(["body_html"]);
    expect(filterRows(rows, "untranslated").map((r) => r.key)).toEqual(["meta_title"]);
  });

  it("leaves out the fields the Storefront does not serve (handle, product type)", () => {
    const extra: TranslatableResource = { ...tee, content: [
      ...tee.content,
      { key: "handle", value: "tee", digest: D("d"), type: "URI" },
      { key: "product_type", value: "Shirts", digest: D("e"), type: "SINGLE_LINE_TEXT_FIELD" },
    ] };
    expect(fieldRows([extra]).map((r) => r.key)).toEqual(["title", "body_html", "meta_title"]);
  });

  it("writes changed values against the source digest, removes cleared ones, and marks an outdated one current when it is saved again", () => {
    const rows = fieldRows([tee]);
    expect(pendingWrites(rows, {})).toEqual([]);
    expect(pendingWrites(rows, { "p1:title": "T-shirt " })).toEqual([]);
    expect(pendingWrites(rows, { "p1:title": "", "p1:body_html": "<p>Doux.</p>", "p1:meta_title": "Tee | Boutique" })).toEqual([{
      resourceId: "p1",
      upsert: [
        { key: "body_html", value: "<p>Doux.</p>", translatableContentDigest: D("b") },
        { key: "meta_title", value: "Tee | Boutique", translatableContentDigest: D("c") },
      ],
      remove: ["title"],
    }]);
    expect(pendingWrites(rows, { "p1:meta_title": "" })).toEqual([]);
  });

  it("reads a route's locale as a canonical tag and builds the path from a market language code", () => {
    expect(routeLocale("fr")).toBe("fr");
    expect(routeLocale("pt-br")).toBe("pt-BR");
    expect(routeLocale("zh-hant-tw")).toBe("zh-Hant-TW");
    expect(routeLocale("not a tag")).toBeNull();
    expect(translatePath("PT-BR")).toBe("/settings/languages/pt-br");
  });
});

describe("the admin proxy for translations", () => {
  const id = "0b9f3c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b";
  it("lets a person and an agent read, write and clear a resource's translations (cm.translation.* are governed, not people-only)", () => {
    for (const role of ["owner", "staff", "agent"]) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        expect(proxyPathProblem(["translations", "product", id], method, role)).toBeNull();
      }
    }
    expect(proxyPathProblem(["translations"], "GET", "owner")).toBeNull();
  });
});

describe("saving translations", () => {
  const ok = { ok: true, status: 200, data: {}, pending: null, error: null, requestId: null };
  const held = { ...ok, status: 202, pending: { requestId: "r1", reason: "approval" } };
  const refused = { ...ok, ok: false, status: 409, error: "The source changed." };
  const two: TranslatableResource[] = [tee, { ...tee, resourceId: "p2", label: "Cap", translations: [] }];
  const draft = { "p1:title": "Tee FR", "p2:title": "Casquette" };

  it("sends each resource's writes to /translations/<type>/<id>", async () => {
    api.mockResolvedValue(ok);
    expect(await saveAll("fr", "product", fieldRows(two), draft)).toEqual({ kind: "ok", message: "Translations saved." });
    expect(api.mock.calls.map((c) => [c[0], c[1].method])).toEqual([["/translations/product/p1", "PUT"], ["/translations/product/p2", "PUT"]]);
  });

  it("keeps the unsent draft and reports progress after losing a later answer", async () => {
    api.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("offline"));
    const settled: string[] = [];
    const notice = await saveAll("fr", "product", fieldRows(two), draft, ids => settled.push(...ids));
    expect(settled).toEqual(["p1:title"]);
    expect(notice.message).toContain("Tee was saved.");
    expect(notice).toMatchObject({ title: "Save unconfirmed for Cap" });
  });

  it("does not call a resource saved when its write waits for approval", async () => {
    api.mockResolvedValueOnce(held).mockResolvedValueOnce(refused);
    const notice = await saveAll("fr", "product", fieldRows(two), draft);
    expect(notice.kind).toBe("error");
    expect(notice).toMatchObject({ title: "Cap could not be saved", message: "The source changed. Waiting for approval: Tee." });
    expect(notice.message).not.toContain("Saved");
  });
});

describe("Settings > Languages > Translate", () => {
  it("links each language but the store's default to its Translate screen", async () => {
    read.mockResolvedValue({ ok: true, data: { markets: [
      { uuid: "a", version: 1, name: "Canada", enabled: true, primary: true, webPresence: { defaultLocale: "EN", alternateLocales: ["FR"] } },
    ] } });
    const out = html(await LanguagesPage());
    expect(out).toContain('href="/settings/languages/fr"');
    expect(out).not.toContain('href="/settings/languages/en"');
    expect(out).toContain("Add a language to a market to show it there.");
  });

  it("reads the locale's products and shows default text beside the translation, with an Outdated badge and filters", async () => {
    read.mockResolvedValue({ ok: true, data: { locale: "fr", resourceType: "product", resources: [tee], pageInfo: { hasNextPage: false, endCursor: "p1" } } });
    const page = await TranslatePage({ params: Promise.resolve({ locale: "fr" }), searchParams: Promise.resolve({}) });
    expect((page.props as { title?: string }).title).toBe("French");
    const out = html(page) + (await Promise.all([
      { type: "collection" }, { type: "page" }, { type: "shop_policy" }, { filter: "untranslated" }, { filter: "outdated" },
    ].map(async query => html(await TranslatePage({ params: Promise.resolve({ locale: "fr" }), searchParams: Promise.resolve(query) }))))).join("");
    expect(read.mock.calls[0]?.[1]).toBe("/translations?locale=fr&resourceType=product&limit=50");
    for (const value of ["Products", "Collections", "Pages", "Policies", "Untranslated", "1 of 1 products need work", "All", "Tee | Shop", "T-shirt", "Outdated"]) {
      expect(out).toContain(value);
    }
    expect(out).toContain("&lt;p&gt;Soft.&lt;/p&gt;");
  });

  it("filters to outdated fields and reads the chosen resource type", async () => {
    read.mockResolvedValue({ ok: true, data: { locale: "fr", resourceType: "collection", resources: [{ ...tee, resourceType: "collection" }], pageInfo: { hasNextPage: true, endCursor: "p1" } } });
    const out = html(await TranslatePage({ params: Promise.resolve({ locale: "fr" }), searchParams: Promise.resolve({ type: "collection", filter: "outdated" }) }));
    expect(read.mock.calls[0]?.[1]).toBe("/translations?locale=fr&resourceType=collection&limit=50");
    expect(out).toContain("Description");
    expect(out).not.toContain("Tee | Shop");
    expect(out).toContain('href="/settings/languages/fr?type=collection&amp;filter=outdated&amp;after=p1"');
  });

  it("refuses a locale that is not a language tag without reading the engine", async () => {
    const out = html(await TranslatePage({ params: Promise.resolve({ locale: "not a tag" }) }));
    expect(read).not.toHaveBeenCalled();
    expect(out).toContain("could not be loaded");
  });
});
