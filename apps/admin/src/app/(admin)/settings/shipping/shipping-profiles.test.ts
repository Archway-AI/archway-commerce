import { describe, expect, it } from "vitest";
import {
  MAX_PROFILE_PRODUCTS, profileNameProblem, profileOutcome, profileRequest, toProfileView,
  type ProfileView,
} from "./shipping-profiles-model.ts";
import {
  EMPTY_PACKAGE_FORM, packageBody, packageFormFor, packageOutcome, packageRequest, toPackageView, validatePackageForm,
  type PackageForm, type PackageView,
} from "./saved-packages-model.ts";

const ID = "0190f5a2-1111-7222-8333-944455556666";
const PRODUCT = "0190f5a2-2222-7222-8333-944455556666";
const profile = (over: Partial<ProfileView> = {}): ProfileView => ({ id: ID, name: "Fragile", isDefault: false, version: 4, zoneCount: 2, productCount: 3, ...over });

describe("shipping profile view", () => {
  it("keeps only the allowlisted fields and counts a missing productCount as 0", () => {
    expect(toProfileView({ id: ID, name: "Fragile", isDefault: false, version: 4, zoneCount: 2, created: "x", updated: "y" } as never))
      .toEqual({ id: ID, name: "Fragile", isDefault: false, version: 4, zoneCount: 2, productCount: 0 });
  });
});

describe("profile name", () => {
  it.each([["Fragile", null], ["", "Enter a name."], ["   ", "Enter a name."], ["x".repeat(121), "Use at most 120 characters."]])("%j", (name, problem) => {
    expect(profileNameProblem(name)).toBe(problem);
  });
});

describe("profile requests", () => {
  it("creates with a trimmed name and the idempotency key", () => {
    expect(profileRequest({ kind: "create", name: " Fragile ", idempotencyKey: "k" })).toEqual({ method: "POST", path: "/shipping-profiles", body: { name: "Fragile" }, idempotencyKey: "k" });
  });
  it("renames with the version the page read, and says when nothing changed", () => {
    expect(profileRequest({ kind: "rename", profile: profile(), name: "Glass" })).toEqual({ method: "PATCH", path: `/shipping-profiles/${ID}`, body: { name: "Glass", expectedVersion: 4 } });
    expect(profileRequest({ kind: "rename", profile: profile(), name: " Fragile " })).toEqual({ problem: "Nothing changed." });
  });
  it("deletes with expectedVersion, and refuses the general profile", () => {
    expect(profileRequest({ kind: "delete", profile: profile() })).toEqual({ method: "DELETE", path: `/shipping-profiles/${ID}`, body: { expectedVersion: 4 } });
    expect(profileRequest({ kind: "delete", profile: profile({ isDefault: true }) })).toEqual({ problem: "The general profile cannot be changed here." });
  });
  it("sets products as a de-duplicated list of ids, up to the limit", () => {
    expect(profileRequest({ kind: "set_products", id: ID, productIds: [PRODUCT, PRODUCT] })).toEqual({ method: "PUT", path: `/shipping-profiles/${ID}/products`, body: { productIds: [PRODUCT] } });
    expect(profileRequest({ kind: "set_products", id: ID, productIds: ["nope"] })).toEqual({ problem: "Unknown product." });
    const many = Array.from({ length: MAX_PROFILE_PRODUCTS + 1 }, (_, i) => `0190f5a2-${String(i).padStart(4, "0")}-7222-8333-944455556666`);
    expect(profileRequest({ kind: "set_products", id: ID, productIds: many })).toEqual({ problem: `Choose at most ${MAX_PROFILE_PRODUCTS} products.` });
  });
  it("refuses an id that is not a uuid", () => {
    expect(profileRequest({ kind: "set_products", id: "x", productIds: [] })).toEqual({ problem: "Unknown shipping profile." });
  });
});

describe("profile outcome", () => {
  it("reads a version conflict, a name already used and a refusal", () => {
    expect(profileOutcome({ ok: true, pendingApproval: null })).toEqual({ kind: "saved" });
    expect(profileOutcome({ ok: false, status: 409, error: "Version conflict. The current version is 5" })).toEqual({ kind: "conflict" });
    expect(profileOutcome({ ok: false, status: 409, error: "x", userErrors: [{ field: ["name"], message: 'a shipping profile named "A" already exists' }] }))
      .toEqual({ kind: "error", message: 'a shipping profile named "A" already exists', fields: { name: 'a shipping profile named "A" already exists' } });
    expect(profileOutcome({ ok: false, status: 404, error: "x" })).toMatchObject({ kind: "error", message: expect.stringContaining("no longer exists") });
  });
});

const pkg = (over: Partial<PackageView> = {}): PackageView => ({ id: ID, name: "Small box", kind: "box", lengthMm: 200, widthMm: 150, heightMm: 100, emptyWeightGrams: 80, isDefault: false, version: 2, ...over });
const form = (over: Partial<PackageForm> = {}): PackageForm => ({ ...packageFormFor(pkg()), ...over });

describe("package view and form", () => {
  it("allowlists fields, and the form starts from the view as text", () => {
    expect(toPackageView({ ...pkg(), created: "x", updated: "y" } as never)).toEqual(pkg());
    expect(packageFormFor(pkg())).toEqual({ name: "Small box", kind: "box", lengthMm: "200", widthMm: "150", heightMm: "100", emptyWeightGrams: "80", isDefault: false });
  });
  it("validates name, sides and weight", () => {
    expect(validatePackageForm(form())).toEqual({});
    expect(validatePackageForm(EMPTY_PACKAGE_FORM)).toMatchObject({ name: "Enter a name.", lengthMm: "Enter a whole number from 1 to 5000.", widthMm: expect.any(String), heightMm: expect.any(String) });
    expect(validatePackageForm(form({ lengthMm: "5001", widthMm: "1.5", heightMm: "0" }))).toMatchObject({ lengthMm: expect.any(String), widthMm: expect.any(String), heightMm: expect.any(String) });
    expect(validatePackageForm(form({ emptyWeightGrams: "100001" }))).toEqual({ emptyWeightGrams: "Enter a whole number from 0 to 100000." });
    expect(validatePackageForm(form({ emptyWeightGrams: "" }))).toEqual({});
  });
});

describe("package requests", () => {
  it("creates with numbers, not text", () => {
    expect(packageBody(form({ isDefault: true }))).toEqual({ name: "Small box", kind: "box", lengthMm: 200, widthMm: 150, heightMm: 100, emptyWeightGrams: 80, isDefault: true });
    expect(packageRequest({ kind: "create", form: form(), idempotencyKey: "k" })).toMatchObject({ method: "POST", path: "/packages", idempotencyKey: "k" });
  });
  it("updates only changed fields with expectedVersion, or says nothing changed", () => {
    expect(packageRequest({ kind: "update", pkg: pkg(), form: form({ name: "Big box", heightMm: "120" }) }))
      .toEqual({ method: "PATCH", path: `/packages/${ID}`, body: { name: "Big box", heightMm: 120, expectedVersion: 2 } });
    expect(packageRequest({ kind: "update", pkg: pkg(), form: form() })).toEqual({ problem: "Nothing changed." });
  });
  it("makes a package the default, and deletes with expectedVersion", () => {
    expect(packageRequest({ kind: "make_default", pkg: pkg() })).toEqual({ method: "PATCH", path: `/packages/${ID}`, body: { isDefault: true, expectedVersion: 2 } });
    expect(packageRequest({ kind: "make_default", pkg: pkg({ isDefault: true }) })).toEqual({ problem: "Nothing changed." });
    expect(packageRequest({ kind: "delete", pkg: pkg() })).toEqual({ method: "DELETE", path: `/packages/${ID}`, body: { expectedVersion: 2 } });
  });
  it("checks the form again and the id", () => {
    expect(packageRequest({ kind: "create", form: EMPTY_PACKAGE_FORM, idempotencyKey: "k" })).toEqual({ problem: "Enter a name." });
    expect(packageRequest({ kind: "delete", pkg: pkg({ id: "x" }) })).toEqual({ problem: "Unknown package." });
  });
  it("reads outcomes", () => {
    expect(packageOutcome({ ok: false, status: 409, error: "Version conflict. The current version is 3" })).toEqual({ kind: "conflict" });
    expect(packageOutcome({ ok: false, status: 404, error: "x" })).toMatchObject({ kind: "error", message: expect.stringContaining("no longer exists") });
  });
});
