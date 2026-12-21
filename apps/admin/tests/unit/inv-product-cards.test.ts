import { describe, expect, it } from "vitest";
import type { MetafieldDefinition, MetafieldRow } from "../../src/lib/inv/catalog.ts";
import {
  metafieldChanges,
  metafieldDrafts,
  metafieldLabel,
  metafieldNameProblem,
  newMetafieldDraft,
  variantDraft,
  variantPatch,
} from "../../src/lib/inv/product-cards.ts";

const saved = { barcode: null, inventoryTracked: true, inventoryPolicy: "deny" as const, taxable: true, requiresShipping: true };
const mf = (namespace: string, key: string, value: string, type = "single_line_text_field"): MetafieldRow => ({ id: `${namespace}.${key}`, ownerType: "PRODUCT", ownerId: "p", namespace, key, type, value });
const def = (namespace: string, key: string, name: string, type = "single_line_text_field"): MetafieldDefinition => ({ id: name, ownerType: "PRODUCT", namespace, key, name, type });

describe("variantPatch", () => {
  it("is empty when nothing changed", () => {
    expect(variantPatch(saved, variantDraft(saved))).toEqual({});
  });
  it("carries only the fields that changed, and never a price", () => {
    const draft = { ...variantDraft(saved), barcode: " 012345 ", inventoryPolicy: "continue" as const, taxable: false };
    expect(variantPatch(saved, draft)).toEqual({ barcode: "012345", inventoryPolicy: "continue", taxable: false });
  });
  it("clears a barcode with null, and toggles tracking and shipping", () => {
    const had = { ...saved, barcode: "999" };
    expect(variantPatch(had, { ...variantDraft(had), barcode: "  ", inventoryTracked: false, requiresShipping: false })).toEqual({
      barcode: null,
      inventoryTracked: false,
      requiresShipping: false,
    });
  });
});

describe("metafield drafts", () => {
  it("lists stored values, then definitions that have no value, and names rows by definition", () => {
    const drafts = metafieldDrafts([mf("custom", "material", "Cotton")], [def("custom", "material", "Material"), def("custom", "fit", "Fit")]);
    expect(drafts.map((d) => [d.namespace, d.key, d.value, d.name])).toEqual([
      ["custom", "material", "Cotton", "Material"],
      ["custom", "fit", "", "Fit"],
    ]);
    expect(metafieldLabel(drafts[0]!)).toBe("Material");
    expect(metafieldLabel({ namespace: "custom", key: "x1", name: null })).toBe("custom.x1");
  });
});

describe("metafieldChanges", () => {
  const rows = [mf("custom", "material", "Cotton"), mf("custom", "origin", "Peru")];

  it("is empty when the drafts equal what is stored", () => {
    expect(metafieldChanges(rows, metafieldDrafts(rows, []))).toEqual({ set: [], remove: [] });
  });
  it("sets an edited value and a new row, and ignores an empty new row", () => {
    const drafts = metafieldDrafts(rows, []);
    drafts[0]!.value = "Linen";
    drafts.push(newMetafieldDraft({ key: "care", value: "Cold wash" }), newMetafieldDraft());
    expect(metafieldChanges(rows, drafts)).toEqual({
      set: [
        { namespace: "custom", key: "material", type: "single_line_text_field", value: "Linen" },
        { namespace: "custom", key: "care", type: "single_line_text_field", value: "Cold wash" },
      ],
      remove: [],
    });
  });
  it("removes a stored value that was cleared and one whose row was dropped", () => {
    const drafts = metafieldDrafts(rows, []);
    drafts[0]!.value = "  ";
    drafts.pop();
    expect(metafieldChanges(rows, drafts)).toEqual({ set: [], remove: [{ namespace: "custom", key: "material" }, { namespace: "custom", key: "origin" }] });
  });
  it("sets a value for a definition that had none", () => {
    const drafts = metafieldDrafts([], [def("custom", "fit", "Fit")]);
    drafts[0]!.value = "Slim";
    expect(metafieldChanges([], drafts).set).toEqual([{ namespace: "custom", key: "fit", type: "single_line_text_field", value: "Slim" }]);
  });
  it("keeps line breaks in multi-line text", () => {
    const d = newMetafieldDraft({ key: "notes", type: "multi_line_text_field", value: "a\nb\n" });
    expect(metafieldChanges([], [d]).set[0]!.value).toBe("a\nb\n");
  });
});

describe("metafieldNameProblem", () => {
  it("accepts the engine's pattern and names what to fix", () => {
    expect(metafieldNameProblem({ namespace: "custom", key: "material", value: "x" })).toBeNull();
    expect(metafieldNameProblem({ namespace: "custom", key: "a", value: "x" })).toMatch(/key/);
    expect(metafieldNameProblem({ namespace: "my space", key: "material", value: "x" })).toMatch(/namespace/);
    expect(metafieldNameProblem({ namespace: "custom", key: "", value: "" })).toBeNull();
  });
});
