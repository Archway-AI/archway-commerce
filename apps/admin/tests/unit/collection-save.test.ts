import { describe, expect, it } from "vitest";
import {
  collectionSaveScopeNote,
  commitDetailsToBase,
  diffCollectionDraft,
  type CollectionDraft,
} from "../../src/lib/collection-save.ts";

const BASE: CollectionDraft = {
  title: "Summer",
  description: "<p>Old</p>",
  handle: "summer",
  seoTitle: "",
  seoDescription: "",
  imageUrl: "",
  imageAlt: "",
  publishDate: "",
  sortOrder: "manual",
  type: "manual",
  rows: [],
  matchAll: true,
};

describe("collection save lifecycle and partial-failure state (Item 09)", () => {
  it("detects detailsChanged and rulesChanged independently", () => {
    const bothDirty: CollectionDraft = {
      ...BASE,
      title: "Summer 2026",
      type: "smart",
      rows: [{ id: "r1", column: "VARIANT_PRICE", relation: "GREATER_THAN", value: "20" }],
      matchAll: true,
    };
    expect(diffCollectionDraft(bothDirty, BASE)).toEqual({
      detailsChanged: true,
      rulesChanged: true,
      dirty: true,
    });
  });

  it("commits only metadata into base after PATCH succeeds so retry skips PATCH and Discard reverts only rules", () => {
    const edited: CollectionDraft = {
      ...BASE,
      title: "Summer 2026",
      description: "<p>New</p>",
      type: "smart",
      rows: [{ id: "r1", column: "VARIANT_PRICE", relation: "GREATER_THAN", value: "20" }],
      matchAll: true,
    };

    const nextBase = commitDetailsToBase(BASE, edited);
    // Details are now in base; rules remain at pre-failure base
    expect(nextBase.title).toBe("Summer 2026");
    expect(nextBase.description).toBe("<p>New</p>");
    expect(nextBase.type).toBe("manual");
    expect(nextBase.rows).toEqual([]);

    // Diff now shows ONLY rulesChanged (retry will NOT re-send PATCH!)
    expect(diffCollectionDraft(edited, nextBase)).toEqual({
      detailsChanged: false,
      rulesChanged: true,
      dirty: true,
    });

    // Discard restores nextBase -> keeps committed title, discards unsaved smart rules
    expect(nextBase.title).toBe("Summer 2026");
    expect(nextBase.type).toBe("manual");
  });

  it("explains immediate-save vs Save/Discard scope clearly for manual collections and partial failure", () => {
    expect(collectionSaveScopeNote({ savedSmart: false, partialFailure: false })).toMatch(/immediately/i);
    expect(collectionSaveScopeNote({ savedSmart: false, partialFailure: false })).toMatch(/Discard/i);
    expect(collectionSaveScopeNote({ savedSmart: true, partialFailure: true })).toMatch(/already saved/i);
    expect(collectionSaveScopeNote({ savedSmart: true, partialFailure: true })).toMatch(/conditions/i);
    expect(collectionSaveScopeNote({ savedSmart: true, partialFailure: false })).toBeUndefined();
  });
});

it("rejects rolled dates and parses the publish field in UTC", async () => {
  const { fromPublishDateInput } = await import("../../src/lib/collection-save.ts");
  expect(fromPublishDateInput("2027-02-30 14:00")).toBeNull();
  expect(fromPublishDateInput("2027-02-28 14:00")).toBe("2027-02-28T14:00:00.000Z");
});
