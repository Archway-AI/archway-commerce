import { describe, expect, test } from "vitest";
import {
  collectionChannelSummary,
  draftFromCollection,
  diffCollectionDraft,
  summarizeCollectionRuleSet,
} from "../../src/lib/collection-save.ts";
import type { CollectionView } from "../../src/lib/inv/catalog.ts";

describe("collections merchandising helpers (item 18)", () => {
  test("summarizes manual and smart collection rule sets cleanly for the list", () => {
    expect(summarizeCollectionRuleSet(null)).toEqual({ mode: "manual", summary: "Manual", rules: [] });

    const single = summarizeCollectionRuleSet({
      appliedDisjunctively: false,
      rules: [{ column: "TAG", relation: "EQUALS", condition: "summer" }],
    });
    expect(single.mode).toBe("smart");
    expect(single.summary).toBe("Product tag is equal to summer");

    const multi = summarizeCollectionRuleSet({
      appliedDisjunctively: true,
      rules: [
        { column: "VENDOR", relation: "EQUALS", condition: "Archway" },
        { column: "VARIANT_PRICE", relation: "GREATER_THAN", condition: "25" },
        { column: "TYPE", relation: "CONTAINS", condition: "Snow" },
      ],
    });
    expect(multi.summary).toBe("Any: Product vendor is equal to Archway · Price is greater than 25 (+1 more)");
  });

  test("derives channel publishing summary for immediate and scheduled collections", () => {
    const now = new Date("2026-12-12T12:00:00Z");
    expect(collectionChannelSummary(null, now)).toEqual({
      channel: "Online Store",
      status: "published",
      label: "Published",
    });
    expect(collectionChannelSummary("2026-12-01T00:00:00Z", now)).toEqual({
      channel: "Online Store",
      status: "published",
      label: "Published",
    });
    const scheduled = collectionChannelSummary("2027-01-15T14:30:00Z", now);
    expect(scheduled.channel).toBe("Online Store");
    expect(scheduled.status).toBe("scheduled");
    expect(scheduled.label).toContain("Scheduled");
  });

  test("tracks publishDate changes in CollectionDraft diff", () => {
    const base: CollectionView = {
      id: "col-1",
      handle: "winter",
      title: "Winter",
      descriptionHtml: "<p>Warm gear</p>",
      kind: "manual",
      sortOrder: "manual",
      ruleSet: null,
      image: null,
      seo: { title: null, description: null },
      publishedAt: null,
      products: [],
      productsCount: 0,
      version: 1,
    };
    const saved = draftFromCollection(base);
    expect(saved.publishDate).toBe("");
    const edited = { ...saved, publishDate: "2027-01-15T14:30" };
    expect(diffCollectionDraft(edited, saved)).toEqual({
      detailsChanged: true,
      rulesChanged: false,
      dirty: true,
    });
  });
});
