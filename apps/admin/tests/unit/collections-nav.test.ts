import { describe, expect, it } from "vitest";
import {
  collectionDetailHref,
  collectionNewHref,
  collectionsListHref,
  createdCollectionRedirect,
  safeCollectionsReturnHref,
} from "../../src/lib/collections-nav.ts";

describe("collections navigation helpers (Item 01)", () => {
  it("builds a clean /collections href when no filters or paging are active", () => {
    expect(collectionsListHref({})).toBe("/collections");
    expect(collectionsListHref({ q: "  ", kind: "" })).toBe("/collections");
    expect(collectionDetailHref("col-1", {})).toBe("/collections/col-1");
    expect(collectionNewHref({})).toBe("/collections/new");
  });

  it("preserves search, kind, sort, and paging in returnTo for detail and create links", () => {
    const params = { kind: "smart", q: "summer", sort: "title_desc", cursor: "abc", back: "prev" };
    const listHref = collectionsListHref(params);
    expect(listHref).toBe("/collections?back=prev&cursor=abc&kind=smart&q=summer&sort=title_desc");

    const detail = collectionDetailHref("col-42", params);
    expect(detail).toBe(`/collections/col-42?returnTo=${encodeURIComponent(listHref)}`);

    const parsed = new URL(detail, "https://admin.test");
    expect(safeCollectionsReturnHref(parsed.searchParams.get("returnTo") ?? undefined)).toBe(listHref);

    const create = collectionNewHref(params);
    expect(create).toBe(`/collections/new?returnTo=${encodeURIComponent(listHref)}`);
  });

  it("rejects unsafe or off-section returnTo values", () => {
    expect(safeCollectionsReturnHref(undefined)).toBe("/collections");
    expect(safeCollectionsReturnHref("")).toBe("/collections");
    expect(safeCollectionsReturnHref("https://evil.test/collections")).toBe("/collections");
    expect(safeCollectionsReturnHref("//evil.test/collections")).toBe("/collections");
    expect(safeCollectionsReturnHref("/collections-evil")).toBe("/collections");
    expect(safeCollectionsReturnHref("/products?q=tee")).toBe("/collections");
    expect(safeCollectionsReturnHref("/collections?kind=manual")).toBe("/collections?kind=manual");
  });

  it("redirects a newly created collection to its detail editor while preserving a filtered returnTo", () => {
    expect(createdCollectionRedirect({ id: "col-99" })).toBe("/collections/col-99");
    expect(createdCollectionRedirect({ collection: { id: "col-100" } })).toBe("/collections/col-100");
    expect(createdCollectionRedirect({ id: "col-99" }, "/collections?kind=smart&q=sale")).toBe(
      `/collections/col-99?returnTo=${encodeURIComponent("/collections?kind=smart&q=sale")}`,
    );
    expect(createdCollectionRedirect({ id: "col-99" }, "/collections")).toBe("/collections/col-99");
    expect(createdCollectionRedirect(undefined, "/collections?kind=manual")).toBe("/collections?kind=manual");
  });
});
