import { expect, test } from "vitest";
import { buildDraftInput, emptyAddress, type DraftForm } from "../../src/lib/draft-input.ts";

const base = (over: Partial<DraftForm> = {}): DraftForm => ({
  lines: [{ kind: "variant", variantId: "v1", title: "", price: "", quantity: "2" }],
  customerId: "", email: "", note: "", shippingTitle: "", shippingPrice: "",
  shippingAddress: emptyAddress("CA"), billingSame: true, billingAddress: emptyAddress("CA"), ...over,
});
const ship = { ...emptyAddress("CA"), firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1" };

test("a picked customer is sent as Shopify's purchasingEntity, with their email", () => {
  const out = buildDraftInput(base({ customerId: "c1", email: "ada@example.com" }));
  expect(out).toMatchObject({ ok: true, body: { purchasingEntity: { customerId: "c1" }, email: "ada@example.com", lineItems: [{ variantId: "v1", quantity: 2 }] } });
});

test("an address left blank is not sent; a filled one is sent as a MailingAddress, and billing follows shipping when it is the same", () => {
  expect(buildDraftInput(base())).toMatchObject({ ok: true });
  expect((buildDraftInput(base()) as { body: Record<string, unknown> }).body).not.toHaveProperty("shippingAddress");
  const out = buildDraftInput(base({ shippingAddress: ship })) as { ok: true; body: Record<string, Record<string, string>> };
  expect(out.body.shippingAddress).toEqual({ firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" });
  expect(out.body.billingAddress).toEqual(out.body.shippingAddress);
});

test("a different billing address is sent as it is", () => {
  const bill = { ...emptyAddress("US"), address1: "9 Elm", city: "Buffalo", provinceCode: "NY", zip: "14201" };
  const out = buildDraftInput(base({ shippingAddress: ship, billingSame: false, billingAddress: bill })) as { ok: true; body: Record<string, Record<string, string>> };
  expect(out.body.billingAddress).toEqual({ address1: "9 Elm", city: "Buffalo", provinceCode: "NY", countryCode: "US", zip: "14201" });
});

test("a half-filled address is refused with what is missing, and blank lines and bad quantities are refused", () => {
  expect(buildDraftInput(base({ shippingAddress: { ...emptyAddress("CA"), city: "Toronto" } }))).toEqual({ ok: false, error: "The shipping address needs a street address and a city." });
  expect(buildDraftInput(base({ lines: [{ kind: "variant", variantId: "v1", title: "", price: "", quantity: "0" }] }))).toEqual({ ok: false, error: "Every quantity must be a whole number of 1 or more." });
  expect(buildDraftInput(base({ lines: [{ kind: "custom", variantId: "", title: "Gift wrap", price: "x", quantity: "1" }] }))).toEqual({ ok: false, error: "A custom item needs a title and a price such as 12.50." });
});

test("shipping needs a name and a price together", () => {
  expect(buildDraftInput(base({ shippingPrice: "4.00" }))).toEqual({ ok: false, error: "Shipping needs a name and a price such as 4.00." });
  expect(buildDraftInput(base({ shippingTitle: "Courier", shippingPrice: "4.00" }))).toMatchObject({ ok: true, body: { shippingLine: { title: "Courier", price: "4.00" } } });
});

test.each([["JPY", "12.5"], ["USD", "9.999"], ["USD", ""]])("checks custom items and shipping in %s (%s)", (currency, price) => {
  expect(buildDraftInput(base({ lines: [{ kind: "custom", title: "Wrap", variantId: "", quantity: "1", price }] }), currency).ok).toBe(false);
  expect(buildDraftInput(base({ shippingTitle: "Courier", shippingPrice: price }), currency).ok).toBe(false);
});
