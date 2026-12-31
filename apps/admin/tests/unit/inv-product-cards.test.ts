import { describe, expect, it } from "vitest";
import type { MetafieldDefinition, MetafieldRow } from "../../src/lib/inv/catalog.ts";
import {
  customsPatch, customsProblem,
  metafieldChanges,
  metafieldDrafts,
  metafieldLabel,
  metafieldNameProblem,
  newMetafieldDraft,
  restoreHiddenEdits,
  scopeProductMetafields,
  variantDraft,
  variantPatch,
} from "../../src/lib/inv/product-cards.ts";

const saved = { barcode: null, inventoryTracked: true, inventoryPolicy: "deny" as const, taxable: true, requiresShipping: true };
const mf = (namespace: string, key: string, value: string, type = "single_line_text_field"): MetafieldRow => ({ id: `${namespace}.${key}`, ownerType: "PRODUCT", ownerId: "p", namespace, key, type, value });
const def = (namespace: string, key: string, name: string, type = "single_line_text_field"): MetafieldDefinition => ({ id: name, ownerType: "PRODUCT", namespace, key, name, type });

describe("conditional product metafields", () => {
  const rows = [mf("spec", "size", "M"), mf("custom", "size", "classic"), mf("custom", "legacy", "untouched")];
  const defs = [
    { ...def("spec", "size", "Shirt size"), categoryIds: ["aa-1", "aa-2"] },
    { ...def("spec", "sole", "Sole"), categoryIds: ["aa-3"] },
    def("custom", "size", "Fit"),
  ];

  it("shows only exact category matches, alongside global and undefined fields", () => {
    const drafts = metafieldDrafts(rows, defs);
    for (const id of ["aa-1", "aa-2"]) {
      expect(scopeProductMetafields(defs, id, rows, drafts).visible.map(metafieldLabel)).toEqual(["Shirt size", "Fit", "custom.legacy"]);
    }
    for (const id of ["aa-1-1", null]) {
      expect(scopeProductMetafields(defs, id, rows, drafts).visible.map(metafieldLabel)).toEqual(["Fit", "custom.legacy"]);
    }
  });

  it("edits and removes visible rows without overwriting or deleting saved values after a category change", () => {
    const drafts = metafieldDrafts(rows, defs);
    const moved = scopeProductMetafields(defs, "aa-3", rows, drafts);
    expect(metafieldChanges(moved.saved, moved.visible)).toEqual({ set: [], remove: [] });
    const edited = moved.visible.filter((d) => d.name !== "Fit").map((d) => d.name === "Sole" ? { ...d, value: "Rubber" } : d);
    expect(metafieldChanges(moved.saved, edited)).toEqual({
      set: [{ namespace: "spec", key: "sole", type: "single_line_text_field", value: "Rubber" }],
      remove: [{ namespace: "custom", key: "size" }],
    });
    const restored = scopeProductMetafields(defs, "aa-1", rows, [...moved.hidden, ...edited]);
    expect(restored.visible.find((d) => d.name === "Shirt size")?.value).toBe("M");
  });

  it("carries only edited hidden fields through a refresh after saving a different category", () => {
    const oldDrafts = metafieldDrafts(rows, defs).map((d) => d.name === "Shirt size" ? { ...d, value: "XL" } : d);
    const shoes = scopeProductMetafields(defs, "aa-3", rows, oldDrafts);
    expect(metafieldChanges(shoes.saved, shoes.visible)).toEqual({ set: [], remove: [] });
    const refreshed = [...rows, mf("spec", "sole", "Rubber")];
    const restored = restoreHiddenEdits(metafieldDrafts(refreshed, defs), shoes.hiddenEdits);
    const shirts = scopeProductMetafields(defs, "aa-1", refreshed, restored);
    expect(shirts.hiddenEdits.size).toBe(0);
    expect(metafieldChanges(shirts.saved, shirts.visible)).toEqual({
      set: [{ namespace: "spec", key: "size", type: "single_line_text_field", value: "XL" }],
      remove: [],
    });
    expect(restoreHiddenEdits(metafieldDrafts(refreshed, defs), shirts.hiddenEdits).find((d) => d.key === "sole")?.value).toBe("Rubber");
  });

  it("retains hidden additions, clears and removals without replacing untouched server values", () => {
    const drafts = metafieldDrafts(rows, defs);
    const changed = drafts.map((d) => d.name === "Sole" ? { ...d, value: "Foam" } : d);
    const added = scopeProductMetafields(defs, null, rows, changed);
    const latest = [mf("spec", "size", "L"), ...rows.slice(1)];
    const restored = restoreHiddenEdits(metafieldDrafts(latest, defs), added.hiddenEdits);
    expect(restored.find((d) => d.name === "Sole")?.value).toBe("Foam");
    expect(restored.find((d) => d.name === "Shirt size")?.value).toBe("L");
    for (const pending of [
      drafts.map((d) => d.name === "Shirt size" ? { ...d, value: "" } : d),
      drafts.filter((d) => d.name !== "Shirt size"),
    ]) {
      const moved = scopeProductMetafields(defs, "aa-3", rows, pending);
      expect(metafieldChanges(moved.saved, moved.visible)).toEqual({ set: [], remove: [] });
      const back = restoreHiddenEdits(metafieldDrafts(rows, defs), moved.hiddenEdits);
      expect(metafieldChanges(rows, back).remove).toEqual([{ namespace: "spec", key: "size" }]);
    }
  });

  it("does not submit even whitespace normalization for managed fields", () => {
    const managed = [mf("app--314", "size", " S "), mf("spec", "colour", " red ")];
    const drafts = metafieldDrafts(managed, [{ ...def("spec", "colour", "Colour"), appId: "app-1" }]);
    expect(drafts.every((d) => d.appOwned)).toBe(true);
    expect(metafieldChanges(managed, drafts)).toEqual({ set: [], remove: [] });
    expect(metafieldNameProblem({ namespace: " app--314 ", key: "size", value: "XL" })).toMatch(/reserved/);
  });

  it("blocks a manual row targeting an excluded definition and fails closed if definitions are unavailable", () => {
    const drafts = [...metafieldDrafts(rows, defs), newMetafieldDraft({ namespace: "spec", key: " size ", value: "L" })];
    expect(scopeProductMetafields(defs, null, rows, drafts).conflict).toBe(true);
    const failed = scopeProductMetafields(null, "aa-1", rows, drafts);
    expect(failed.visible).toEqual([]);
    expect(metafieldChanges(failed.saved, failed.visible)).toEqual({ set: [], remove: [] });
  });
});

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

describe("variant customs details", () => {
  const saved = { countryOfOrigin: "GB", hsCode: "6109.10" };
  it("only writes known fields that changed", () => {
    expect(customsPatch(saved, saved)).toEqual({});
    expect(customsPatch({}, saved)).toEqual({});
    expect(customsPatch(saved, { countryOfOrigin: "CA", hsCode: "" })).toEqual({ countryOfOrigin: "CA", hsCode: null });
    expect(customsPatch(saved, { countryOfOrigin: "", hsCode: " 6109.10 " })).toEqual({ countryOfOrigin: null });
  });
  it("accepts dotted customs codes and rejects invalid groups", () => {
    expect(customsProblem("6109.10")).toBeNull();
    expect(customsProblem("")).toBeNull();
    expect(customsProblem("6109.10000")).toBeTruthy();
    expect(customsProblem("123")).toBeTruthy();
  });
});

it("uses choices for stored and empty custom fields without changing the saved value", () => {
  const glaze = { ...def("custom", "glaze", "Glaze"), validations: [{ name: "choices", value: '["Moss","Clay"]' }] };
  const stored = [mf("custom", "glaze", "Blue")];
  for (const rows of [[], stored]) {
    const drafts = metafieldDrafts(rows, [glaze]);
    expect(drafts[0]?.choices).toEqual(["Moss", "Clay"]);
    expect(metafieldChanges(rows, drafts)).toEqual({ set: [], remove: [] });
  }
});
