import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fieldError, interpretResponse } from "../../src/lib/settings-write.ts";
import { buildValidations, canBeList, categoryConstraints, splitType, typeLabel, validationFromText, validationToText, VALIDATION_FIELDS } from "../../src/lib/custom-data.ts";
import { noticeFrom } from "../../src/components/use-settings-write.ts";

describe("product category constraints", () => {
  const a = "gid://shopify/TaxonomyCategory/aa-1";
  const b = "gid://shopify/TaxonomyCategory/aa-2";

  it("creates an unrestricted definition by default and sends unique category GIDs in selection order", () => {
    expect(categoryConstraints([])).toEqual({});
    expect(categoryConstraints(["aa-2", "aa-1", "aa-2"])).toEqual({ constraints: { key: "category", values: [b, a] } });
  });

  it("diffs existing categories, skips unchanged sets and explicitly clears the last restriction", () => {
    expect(categoryConstraints(["aa-1"], [])).toEqual({ constraintsUpdates: { key: "category", values: [{ create: a }] } });
    expect(categoryConstraints(["aa-2", "aa-3"], ["aa-3", "aa-1"])).toEqual({ constraintsUpdates: { key: "category", values: [{ delete: a }, { create: b }] } });
    expect(categoryConstraints(["aa-2", "aa-1"], ["aa-1", "aa-2"])).toEqual({});
    expect(categoryConstraints([], ["aa-2"])).toEqual({ constraintsUpdates: { key: null, values: null } });
    expect(categoryConstraints([], [])).toEqual({});
  });

  it("keeps nested constraint errors off the definition key input", () => {
    const errors = [{ code: "INVALID_CONSTRAINTS", field: ["definition", "constraints", "key"], message: "Invalid constraint" }];
    expect(fieldError(errors, "constraints")).toBe("Invalid constraint");
    expect(fieldError(errors, "key")).toBeNull();
  });
});

describe("interpretResponse", () => {
  it("a 2xx is ok and keeps the body", () => {
    expect(interpretResponse(201, { id: "x" })).toEqual({ kind: "ok", data: { id: "x" } });
  });
  it("a 202 with a pending approval is pending, not ok", () => {
    expect(interpretResponse(202, { status: "pending_approval", reason: "Needs an owner" })).toEqual({ kind: "pending", reason: "Needs an owner" });
  });
  it("a refusal carries the engine's first userError message and all userErrors", () => {
    const userErrors = [{ field: ["definition", "key"], message: "A product definition for specs.sku already exists", code: "TAKEN" }];
    expect(interpretResponse(409, { userErrors })).toEqual({ kind: "error", message: userErrors[0]!.message, userErrors });
  });
  it("a stale version is a conflict", () => {
    expect(interpretResponse(409, { error: "Stale version: the item changed since you read it" }).kind).toBe("conflict");
  });
  it("an unreadable body still gives a plain error", () => {
    expect(interpretResponse(500, null)).toMatchObject({ kind: "error", message: "That change was not saved (500)." });
  });
});

describe("noticeFrom", () => {
  it("shows pending as plain words with no policy codes", () => {
    const n = noticeFrom({ kind: "pending", reason: "cm.shop.secret_set needs level 1" });
    expect(n).toEqual({ kind: "pending", message: "Needs approval from an owner. Nothing has changed yet." });
  });
  it("shows nothing for a success", () => {
    expect(noticeFrom({ kind: "ok", data: {} })).toBeNull();
  });
});

describe("fieldError", () => {
  const errors = [
    { field: ["definition", "validations", "0", "name"], message: "bad rule", code: "INVALID_OPTION" },
    { field: ["definition", "name"], message: "name too short", code: "TOO_SHORT" },
  ];
  it("keeps a validation error out from under the Name box", () => {
    expect(fieldError(errors, "name")).toBe("name too short");
    expect(fieldError(errors, "validations")).toBe("bad rule");
  });
  it("is null when nothing matches", () => {
    expect(fieldError(errors, "key")).toBeNull();
  });
});

describe("custom data helpers", () => {
  it("splits and labels list types", () => {
    expect(splitType("list.number_integer")).toEqual({ list: true, base: "number_integer" });
    expect(typeLabel("list.number_integer")).toBe("List of integer");
    expect(typeLabel("single_line_text_field")).toBe("Single line text");
  });
  it("only some types can be lists", () => {
    expect(canBeList("single_line_text_field")).toBe(true);
    expect(canBeList("boolean")).toBe(false);
    expect(canBeList("multi_line_text_field")).toBe(false);
  });
  it("turns lines into a JSON list and back", () => {
    const choices = VALIDATION_FIELDS.single_line_text_field!.find((f) => f.name === "choices")!;
    expect(validationFromText(choices, " S\nM \n\nL ")).toBe('["S","M","L"]');
    expect(validationToText(choices, '["S","M","L"]')).toBe("S\nM\nL");
    expect(validationFromText(choices, "  ")).toBeNull();
  });
  it("sends typed rules, drops emptied ones and keeps stored rules the form does not show", () => {
    const sent = buildValidations("single_line_text_field", { min: "2", max: "", regex: "^a$" }, [{ name: "max", value: "9" }, { name: "something_else", value: "kept" }]);
    expect(sent).toEqual([{ name: "min", value: "2" }, { name: "regex", value: "^a$" }, { name: "something_else", value: "kept" }]);
  });
  it("shows list rules only for list types", () => {
    expect(buildValidations("list.number_integer", { "list.max": "3", max: "5" }, [])).toEqual([{ name: "max", value: "5" }, { name: "list.max", value: "3" }]);
    expect(buildValidations("number_integer", { "list.max": "3" }, [])).toEqual([]);
  });
});

describe("settings screens use plain language", () => {
  const roots = ["src/app/(admin)/settings/custom-data", "src/app/(admin)/settings/payments", "src/app/(admin)/settings/domains", "src/app/(admin)/settings/customer-events"];
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.tsx$/.test(n) ? [p] : []; });
  // Include the shared settings frame in the copy checks.
  const sources = [...roots.flatMap(files), "src/components/settings-screen.tsx"].map((f) => [f, readFileSync(f, "utf8")] as const);

  it("has screens to check", () => {
    expect(sources.length).toBeGreaterThan(10);
  });
  it.each(sources)("%s names no governed action, level or policy code", (_f, text) => {
    expect(text).not.toMatch(/\bcm\.[a-z_]+\.[a-z_]+/);
    expect(text).not.toMatch(/\bLevel [0-9]\b/);
    expect(text).not.toMatch(/pending_approval|governed/i);
  });
  it.each(sources)("%s never prints an id to the person", (_f, text) => {
    expect(text).not.toMatch(/\{(?:d|definition|res\.data|initial)\.id\}<\//);
  });
});
