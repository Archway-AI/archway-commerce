import { describe, expect, it } from "vitest";
import type { MetaobjectDefinitionView } from "../../src/lib/custom-data.ts";
import {
  buildMetaobjectFieldsPayload,
  entryDisplayName,
  entryChangeLabel,
  fieldInputKind,
  filterMetaobjectEntries,
  initialFieldDrafts,
  parseListFieldValue,
  referenceKindForType,
  serializeListFieldValue,
  summarizeMetaobjects,
  type MetaobjectEntryView,
} from "../../src/lib/metaobjects.ts";

const DEFS: MetaobjectDefinitionView[] = [
  {
    id: "def-1",
    gid: "gid://shopify/MetaobjectDefinition/1",
    version: 1,
    type: "size_chart",
    name: "Size chart",
    description: null,
    displayNameKey: "title",
    fieldDefinitions: [
      { key: "title", name: "Title", type: "single_line_text_field", required: true },
      { key: "notes", name: "Notes", type: "multi_line_text_field" },
      { key: "tags", name: "Tags", type: "list.single_line_text_field" },
      { key: "hero", name: "Hero image", type: "file_reference" },
    ],
    storefrontAccess: true,
    publishable: true,
    entriesCount: 2,
    draftEntriesCount: 1,
    access: { admin: "MERCHANT_READ_WRITE", storefront: "PUBLIC_READ" },
    capabilities: { publishable: { enabled: true } },
  },
  {
    id: "def-2",
    gid: "gid://shopify/MetaobjectDefinition/2",
    version: 1,
    type: "internal_note",
    name: "Internal note",
    description: null,
    displayNameKey: null,
    fieldDefinitions: [{ key: "label", name: "Label", type: "single_line_text_field" }],
    storefrontAccess: false,
    publishable: true,
    entriesCount: 1,
    draftEntriesCount: 0,
    access: { admin: "MERCHANT_READ_WRITE", storefront: "NONE" },
    capabilities: { publishable: { enabled: true } },
  },
];

const ENTRIES: MetaobjectEntryView[] = [
  {
    id: "mo-1",
    definitionId: "def-1",
    type: "size_chart",
    handle: "tees-unisex",
    status: "active",
    fields: { title: "Unisex Tees", notes: "Runs slightly large", tags: '["tops","cotton"]' },
    version: 2,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
  },
  {
    id: "mo-2",
    definitionId: "def-1",
    type: "size_chart",
    handle: "hoodies-draft",
    status: "draft",
    fields: { title: "Heavy Hoodies" },
    version: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
  },
  {
    id: "mo-3",
    definitionId: "def-2",
    type: "internal_note",
    handle: "ops-runbook",
    status: "active",
    fields: { label: "Warehouse SOP" },
    version: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
  },
];

describe("metaobjects UX helpers", () => {
  it("computes active, draft, and storefront-available counts", () => {
    expect(summarizeMetaobjects(DEFS, ENTRIES)).toEqual({
      definitionsCount: 2,
      totalEntries: 3,
      activeEntries: 2,
      draftEntries: 1,
      storefrontEntries: 1,
    });
  });

  it("derives display names from displayNameKey, first field, or handle fallback", () => {
    expect(entryDisplayName(ENTRIES[0]!, DEFS[0])).toBe("Unisex Tees");
    expect(entryDisplayName(ENTRIES[2]!, DEFS[1])).toBe("Warehouse SOP");
    expect(entryDisplayName({ handle: "fallback-slug", fields: {} }, DEFS[0])).toBe("fallback-slug");
  });

  it("filters entries by type, status, and search query across display names and field values", () => {
    const byType = new Map(DEFS.map((d) => [d.type, d]));
    expect(filterMetaobjectEntries(ENTRIES, byType, { type: "size_chart", status: "active" }).map((e) => e.id)).toEqual(["mo-1"]);
    expect(filterMetaobjectEntries(ENTRIES, byType, { q: "slightly large" }).map((e) => e.id)).toEqual(["mo-1"]);
    expect(filterMetaobjectEntries(ENTRIES, byType, { q: "warehouse" }).map((e) => e.id)).toEqual(["mo-3"]);
  });

  it("maps field types to input kinds and ReferencePicker targets", () => {
    expect(fieldInputKind("single_line_text_field")).toBe("text");
    expect(fieldInputKind("list.product_reference")).toBe("list");
    expect(fieldInputKind("color")).toBe("color");
    expect(fieldInputKind("boolean")).toBe("boolean");
    expect(fieldInputKind("date_time")).toBe("datetime");
    expect(fieldInputKind("file_reference")).toBe("reference");
    expect(referenceKindForType("file_reference")).toBe("files");
    expect(referenceKindForType("product_reference")).toBe("products");
    expect(referenceKindForType("metaobject_reference")).toBeNull();
  });

  it("round-trips list fields and builds clean PATCH/POST payloads", () => {
    expect(parseListFieldValue('["a","b"]')).toEqual(["a", "b"]);
    expect(serializeListFieldValue("alpha\n  beta \n\n")).toBe('["alpha","beta"]');
    expect(serializeListFieldValue("   ")).toBeNull();

    const drafts = initialFieldDrafts(DEFS[0]!.fieldDefinitions, ENTRIES[0]!.fields);
    expect(drafts.tags).toBe("tops\ncotton");
    expect(drafts.hero).toBe("");

    const payload = buildMetaobjectFieldsPayload(DEFS[0]!.fieldDefinitions, {
      title: "  Unisex Tees  ",
      notes: "Line 1\nLine 2",
      tags: "tops\ncotton\nsale",
      hero: "   ",
    });
    expect(payload).toEqual({
      title: "Unisex Tees",
      notes: "Line 1\nLine 2",
      tags: '["tops","cotton","sale"]',
      hero: null,
    });
  });
});

it("distinguishes publishing from activation and keeps unresolved changes distinct", () => {
  expect(entryChangeLabel("active", "saved", true)).toBe("Published");
  expect(entryChangeLabel("active", "saved", false)).toBe("Set active");
  expect(entryChangeLabel("active", "failed", true)).toBe("Could not publish");
  expect(entryChangeLabel("active", "pending", true)).toBe("Awaiting approval");
  expect(entryChangeLabel("active", "unknown", true)).toBe("Not confirmed");
  expect(entryChangeLabel("draft", "failed", true)).toBe("Could not set draft");
});
