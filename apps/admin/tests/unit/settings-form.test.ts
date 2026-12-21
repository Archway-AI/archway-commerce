import { describe, expect, it } from "vitest";
import { openedValues, requestBody, senderBody, shopKeys } from "../../src/lib/general-form.ts";
import { changedKeys, errorsByField, moneyFormatPreview, orderIdPreview, landedValues } from "../../src/lib/settings-form.ts";
import type { ShopDetailsResponse } from "../../src/lib/settings-types.ts";

const shop: ShopDetailsResponse = {
  name: "Archway Goods", email: "owner@example.com", contactEmail: null, ianaTimezone: "America/Toronto",
  address: { address1: "1 Main St", city: "Toronto", countryCode: "CA" }, currencyCode: "CAD", countryCode: "CA",
  unitSystem: "METRIC_SYSTEM", weightUnit: "GRAMS",
  currencyFormats: { moneyFormat: "${{amount}}", moneyWithCurrencyFormat: "${{amount}} CAD", moneyInEmailsFormat: "${{amount}}", moneyWithCurrencyInEmailsFormat: "${{amount}} CAD" },
  orderNumberFormatPrefix: "#", orderNumberFormatSuffix: "", version: 4,
};

describe("settings form helpers", () => {
  it("previews the order id with the prefix and suffix as typed", () => {
    expect(orderIdPreview("#", "", 1001)).toBe("#1001");
    expect(orderIdPreview("AW-", "-X", 1002)).toBe("AW-1002-X");
  });

  it("previews each money format placeholder", () => {
    expect(moneyFormatPreview("${{amount}}", 123456)).toBe("$1,234.56");
    expect(moneyFormatPreview("{{amount_no_decimals}} kr", 1000)).toBe("10 kr");
    expect(moneyFormatPreview("{{amount_with_comma_separator}} €", 123456)).toBe("1.234,56 €");
    expect(moneyFormatPreview("{{amount_with_space_separator}}", 123456)).toBe("1 234,56");
    expect(moneyFormatPreview("{{amount_with_apostrophe_separator}}", 123456)).toBe("1'234.56");
  });

  it("lists only the keys that changed, nested values included", () => {
    expect(changedKeys({ a: 1, b: { c: 2 }, d: null }, { a: 1, b: { c: 3 }, d: null })).toEqual(["b"]);
    expect(changedKeys({ a: "" }, { a: "" })).toEqual([]);
  });

  it("keys the engine's user errors by the first part of the field path", () => {
    expect(errorsByField([{ field: ["currencyFormats", "moneyFormat"], message: "bad" }, { field: ["name"], message: "empty" }, { field: ["name"], message: "second" }, { message: "general" }]))
      .toEqual({ "currencyFormats.moneyFormat": "bad", currencyFormats: "bad", name: "empty", _: "general" });
    expect(errorsByField(undefined)).toEqual({});
  });

  it("opens with the shop's values, empty text for what is not set", () => {
    const v = openedValues(shop);
    expect(v.contactEmail).toBe("");
    expect(v.city).toBe("Toronto");
    expect(v.company).toBe("");
    expect(v.moneyWithCurrencyFormat).toBe("${{amount}} CAD");
  });

  it("sends only what changed, with the version that was read", () => {
    const opened = openedValues(shop);
    expect(requestBody({ ...opened, name: "New name" }, ["name"], 4)).toEqual({ expectedVersion: 4, name: "New name" });
    expect(requestBody({ ...opened, orderNumberFormatPrefix: "AW-", moneyInEmailsFormat: "{{amount}}" }, ["orderNumberFormatPrefix", "moneyInEmailsFormat"], 4))
      .toEqual({ expectedVersion: 4, orderNumberFormatPrefix: "AW-", currencyFormats: { moneyInEmailsFormat: "{{amount}}" } });
  });

  it("sends the whole address when any part changes, leaves empty parts out, and sends null when it is all empty", () => {
    const opened = openedValues(shop);
    expect(requestBody({ ...opened, zip: "M5V 1A1" }, ["zip"], 4).address).toEqual({ address1: "1 Main St", city: "Toronto", countryCode: "CA", zip: "M5V 1A1" });
    const cleared = { ...opened, address1: "", city: "", countryCode: "" };
    expect(requestBody(cleared, ["address1", "city", "countryCode"], 4).address).toBeNull();
  });

  it("opens with no time zone when the shop has none, and never sends an empty one", () => {
    const opened = openedValues({ ...shop, ianaTimezone: null });
    expect(opened.ianaTimezone).toBe("");
    expect(requestBody(opened, ["ianaTimezone"], 4)).toEqual({ expectedVersion: 4 });
  });

  it("sends an emptied derived currency format as null, so it follows the first format again", () => {
    const opened = openedValues(shop);
    expect(requestBody({ ...opened, moneyInEmailsFormat: "" }, ["moneyInEmailsFormat"], 4).currencyFormats).toEqual({ moneyInEmailsFormat: null });
  });

  it("sends an emptied contact email as null", () => {
    const opened = openedValues({ ...shop, contactEmail: "a@b.co" });
    expect(requestBody({ ...opened, contactEmail: "  " }, ["contactEmail"], 4).contactEmail).toBeNull();
  });

  it("splits a change into the shop's fields and the sender, and never sends an empty sender", () => {
    const opened = openedValues(shop, { senderName: "Archway", senderAddress: "orders@example.com" });
    expect(opened.senderAddress).toBe("orders@example.com");
    const next = { ...opened, name: "New", senderAddress: "help@example.com" };
    expect(shopKeys(["name", "senderAddress"])).toEqual(["name"]);
    expect(senderBody(next, ["name", "senderAddress"])).toEqual({ email: { senderAddress: "help@example.com" } });
    expect(senderBody({ ...opened, senderName: " " }, ["senderName"])).toBeNull();
    expect(senderBody(next, ["name"])).toBeNull();
  });
});

describe("landedValues: what a form shows when the page's data lands after a save", () => {
  it("keeps a field the user edited since the save, and takes the server's value for every other field", () => {
    // The save sent { name: "Saved name", phone: "000" }; the server still holds the phone it was sent. The user then typed a new phone number, and another
    // admin changed the note (a field this form did not edit) before the data landed.
    const opened = { name: "Saved name", phone: "000", note: "another admin's note" };
    const base = { name: "Saved name", phone: "000", note: "n" };
    const values = { name: "Saved name", phone: "typed after Saved", note: "n" };
    expect(landedValues(opened, base, values)).toEqual({ values: { name: "Saved name", phone: "typed after Saved", note: "another admin's note" }, base: opened, moved: [] });
  });
  it("keeps an edit of a list or an object as a whole", () => {
    const base = { filters: [{ key: "a", label: "A" }] };
    const values = { filters: [{ key: "a", label: "A typed after" }] };
    expect(landedValues({ filters: [{ key: "a", label: "A" }] }, base, values).values).toEqual(values);
  });
  it("shows the server's values when nothing was edited since the save", () => {
    const same = { name: "Saved name", phone: "111", note: "n" };
    const opened = { ...same, phone: "222" };
    expect(landedValues(opened, same, { ...same })).toEqual({ values: opened, base: opened, moved: [] });
  });
  it("names a field the user edited and the server changed: nothing is taken, the form stays as it was", () => {
    // Another tab changed the phone while this one typed in it. The landed data holds their phone.
    const base = { name: "Saved name", phone: "000", note: "n" };
    const values = { ...base, phone: "typed without seeing theirs" };
    const opened = { ...base, phone: "theirs", note: "also theirs" };
    const landed = landedValues(opened, base, values);
    expect(landed.moved).toEqual(["phone"]);
    expect(landed.values).toBe(values);
    expect(landed.base).toBe(base);
  });
  it("is a conflict for a list that was edited when any row of it moved", () => {
    const base = { filters: [{ key: "a", label: "A" }, { key: "b", label: "B" }] };
    const values = { filters: [{ key: "a", label: "A edited" }, { key: "b", label: "B" }] };
    const opened = { filters: [{ key: "a", label: "A" }, { key: "b", label: "B renamed elsewhere" }] };
    expect(landedValues(opened, base, values).moved).toEqual(["filters"]);
  });
  it("is no conflict when the server moved a field the user did not edit", () => {
    const base = { a: "1", b: "2" };
    expect(landedValues({ a: "1", b: "elsewhere" }, base, { ...base, a: "typed" }).moved).toEqual([]);
  });
});
