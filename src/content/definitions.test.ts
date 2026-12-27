// Settings > Custom data through the real app: metafield definitions in Shopify's input shape (access, capabilities, validations, pin), pinning,
// the validations a value is held to, and metaobject definitions with access, capabilities and field descriptions.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { canVerifyValidations, checkValidationInput, regexBudget, unsafeRegex, validationProblem } from "./validations.ts";
import { normalizeValue, parseType } from "./values.ts";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

describe("validations registry", () => {
  test("a stored rule with no value evaluator cannot certify a definition match", () => {
    for (const [type, name] of [
      ["json", "schema"], ["list.mixed_reference", "metaobject_definition_ids"], ["metaobject_reference", "metaobject_definition_type"],
      ["dimension", "max"], ["list.weight", "min"], ["volume", "max"], ["single_line_text_field", "unrecognized"],
    ]) assert.equal(canVerifyValidations(type, [{ name, value: "1" }]), false, `${type}.${name}`);
    assert.equal(canVerifyValidations("list.weight", [{ name: "list.min", value: "1" }]), true);
    assert.equal(canVerifyValidations("number_integer", [{ name: "min", value: "0" }]), true);
    assert.equal(canVerifyValidations("number_integer", [null]), false);
  });

  test("definition and field references are stored as Shopify GIDs", () => {
    const name = "metaobject_definition_id";
    const check = (value: string) => checkValidationInput("metaobject_reference", [{ name, value }]);
    assert.deepEqual(check("gid://archway/MetaobjectDefinition/23"), [{ name, value: "gid://shopify/MetaobjectDefinition/23" }]);
    assert.throws(() => check("gid://unknown/MetaobjectDefinition/23"));
    assert.throws(() => check("gid://archway/Metaobject/23"));
    assert.equal(normalizeValue("metaobject_reference", "gid://archway/Metaobject/23"), "gid://shopify/Metaobject/23");
  });

  test("a name the type does not take is INVALID_OPTION, a repeat is DUPLICATE_OPTION, a bad value is INVALID", () => {
    const code = (type: string, raw: unknown) => { try { checkValidationInput(type, raw); } catch (e) { return (e as { userErrors: { code: string; field: string[] }[] }).userErrors[0]; } return null; };
    assert.deepEqual(code("number_integer", [{ name: "regex", value: "a" }]), { field: ["definition", "validations", "0", "name"], message: "number_integer takes no validation named regex", code: "INVALID_OPTION" });
    assert.equal(code("single_line_text_field", [{ name: "min", value: "1" }, { name: "min", value: "2" }])?.code, "DUPLICATE_OPTION");
    assert.equal(code("single_line_text_field", [{ name: "min", value: "many" }])?.code, "INVALID");
    assert.equal(code("single_line_text_field", [{ name: "choices", value: "not json" }])?.code, "INVALID");
    assert.equal(code("single_line_text_field", [{ name: "constructor", value: "1" }])?.code, "INVALID_OPTION");
    assert.equal(code("list.single_line_text_field", [{ name: "list.max", value: "3" }, { name: "max", value: "9" }]), null);
    assert.equal(code("single_line_text_field", [{ name: "list.max", value: "3" }])?.code, "INVALID_OPTION", "list.max is for list types only");
    assert.equal(code("boolean", [{ name: "min", value: "1" }])?.code, "INVALID_OPTION");
    assert.deepEqual(checkValidationInput("number_integer", undefined), undefined);
  });

  test("a pattern that could backtrack without end is refused", () => {
    assert.match(unsafeRegex("(a+)+$") ?? "", /cannot be repeated/);
    assert.match(unsafeRegex("(a|b*)*") ?? "", /cannot be repeated/);
    assert.match(unsafeRegex("(a)\\1") ?? "", /back references/);
    assert.match(unsafeRegex("a".repeat(201)) ?? "", /at most 200/);
    assert.match(unsafeRegex("(a|a)*$") ?? "", /cannot be repeated/);
    assert.match(unsafeRegex("(a|aa)+$") ?? "", /cannot be repeated/);
    assert.match(unsafeRegex("a*a*a*a*a*a*b") ?? "", /too long to check/);
    assert.match(unsafeRegex("a{1,2000}") ?? "", /too long to check/);
    assert.match(unsafeRegex("^(?=a)") ?? "", /look-around/);
    assert.match(unsafeRegex("(a") ?? "", /opening bracket/);
    assert.match(unsafeRegex("^\\w+@\\w+\\.\\w+$") ?? "", /too long to check/, "three open-ended repeats are over the budget");
    assert.equal(unsafeRegex("^\\w{1,64}@\\w{1,64}\\.\\w{2,10}$"), null, "bounded repeats are within it");
    assert.equal(unsafeRegex("^[a-z]*[a-z]*$"), null, "anchored, two open-ended repeats are within it");
    assert.equal(unsafeRegex("^(\\d{3}-)?\\d{4}$"), null, "a group may be optional");
    assert.equal(unsafeRegex("^[A-Z]{2}-\\d{4}$"), null);
    assert.equal(unsafeRegex("^(red|green|blue)$"), null);
  });

  test("a value is held to what the definition says, item by item for a list", () => {
    const rules = (...v: [string, string][]) => v.map(([name, value]) => ({ name, value }));
    assert.equal(validationProblem("single_line_text_field", rules(["min", "3"]), "ab"), "must be at least 3 characters");
    assert.equal(validationProblem("single_line_text_field", rules(["regex", "^[A-Z]{2}-\\d{4}$"]), "AB-1234"), null);
    assert.match(validationProblem("single_line_text_field", rules(["regex", "^[A-Z]{2}-\\d{4}$"]), "ab-12") ?? "", /does not match/);
    assert.match(validationProblem("single_line_text_field", rules(["choices", '["S","M"]']), "L") ?? "", /must be one of S, M/);
    assert.match(validationProblem("number_decimal", rules(["max_precision", "2"]), "1.234") ?? "", /at most 2 decimal/);
    assert.match(validationProblem("number_integer", rules(["max", "5"]), "6") ?? "", /at most 5/);
    assert.match(validationProblem("number_integer", rules(["max", "9007199254740992"]), "9007199254740993") ?? "", /at most/);
    assert.match(validationProblem("number_decimal", rules(["min", "-1.00000000000000001"]), "-1.00000000000000002") ?? "", /at least/);
    assert.equal(validationProblem("number_decimal", rules(["max", "-000.00"]), "000.000"), null);
    assert.equal(validationProblem("number_decimal", rules(["min", "1.200"]), "0001.2"), null);
    assert.equal(validationProblem("file_reference", rules(["file_type_options", '["Image"]']), "gid://shopify/MediaImage/12"), null);
    assert.match(validationProblem("list.file_reference", rules(["file_type_options", '["Image"]']), '["gid://shopify/MediaImage/12","gid://shopify/Video/13"]') ?? "", /must be one of Image/);
    assert.match(validationProblem("date", rules(["min", "2026-01-01"]), "2025-12-31") ?? "", /on or after/);
    assert.match(validationProblem("url", rules(["allowed_domains", '["example.com"]']), "https://evil.test/x") ?? "", /domain must be/);
    assert.equal(validationProblem("url", rules(["allowed_domains", '["example.com"]']), "https://shop.example.com/x"), null);
    assert.equal(validationProblem("link", rules(["allowed_domains", '["example.com"]']), '{"text":"Here","url":"https://shop.example.com/x"}'), null);
    assert.match(validationProblem("list.link", rules(["allowed_domains", '["example.com"]']),
      '[{"text":"Here","url":"https://shop.example.com/x"},{"text":"There","url":"https://example.com.evil.test"}]') ?? "", /domain must be/);
    assert.match(validationProblem("list.number_integer", rules(["list.max", "2"]), '["1","2","3"]') ?? "", /at most 2 items/);
    assert.match(validationProblem("list.number_integer", rules(["max", "5"]), '["1","9"]') ?? "", /at most 5/);
    assert.match(validationProblem("money", rules(["max", "10"]), '{"amount":"12.00","currency_code":"USD"}') ?? "", /at most 10/);
  });
});

describe("a stored pattern cannot freeze the engine, and a rule is never skipped", () => {
  const text = (...r: [string, string][]) => r.map(([name, value]) => ({ name, value }));
  test("a value over the limit is refused, not waved through", () => {
    assert.match(validationProblem("single_line_text_field", text(["regex", "^[A-Z]{2}$"]), "A".repeat(1001)) ?? "", /too long to check/);
  });
  test("rules stored before values were checked do not throw: the write is refused with a plain reason", () => {
    assert.match(validationProblem("single_line_text_field", text(["choices", "not json"]), "x") ?? "", /allowed values.*not valid/);
    assert.match(validationProblem("url", text(["allowed_domains", "{}"]), "https://a.test") ?? "", /allowed domains.*not valid/);
    assert.match(validationProblem("single_line_text_field", text(["regex", "("]), "x") ?? "", /not allowed any more/);
    assert.match(validationProblem("single_line_text_field", text(["regex", "(a+)+$"]), "x") ?? "", /not allowed any more/);
  });
  test("rules that cannot be read are refused, not skipped", () => {
    assert.match(validationProblem("number_integer", text(["max", "abc"]), "5") ?? "", /rule max on this field is not valid/);
    assert.match(validationProblem("number_decimal", text(["max_precision", "x"]), "5") ?? "", /rule max_precision/);
    assert.match(validationProblem("date", text(["min", "yesterday"]), "2026-01-01") ?? "", /rule min/);
    assert.match(validationProblem("list.number_integer", text(["list.max", "?"]), "[]") ?? "", /rule list.max/);
    assert.match(validationProblem("list.single_line_text_field", text(["max", "5"]), "not json") ?? "", /not a valid list/);
  });
  test("a stored pattern that does not compile says to edit the definition, not that it ran out of time", () => {
    assert.match(validationProblem("single_line_text_field", text(["regex", "["]), "x") ?? "", /pattern on this field is not valid, edit the definition/);
  });
  test("one request shares its regex budget across list items and fields", () => {
    const slow = "^[a-z]*[a-z]*$";
    const items = JSON.stringify(Array.from({ length: 128 }, () => "a".repeat(400)));
    const budget = regexBudget();
    const problem = validationProblem("list.single_line_text_field", text(["regex", slow]), items, budget);
    assert.ok(problem === null || /in time/.test(problem), `accepted, or refused for time, not ${problem}`);
    assert.ok(budget.left < 50, "the matches used up part of the shared time");
    // Once the time is used up, every further match in the request is refused, whatever the value.
    const spent = regexBudget(0);
    assert.match(validationProblem("single_line_text_field", text(["regex", "^a$"]), "a", spent) ?? "", /in time/);
    assert.match(validationProblem("list.single_line_text_field", text(["regex", "^a$"]), '["a","a"]', spent) ?? "", /in time/);
    // The same budget passed to the next call is the same budget: what the first call used is gone.
    const shared = regexBudget(1e-6);
    for (let i = 0; i < 50 && shared.left > 0; i++) validationProblem("single_line_text_field", text(["regex", "^a+$"]), "a".repeat(900), shared);
    assert.match(validationProblem("single_line_text_field", text(["regex", "^a$"]), "a", shared) ?? "", /in time/);
  });
  test("a bounded repeat costs its size: a pattern that scans 900 characters at every split is refused", () => {
    assert.match(unsafeRegex("^[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{0,9}[a-z]{900}1") ?? "", /too long to check/);
    assert.match(unsafeRegex("^[a-z]{1,900}[a-z]{1,900}[a-z]{1,2}") ?? "", /too long to check/);
    assert.equal(unsafeRegex("^\\w{1,64}@\\w{1,64}\\.\\w{2,10}$"), null);
    assert.equal(unsafeRegex("^[A-Z]{2}-\\d{4}$"), null);
  });
  test("valid values do not use up the time: the watchdog is paid per field, not per item", () => {
    const rules = text(["regex", "^[a-z]{1,10}$"]);
    const list = JSON.stringify(Array.from({ length: 128 }, () => "abc"));
    const budget = regexBudget();
    for (let field = 0; field < 100; field++) assert.equal(validationProblem("list.single_line_text_field", rules, list, budget), null, `field ${field}`);
    assert.ok(budget.left > 0, "100 fields of 128 valid items are within one request's time");
    assert.match(validationProblem("list.single_line_text_field", rules, JSON.stringify(["abc", "ABC", "abc"]), regexBudget()) ?? "", /does not match the pattern/);
  });
  test("a match that is allowed but slow is stopped by the time limit", () => {
    const started = Date.now();
    const problem = validationProblem("single_line_text_field", text(["regex", "^a*a*a*b$"]), "a".repeat(1000));
    assert.ok(Date.now() - started < 1500, "returned in good time");
    assert.ok(problem !== null, "a value that was not checked in time is refused");
  });
});

describe("metafield definitions", () => {
  let s: MockShop;
  let product: { id: string };
  let other: { id: string };
  before(async () => {
    s = await mockShop("defs");
    const rows = await s.t_pool_rows("select id from base.cm__products order by legacy_id limit 2");
    [product, other] = rows as [{ id: string }, { id: string }];
  });
  after(async () => { await s.dropAll(); });

  const define = (body: Record<string, unknown>) => s.admin("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "specs", ...body });
  const list = async (ownerType = "PRODUCT") => (await s.ok("GET", `/metafield-definitions?ownerType=${ownerType}`)).definitions as { id: string; key: string; version: number; pinnedPosition: number | null; metafieldsCount: number; access: Record<string, string>; capabilities: unknown; validations: unknown[] }[];

  test("Shopify's MetafieldDefinitionInput creates a definition, and the read shows access, capabilities, validations and the pin", async () => {
    const res = await define({
      key: "sku_code", name: "SKU code", description: "Our own code", type: "single_line_text_field", pin: true,
      access: { storefront: "NONE" }, capabilities: { uniqueValues: { enabled: true } },
      validations: [{ name: "regex", value: "^[A-Z]{2}-\\d{4}$" }, { name: "max", value: "7" }],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const [d] = await list();
    assert.equal(d.key, "sku_code");
    assert.equal(d.pinnedPosition, 1);
    assert.deepEqual(d.access, { admin: "MERCHANT_READ_WRITE", storefront: "NONE" });
    assert.deepEqual(d.capabilities, { uniqueValues: { enabled: true } });
    assert.deepEqual(d.validations, [{ name: "regex", value: "^[A-Z]{2}-\\d{4}$" }, { name: "max", value: "7" }]);
    assert.equal(d.metafieldsCount, 0);
    const one = await s.ok("GET", `/metafield-definitions/${d.id}`);
    assert.match(one.gid, /^gid:\/\/shopify\/MetafieldDefinition\/\d+$/);
    assert.equal((await s.admin("GET", "/metafield-definitions/00000000-0000-4000-8000-0000000000aa")).status, 404);
  });

  test("a refusal is a userError with Shopify's code and the path into the input", async () => {
    const err = async (body: Record<string, unknown>, status: number) => {
      const res = await define(body);
      assert.equal(res.status, status, JSON.stringify(res.json));
      return res.json.userErrors[0] as { field: string[]; code: string };
    };
    assert.deepEqual(await err({ key: "sku_code", name: "Again", type: "single_line_text_field" }, 409), { field: ["definition", "key"], message: "A product definition for specs.sku_code already exists", code: "TAKEN" });
    assert.equal((await err({ key: "x", name: "Short", type: "single_line_text_field" }, 400)).code, "TOO_SHORT");
    assert.equal((await err({ key: "has space", name: "Bad", type: "single_line_text_field" }, 400)).code, "INVALID_CHARACTER");
    assert.equal((await err({ key: "bad_name", name: "Bad", type: "number_integer", validations: [{ name: "regex", value: "a" }] }, 400)).code, "INVALID_OPTION");
    assert.equal((await err({ key: "admin_open", name: "Bad", type: "number_integer", access: { admin: "MERCHANT_READ" } }, 400)).code, "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
    assert.equal((await err({ key: "caps", name: "Bad", type: "number_integer", capabilities: { adminFilterable: { enabled: true } } }, 400)).code, "INVALID_CAPABILITY");
    assert.equal((await err({ key: "conflict", name: "Bad", type: "number_integer", access: { storefront: "NONE" }, storefrontAccess: true }, 400)).code, "INVALID_INPUT_COMBINATION");
  });

  test("a value is held to the definition's validations and to unique values; each refusal names the metafield", async () => {
    const set = (id: string, value: string) => s.admin("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: id, namespace: "specs", key: "sku_code", value }] });
    const bad = await set(product.id, "ab-12");
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.userErrors[0].field, ["metafields", "0", "value"]);
    assert.equal(bad.json.userErrors[0].code, "INVALID_VALUE");
    assert.equal((await set(product.id, "AB-1234")).status, 200);
    assert.equal((await set(product.id, "AB-1234")).status, 200, "the same resource may write its own value again");
    const dup = await set(other.id, "AB-1234");
    assert.equal(dup.status, 400);
    assert.equal(dup.json.userErrors[0].code, "TAKEN");
    assert.equal((await set(other.id, "CD-5678")).status, 200);
    assert.equal((await list())[0].metafieldsCount, 2);
  });

  test("a definition cannot be made unique while two resources hold the same value", async () => {
    await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "specs", key: "colour", name: "Colour", type: "single_line_text_field" }, 201);
    await s.ok("PUT", "/metafields", { metafields: [
      { ownerType: "PRODUCT", ownerId: product.id, namespace: "specs", key: "colour", value: "red" }, { ownerType: "PRODUCT", ownerId: other.id, namespace: "specs", key: "colour", value: "red" },
    ] });
    const def = (await list()).find((d) => d.key === "colour")!;
    const res = await s.admin("PATCH", `/metafield-definitions/${def.id}`, { expectedVersion: def.version, capabilities: { uniqueValues: { enabled: true } } });
    assert.equal(res.status, 400);
    assert.equal(res.json.userErrors[0].code, "INVALID_CAPABILITY");
  });

  test("update takes the identifiers again but never a new type; validations and access change", async () => {
    const def = (await list()).find((d) => d.key === "colour")!;
    const same = await s.admin("PATCH", `/metafield-definitions/${def.id}`, { expectedVersion: def.version, ownerType: "PRODUCT", namespace: "specs", key: "colour", type: "single_line_text_field", name: "Colour name", access: { storefront: "NONE" }, validations: [{ name: "choices", value: '["red","blue"]' }] });
    assert.equal(same.status, 200, JSON.stringify(same.json));
    const after = (await list()).find((d) => d.key === "colour")!;
    assert.equal(after.access.storefront, "NONE");
    const move = await s.admin("PATCH", `/metafield-definitions/${def.id}`, { expectedVersion: after.version, type: "number_integer" });
    assert.equal(move.status, 400);
    assert.equal(move.json.userErrors[0].code, "INVALID_INPUT_COMBINATION");
    const stale = await s.admin("PATCH", `/metafield-definitions/${def.id}`, { expectedVersion: def.version, name: "Late" });
    assert.equal(stale.status, 409);
  });

  test("pinning numbers the pinned definitions, unpinning and deleting close the gap, and the list shows pinned first", async () => {
    for (const key of ["pin_one", "pin_two", "pin_three"]) await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "pins", key, name: key, type: "single_line_text_field" }, 201);
    const get = async () => (await list()).filter((d) => ["sku_code", "pin_one", "pin_two", "pin_three"].includes(d.key));
    const by = async (key: string) => (await get()).find((d) => d.key === key)!;
    for (const key of ["pin_three", "pin_one", "pin_two"]) {
      const d = await by(key);
      await s.ok("POST", `/metafield-definitions/${d.id}/pin`, { expectedVersion: d.version });
    }
    assert.deepEqual((await get()).map((d) => [d.key, d.pinnedPosition]), [["sku_code", 1], ["pin_three", 2], ["pin_one", 3], ["pin_two", 4]].map(([k, p]) => [k, p]));
    const again = await by("pin_one");
    const dupe = await s.admin("POST", `/metafield-definitions/${again.id}/pin`, { expectedVersion: again.version });
    assert.equal(dupe.status, 409);
    assert.equal(dupe.json.userErrors[0].code, "ALREADY_PINNED");

    const three = await by("pin_three");
    await s.ok("POST", `/metafield-definitions/${three.id}/unpin`, { expectedVersion: three.version });
    assert.deepEqual((await get()).map((d) => [d.key, d.pinnedPosition]), [["sku_code", 1], ["pin_one", 2], ["pin_two", 3], ["pin_three", null]]);
    const unpinned = await by("pin_three");
    const twice = await s.admin("POST", `/metafield-definitions/${unpinned.id}/unpin`, { expectedVersion: unpinned.version });
    assert.equal(twice.json.userErrors[0].code, "NOT_PINNED");

    const one = await by("pin_one");
    await s.ok("DELETE", `/metafield-definitions/${one.id}`, { expectedVersion: one.version });
    assert.deepEqual((await get()).map((d) => [d.key, d.pinnedPosition]), [["sku_code", 1], ["pin_two", 2], ["pin_three", null]]);
    const topics = await s.topics();
    assert.ok(topics.filter((t) => t === "metafield_definitions/update").length >= 4, "a pin is a change to the definition");
  });

  test("the pin limit is 20 per owner type, and the shop cannot be pinned", async () => {
    for (let i = 0; i < 22; i++) await s.ok("POST", "/metafield-definitions", { ownerType: "COLLECTION", namespace: "lim", key: `key_${String(i).padStart(2, "0")}`, name: `k${i}`, type: "single_line_text_field", pin: i < 20 }, 201);
    const rows = await list("COLLECTION");
    assert.equal(rows.filter((d) => d.pinnedPosition !== null).length, 20);
    const over = await s.admin("POST", `/metafield-definitions/${rows.find((d) => d.pinnedPosition === null)!.id}/pin`, { expectedVersion: 1 });
    assert.equal(over.status, 409);
    assert.equal(over.json.userErrors[0].code, "PINNED_LIMIT_REACHED");
    const shop = await s.admin("POST", "/metafield-definitions", { ownerType: "SHOP", namespace: "lim", key: "pinned_shop", name: "x", type: "boolean", pin: true });
    assert.equal(shop.status, 400);
    assert.equal(shop.json.userErrors[0].code, "UNSUPPORTED_PINNING");
    assert.equal((await list("SHOP")).length, 0, "a refused create leaves nothing behind");
  });
});

describe("metaobject definitions", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("modefs"); });
  after(async () => { await s.dropAll(); });

  test("access, capabilities, field descriptions and field validations are written and read in Shopify's shape", async () => {
    const created = await s.ok("POST", "/metaobject-definitions", {
      type: "size_chart", name: "Size chart", description: "Sizes", displayNameKey: "label", access: { storefront: "NONE" }, capabilities: { publishable: { enabled: true } },
      fieldDefinitions: [
        { key: "label", name: "Label", type: "single_line_text_field", required: true, description: "Shown in the picker", validations: [{ name: "max", value: "10" }] },
        { key: "chest", name: "Chest", type: "number_integer", validations: [{ name: "min", value: "50" }] },
      ],
    }, 201);
    const [def] = (await s.ok("GET", "/metaobject-definitions")).definitions;
    assert.match(def.gid, /^gid:\/\/shopify\/MetaobjectDefinition\/\d+$/);
    assert.deepEqual(def.access, { admin: "MERCHANT_READ_WRITE", storefront: "NONE" });
    assert.deepEqual(def.capabilities, { publishable: { enabled: true } });
    assert.equal(def.entriesCount, 0);
    assert.equal(def.fieldDefinitions[0].description, "Shown in the picker");
    assert.deepEqual(def.fieldDefinitions[0].validations, [{ name: "max", value: "10" }]);

    const tooLong = await s.admin("POST", "/metaobjects", { type: "size_chart", fields: { label: "much too long", chest: "60" } });
    assert.equal(tooLong.status, 400);
    assert.deepEqual(tooLong.json.userErrors[0].field, ["metaobject", "fields", "label"]);
    assert.equal(tooLong.json.userErrors[0].code, "INVALID_VALUE");
    assert.equal((await s.admin("POST", "/metaobjects", { type: "size_chart", fields: { label: "M", chest: "40" } })).status, 400);
    const entry = await s.ok("POST", "/metaobjects", { type: "size_chart", handle: "m", fields: { label: "M", chest: "60" }, status: "draft" }, 201);

    // Without the publishable capability there are no drafts: the draft goes live and a new draft is refused.
    await s.ok("PATCH", `/metaobject-definitions/${created.id}`, { expectedVersion: created.version, capabilities: { publishable: { enabled: false } } });
    const [after] = (await s.ok("GET", "/metaobject-definitions")).definitions;
    assert.equal(after.capabilities.publishable.enabled, false);
    assert.equal(after.entriesCount, 1);
    assert.equal((await s.one("select status from base.cm__metaobjects where id = $1", [entry.id])).status, "active");
    const draft = await s.admin("POST", "/metaobjects", { type: "size_chart", handle: "l", fields: { label: "L", chest: "70" }, status: "draft" });
    assert.equal(draft.status, 400);
    assert.equal(draft.json.userErrors[0].code, "CAPABILITY_NOT_ENABLED");
  });

  test("turning publishable off publishes the drafts with an event and a new version for each", async () => {
    const def = (await s.ok("GET", "/metaobject-definitions")).definitions.find((d: { type: string }) => d.type === "size_chart");
    await s.ok("PATCH", `/metaobject-definitions/${def.id}`, { expectedVersion: def.version, capabilities: { publishable: { enabled: true } } });
    const [now] = (await s.ok("GET", "/metaobject-definitions")).definitions;
    const draft = await s.ok("POST", "/metaobjects", { type: "size_chart", handle: "xl", fields: { label: "XL", chest: "110" }, status: "draft" }, 201);
    const view = (await s.ok("GET", "/metaobject-definitions")).definitions[0];
    assert.equal(view.draftEntriesCount, 1);
    const before = (await s.topics()).filter((t) => t === "metaobjects/update").length;
    await s.ok("PATCH", `/metaobject-definitions/${now.id}`, { expectedVersion: view.version, capabilities: { publishable: { enabled: false } } });
    assert.equal((await s.topics()).filter((t) => t === "metaobjects/update").length, before + 1, "one update event for the draft that went live");
    const row = await s.one("select status, version from base.cm__metaobjects where id = $1", [draft.id]);
    assert.deepEqual([row.status, row.version], ["active", draft.version + 1]);
  });

  test("a second definition of the same type is TAKEN, and a type never changes", async () => {
    const dup = await s.admin("POST", "/metaobject-definitions", { type: "size_chart", name: "Again" });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.userErrors[0].code, "TAKEN");
    const [def] = (await s.ok("GET", "/metaobject-definitions")).definitions;
    const rename = await s.admin("PATCH", `/metaobject-definitions/${def.id}`, { expectedVersion: def.version, type: "other" });
    assert.equal(rename.status, 400);
    const admin = await s.admin("PATCH", `/metaobject-definitions/${def.id}`, { expectedVersion: def.version, access: { admin: "MERCHANT_READ" } });
    assert.equal(admin.json.userErrors[0].code, "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
  });

  test("Shopify standard taxonomy metaobject and metafield definitions accept product_taxonomy_value_reference and list.product_taxonomy_value_reference", async () => {
    assert.equal(normalizeValue("product_taxonomy_value_reference", "gid://shopify/TaxonomyValue/1"), "gid://shopify/TaxonomyValue/1");
    assert.equal(normalizeValue("product_taxonomy_value_reference", "gid://archway/TaxonomyValue/color-blue"), "gid://shopify/TaxonomyValue/color-blue");
    assert.equal(
      normalizeValue("list.product_taxonomy_value_reference", JSON.stringify(["gid://shopify/TaxonomyValue/1", "gid://shopify/TaxonomyValue/2"])),
      JSON.stringify(["gid://shopify/TaxonomyValue/1", "gid://shopify/TaxonomyValue/2"]),
    );
    assert.throws(() => normalizeValue("product_taxonomy_value_reference", "gid://shopify/Product/1"));
    assert.throws(() => normalizeValue("list.product_taxonomy_value_reference", JSON.stringify(["gid://shopify/Collection/2"])));

    // Standard shopify--color-pattern metaobject definition + entry
    const moDef = await s.ok("POST", "/metaobject-definitions", {
      type: "shopify--color-pattern",
      name: "Color",
      displayNameKey: "label",
      fieldDefinitions: [
        { key: "label", name: "Label", type: "single_line_text_field", required: true },
        { key: "color_taxonomy_reference", name: "Base color", type: "product_taxonomy_value_reference" },
        { key: "related_taxonomy_references", name: "Related values", type: "list.product_taxonomy_value_reference" },
      ],
    }, 201);
    assert.ok(moDef.id);

    const badEntry = await s.admin("POST", "/metaobjects", {
      type: "shopify--color-pattern",
      handle: "bad-blue",
      fields: { label: "Blue", color_taxonomy_reference: "gid://shopify/Product/42" },
    });
    assert.equal(badEntry.status, 400);

    const entry = await s.ok("POST", "/metaobjects", {
      type: "shopify--color-pattern",
      handle: "cobalt-blue",
      fields: {
        label: "Cobalt Blue",
        color_taxonomy_reference: "gid://shopify/TaxonomyValue/1",
        related_taxonomy_references: JSON.stringify(["gid://shopify/TaxonomyValue/1", "gid://shopify/TaxonomyValue/28"]),
      },
    }, 201);
    assert.ok(entry.id);

    // Product metafield definitions for both scalar and list taxonomy value references
    const scalarMfDef = await s.ok("POST", "/metafield-definitions", {
      ownerType: "PRODUCT",
      namespace: "shopify",
      key: "primary_color",
      name: "Primary color",
      type: "product_taxonomy_value_reference",
    }, 201);
    const listMfDef = await s.ok("POST", "/metafield-definitions", {
      ownerType: "PRODUCT",
      namespace: "shopify",
      key: "target_audiences",
      name: "Target audiences",
      type: "list.product_taxonomy_value_reference",
    }, 201);
    assert.ok(scalarMfDef.id && listMfDef.id);

    const [prod] = await s.t_pool_rows("select id from base.cm__products order by legacy_id limit 1");
    const putOk = await s.ok("PUT", "/metafields", {
      metafields: [
        { ownerType: "PRODUCT", ownerId: prod.id, namespace: "shopify", key: "primary_color", value: "gid://shopify/TaxonomyValue/1" },
        { ownerType: "PRODUCT", ownerId: prod.id, namespace: "shopify", key: "target_audiences", value: JSON.stringify(["gid://shopify/TaxonomyValue/10", "gid://shopify/TaxonomyValue/11"]) },
      ],
    });
    assert.equal(putOk.metafields.length, 2);

    const putBad = await s.admin("PUT", "/metafields", {
      metafields: [
        { ownerType: "PRODUCT", ownerId: prod.id, namespace: "shopify", key: "primary_color", value: "gid://shopify/Product/99" },
      ],
    });
    assert.equal(putBad.status, 400);
  });

  test("Shopify standard id field type works across metaobject and metafield definitions, validations, and values while rejecting list.id", async () => {
    assert.deepEqual(parseType("id"), { list: false, base: "id" });
    assert.equal(parseType("list.id"), null);
    assert.equal(normalizeValue("id", "kb-fact-001"), "kb-fact-001");
    assert.equal(normalizeValue("id", "ext_9901:v2"), "ext_9901:v2");
    assert.throws(() => normalizeValue("id", ""));
    assert.throws(() => normalizeValue("id", "   "));
    assert.throws(() => normalizeValue("id", "line1\nline2"));
    assert.throws(() => normalizeValue("list.id", JSON.stringify(["kb-fact-001"])));

    // Supported validations on id match Shopify: min, max, regex (not choices or list.min).
    assert.deepEqual(checkValidationInput("id", [{ name: "min", value: "3" }, { name: "max", value: "64" }, { name: "regex", value: "^[a-z0-9_-]+$" }]), [
      { name: "min", value: "3" },
      { name: "max", value: "64" },
      { name: "regex", value: "^[a-z0-9_-]+$" },
    ]);
    assert.throws(() => checkValidationInput("id", [{ name: "choices", value: '["a","b"]' }]));
    assert.equal(validationProblem("id", [{ name: "min", value: "4" }, { name: "regex", value: "^kb-" }], "kb-123"), null);
    assert.match(validationProblem("id", [{ name: "min", value: "4" }], "kb") ?? "", /at least 4/);
    assert.match(validationProblem("id", [{ name: "regex", value: "^kb-" }], "ext-123") ?? "", /does not match/);

    // Standard shopify--knowledge-base-fact metaobject definition + entry.
    const kbDef = await s.ok("POST", "/metaobject-definitions", {
      type: "shopify--knowledge-base-fact",
      name: "Knowledge base fact",
      displayNameKey: "question",
      fieldDefinitions: [
        { key: "external_id", name: "External ID", type: "id", validations: [{ name: "max", value: "64" }] },
        { key: "question", name: "Question", type: "single_line_text_field", required: true },
        { key: "answer", name: "Answer", type: "multi_line_text_field", required: true },
      ],
    }, 201);
    assert.ok(kbDef.id);

    const badListDef = await s.admin("POST", "/metaobject-definitions", {
      type: "custom_list_id_test",
      name: "Invalid list id",
      fieldDefinitions: [{ key: "external_ids", name: "External IDs", type: "list.id" }],
    });
    assert.equal(badListDef.status, 400);

    const badKbEntry = await s.admin("POST", "/metaobjects", {
      type: "shopify--knowledge-base-fact",
      handle: "shipping-window-bad",
      fields: { external_id: "bad\nid", question: "When do orders ship?", answer: "Within two business days." },
    });
    assert.equal(badKbEntry.status, 400);

    const kbEntry = await s.ok("POST", "/metaobjects", {
      type: "shopify--knowledge-base-fact",
      handle: "shipping-window",
      fields: { external_id: "kb-northwind-001", question: "When do orders ship?", answer: "Within two business days." },
    }, 201);
    assert.ok(kbEntry.id);

    // Metafield definition of type id with uniqueValues capability + value write.
    const idMfDef = await s.ok("POST", "/metafield-definitions", {
      ownerType: "PRODUCT",
      namespace: "erp",
      key: "external_id",
      name: "ERP external ID",
      type: "id",
      capabilities: { uniqueValues: { enabled: true } },
    }, 201);
    assert.ok(idMfDef.id);

    const [prod] = await s.t_pool_rows("select id from base.cm__products order by legacy_id limit 1");
    const putIdOk = await s.ok("PUT", "/metafields", {
      metafields: [
        { ownerType: "PRODUCT", ownerId: prod.id, namespace: "erp", key: "external_id", value: "nw-prod-1001" },
      ],
    });
    assert.equal(putIdOk.metafields.length, 1);
    assert.equal(putIdOk.metafields[0].type, "id");
    assert.equal(putIdOk.metafields[0].value, "nw-prod-1001");

    const putIdBlank = await s.admin("PUT", "/metafields", {
      metafields: [
        { ownerType: "PRODUCT", ownerId: prod.id, namespace: "erp", key: "external_id", value: "   " },
      ],
    });
    assert.equal(putIdBlank.status, 400);
  });
});

/** True when `p` has not settled after `ms`: it is waiting on a lock the test holds. */
const waits = async (p: Promise<unknown>, ms = 300) => (await Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]));

describe("changes that race each other", () => {
  let s: MockShop;
  let product: { id: string };
  let other: { id: string };
  before(async () => {
    s = await mockShop("defrace");
    [product, other] = (await s.t_pool_rows("select id from base.cm__products order by legacy_id limit 2")) as [{ id: string }, { id: string }];
  });
  after(async () => { await s.dropAll(); });
  const make = async (key: string, extra: Record<string, unknown> = {}) => (await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "race", key, name: key, type: "single_line_text_field", ...extra }, 201));
  const defs = async () => (await s.ok("GET", "/metafield-definitions?ownerType=PRODUCT")).definitions as { id: string; key: string; version: number; pinnedPosition: number | null }[];

  test("pins, unpins and a delete at the same moment never deadlock and leave positions 1..n", async () => {
    for (const key of ["r_a", "r_b", "r_c", "r_d", "r_e", "r_f"]) await make(key);
    const all = (await defs()).filter((d) => d.key.startsWith("r_"));
    const by = (key: string) => all.find((d) => d.key === key)!;
    const results = await Promise.all(["r_a", "r_b", "r_c", "r_d"].map((k) => s.admin("POST", `/metafield-definitions/${by(k).id}/pin`, { expectedVersion: by(k).version })));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200], JSON.stringify(results.map((r) => r.json)));
    assert.deepEqual((await defs()).filter((d) => d.pinnedPosition !== null).map((d) => d.pinnedPosition).sort(), [1, 2, 3, 4]);

    const now = (await defs()).filter((d) => d.key.startsWith("r_"));
    const get = (key: string) => now.find((d) => d.key === key)!;
    const mixed = await Promise.all([
      s.admin("POST", `/metafield-definitions/${get("r_a").id}/unpin`, { expectedVersion: get("r_a").version }),
      s.admin("DELETE", `/metafield-definitions/${get("r_b").id}`, { expectedVersion: get("r_b").version }),
      s.admin("POST", `/metafield-definitions/${get("r_e").id}/pin`, { expectedVersion: get("r_e").version }),
      s.admin("POST", `/metafield-definitions/${get("r_c").id}/unpin`, { expectedVersion: get("r_c").version }),
    ]);
    assert.deepEqual(mixed.map((r) => r.status), [200, 200, 200, 200], JSON.stringify(mixed.map((r) => r.json)));
    const pinned = (await defs()).filter((d) => d.pinnedPosition !== null).map((d) => d.pinnedPosition).sort();
    assert.deepEqual(pinned, pinned.map((_, i) => i + 1), "positions stay 1..n");
  });

  test("turning unique values on while a duplicate is written leaves no duplicates", async () => {
    for (let round = 0; round < 4; round++) {
      const key = `u_${round}`;
      const created = await make(key);
      await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: product.id, namespace: "race", key, value: "same" }] });
      const def = (await defs()).find((d) => d.key === key)!;
      const [flip, write] = await Promise.all([
        s.admin("PATCH", `/metafield-definitions/${created.id}`, { expectedVersion: def.version, capabilities: { uniqueValues: { enabled: true } } }),
        s.admin("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: other.id, namespace: "race", key, value: "same" }] }),
      ]);
      const holders = Number((await s.one("select count(*)::int as n from base.cm__metafields where namespace = 'race' and key = $1 and value = 'same'", [key])).n);
      const unique = (await s.one("select unique_values from base.cm__metafield_definitions where id = $1", [created.id])).unique_values;
      assert.ok(!(unique && holders > 1), `round ${round}: unique values on, yet ${holders} resources hold the value (flip ${flip.status}, write ${write.status})`);
      assert.ok(flip.status === 200 || flip.status === 400);
      assert.ok(write.status === 200 || write.status === 400);
    }
  });

  test("an entry write waits for a definition change in flight and then sees it: no draft under a definition that stopped being publishable", async () => {
    const def = await s.ok("POST", "/metaobject-definitions", { type: "gate", name: "Gate", displayNameKey: "label", capabilities: { publishable: { enabled: true } }, fieldDefinitions: [{ key: "label", name: "Label", type: "single_line_text_field" }] }, 201);
    const entry = await s.ok("POST", "/metaobjects", { type: "gate", handle: "g1", fields: { label: "G" }, status: "active" }, 201);
    // The definition change is held open here, the way a slow request would hold it, with the definition row taken for update.
    const change = await s.pool.connect();
    try {
      await change.query("begin");
      await change.query("select id from base.cm__metaobject_definitions where id = $1 for no key update", [def.id]);
      const update = s.admin("PATCH", `/metaobjects/${entry.id}`, { expectedVersion: entry.version, status: "draft" });
      const create = s.admin("POST", "/metaobjects", { type: "gate", handle: "g2", fields: { label: "H" }, status: "draft" });
      assert.ok(await waits(update), "the entry update waits for the definition change");
      assert.ok(await waits(create), "the entry create waits for the definition change");
      await change.query("update base.cm__metaobject_definitions set publishable = false, version = version + 1 where id = $1", [def.id]);
      await change.query("commit");
      for (const res of await Promise.all([update, create])) {
        assert.equal(res.status, 400, JSON.stringify(res.json));
        assert.equal(res.json.userErrors[0].code, "CAPABILITY_NOT_ENABLED");
      }
    } finally { change.release(); }
    assert.equal(Number((await s.one("select count(*)::int as n from base.cm__metaobjects where definition_id = $1 and status = 'draft'", [def.id])).n), 0);
  });

  test("an upsert with 25 long lists saves all fields or refuses the entire batch", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `slow_${i}`);
    for (const key of keys) await make(key, { type: "list.single_line_text_field", validations: [{ name: "regex", value: "^[a-z]*[a-z]*$" }] });
    const value = JSON.stringify(Array.from({ length: 128 }, () => "a".repeat(1000)));
    const res = await s.admin("PUT", "/metafields", { metafields: keys.map((key) => ({ ownerType: "PRODUCT", ownerId: product.id, namespace: "race", key, value })) });
    const { n } = await s.one("select count(*)::int as n from base.cm__metafields where org_id = $1 and namespace = 'race' and key = any($2)", [s.orgId, keys]);
    if (res.status === 400) {
      assert.equal(res.json.userErrors[0].code, "INVALID_VALUE");
      assert.match(res.json.userErrors[0].message, /in time/);
      assert.equal(n, 0);
    } else {
      assert.equal(res.status, 200);
      assert.equal(n, keys.length);
    }
  });

  test("25 metafields of 128 valid short items in one call are saved, not refused for time", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `ok_${i}`);
    for (const key of keys) await make(key, { type: "list.single_line_text_field", validations: [{ name: "regex", value: "^[a-z]{1,10}$" }] });
    const value = JSON.stringify(Array.from({ length: 128 }, () => "abc"));
    const res = await s.admin("PUT", "/metafields", { metafields: keys.map((key) => ({ ownerType: "PRODUCT", ownerId: product.id, namespace: "race", key, value })) });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    assert.equal(Number((await s.one("select count(*)::int as n from base.cm__metafields where namespace = 'race' and key like 'ok\\_%'")).n), 25);
  });

  test("deleting a definition with its values waits for a value write in flight, so none survives", async () => {
    await make("gone_values");
    const made = (await defs()).find((d) => d.key === "gone_values")!;
    const holder = await s.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${s.orgId}:values:PRODUCT:race:gone_values`]);
      const del = s.admin("DELETE", `/metafield-definitions/${made.id}`, { expectedVersion: made.version, deleteValues: true });
      assert.ok(await waits(del), "the delete waits for the write of this key's values");
      await holder.query("commit");
      assert.equal((await del).status, 200);
    } finally { holder.release(); }
  });
});
