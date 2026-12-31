import assert from "node:assert/strict";
import test from "node:test";
import { mailingAddress } from "../orders/address.ts";
import * as portal from "./account-portal-pages.ts";

const total = { amount: "12.00", currencyCode: "CAD" };
const order = { number: 1, name: "#1", placedAt: "2021-05-01T23:30:00Z", financial: "PAID", fulfillment: "FULFILLED", cancelled: false, total };

test("orders precede account links and count only the visible page", () => {
  const html = portal.frameBody("", portal.overviewBody({ name: "", email: "a@example.org", credit: [], activeSubscriptions: 0, orders: [order], olderCursor: "next", paged: false }));
  assert.doesNotMatch(html, /<details/);
  assert.match(html, /Account<\/h2>.*Sign out.*Email/s);
  assert.equal(html.match(/Sign out/g)?.length, 1);
  assert.match(html, /aria-current="page">Orders/);
  assert.match(html, /1 May 2021.*Older orders.*1 order on this page.*Account.*\/account\/logout/s);
});

test("delivery and receipt precede reorder and only eligible orders link returns", () => {
  const view = { ...order, lines: [], shipTo: null, billTo: null, shipments: [], totals: [], statusUrl: "/status", receiptUrl: "/receipt", returnUrl: null };
  assert.doesNotMatch(portal.orderBody(view), /return-link|<details/);
  assert.match(portal.orderBody({ ...view, returnUrl: "/returns" }), /Items.*Delivery and payment.*View order status.*Buy again.*return-link.*Print receipt/s);
  assert.match(portal.orderBody({ ...view, partial: { skipped: ["<item>"], checkoutUrl: "/checkout" } }), /Some items could not be added.*&lt;item&gt;.*recalculates.*checkout-link.*Delivery and payment/s);
});

test("new addresses retain rejected input and profile email is read only", () => {
  const html = portal.addressesBody([], { id: null, errors: [], values: { city: "Toronto", countryCode: "CA" } });
  assert.match(html, /<select[^>]+name="countryCode".*value="CA" selected>Canada/s);
  assert.match(html, /Add address.*value="Toronto".*Make this my default address.*Save address/s);
  const profile = portal.profileBody({ firstName: null, lastName: null, email: "a@example.org", phone: null, acceptsMarketing: true });
  assert.match(profile, /Contact information.*a@example.org.*name="acceptsMarketing" value="on" checked.*Save profile/s);
  assert.doesNotMatch(profile, /name="email"|Email: a@example/);
});

test("credit keeps currencies distinct and subscriptions show eligible actions", () => {
  const html = portal.creditBody(["CAD", "USD"].map(currencyCode => ({ currencyCode, entries: [], credits: [], balance: { ...total, currencyCode } })));
  assert.match(html, /Available · CAD.*Activity.*Available · USD.*Activity/s);
  const subscriptions = portal.subscriptionsBody([{ id: "1", status: "ACTIVE", nextBillingAt: null, interval: "WEEK", count: 2, lines: [], shipTo: [], payment: null, canPause: true, canSkip: false, canResume: false }]);
  assert.match(subscriptions, /Status.*Active.*\/1\/pause/s);
  assert.doesNotMatch(subscriptions, /Skip|Resume|Next charge/);
});

test("order details show complete shipping and billing addresses in their own sections", () => {
  const html = portal.orderBody({
    ...order, lines: [], shipments: [], totals: [], statusUrl: "/status", receiptUrl: "/receipt", returnUrl: null,
    shipTo: mailingAddress({ name: "山田 花子", company: "A & B", address1: "1 Main St", address2: "Apt 5",
      city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA", phone: "+1 416 555 0123" }),
    billTo: mailingAddress({ name: "Ada Lovelace", address1: "2 Park Rd", city: "London", countryCode: "GB" }),
  });
  const [shipping, billing] = html.split("Billing address");
  assert.match(shipping!, /Shipping address.*山田 花子.*A &amp; B.*1 Main St.*Apt 5.*Toronto, ON M5V 1A1.*Canada.*\+1 416 555 0123/s);
  assert.match(billing!, /Ada Lovelace.*2 Park Rd.*London.*United Kingdom/s);
  assert.doesNotMatch(billing!, /Apt 5|null|undefined/);
});

test("editing an address preserves an unlisted country and reveals saved optional fields", () => {
  const html = portal.addressesBody([{
    id: "address", legacyId: 7n, customerId: "buyer", orgId: "shop", isDefault: true,
    firstName: "Ada", lastName: "Lovelace", company: "Example", address1: "2 Park Rd",
    address2: null, city: "London", countryCode: "XX", zoneCode: null, zip: null, phone: null,
    createdAt: new Date(), updatedAt: new Date(), version: 1,
  }]);
  const edit = html.split("</form>")[0]!;
  assert.match(edit, /name="countryCode"[^>]*>.*<option value="XX" selected>XX<\/option>/s);
  assert.match(edit, /name="company" value="Example"/);
  assert.doesNotMatch(edit, /Add company|<summary>Company/);
});

test("optional address fields remain visible for new and existing addresses", () => {
  assert.doesNotMatch(portal.addressesBody([]), /Add company|<details/);
  assert.match(portal.addressesBody([]), /name="company".*name="address2".*name="phoneNumber"/s);
  const rejected = portal.addressesBody([], { id: null, values: {}, errors: [
    { field: ["address", "phoneNumber"], code: "INVALID", message: "Check the phone" },
  ] });
  assert.match(rejected, /name="phoneNumber" aria-invalid="true" aria-describedby="new-phoneNumber-error" autofocus[^>]*><span id="new-phoneNumber-error"[^>]*>Check the phone<\/span>/);
  assert.doesNotMatch(rejected, /<ul>/);
  const multiple = portal.addressesBody([], { id: null, values: {}, errors: [
    { field: ["address", "phoneNumber"], code: "INVALID", message: "Check phone" },
    { field: ["address", "countryCode"], code: "INVALID", message: "Check country" },
    { field: ["address"], code: "INVALID", message: "Other error" },
  ] });
  assert.equal(multiple.match(/autofocus/g)?.length, 1);
  assert.match(multiple, /<select [^>]*autofocus/);
  assert.match(multiple, /<li>Other error<\/li>/);
  assert.doesNotMatch(rejected, /Add company|<summary>Company/);
});

test("a complete order list counts orders without a page qualifier", () => {
  const html = portal.overviewBody({ name: "Ada", email: "ada@example.org", credit: [], activeSubscriptions: 0, orders: [order], olderCursor: null, paged: false });
  assert.match(html, /1 order<\/span>/);
  assert.doesNotMatch(html, /Older orders|on this page/);
});

test("a credit with no expiry shows its positive amount and never expires", () => {
  const html = portal.creditBody([{ currencyCode: "CAD", balance: total, credits: [],
    entries: [{ kind: "credit", amount: total, createdAt: order.placedAt, expiresAt: null }] }]);
  assert.match(html, /Available.*Store credit added.*Never.*\+CA\$12.00/s);
});

test("a subscription shows its product and cadence without treating unit price as the recurring total", () => {
  const html = portal.subscriptionsBody([{ id: "2", status: "ACTIVE", nextBillingAt: new Date(), interval: "MONTH", count: 1,
    lines: [{ title: "Studio box", variantTitle: null, quantity: 2, price: total }], shipTo: [], payment: null, canPause: true, canSkip: true, canResume: false }]);
  assert.match(html, /<h2>Studio box<.*Every month.*Items CA\$24\.00.*Next charge.*Pause.*Skip next order/s);
});

test("a yen subscription totals quantities across items with no fractional units", () => {
  const html = portal.subscriptionsBody([{ id: "3", status: "ACTIVE", nextBillingAt: null, interval: "WEEK", count: 1,
    lines: [
      { title: "Box", variantTitle: null, quantity: 2, price: { currencyCode: "JPY", amount: "500.0" } },
      { title: "Card", variantTitle: null, quantity: 1, price: { currencyCode: "JPY", amount: "50.0" } },
    ], shipTo: [], payment: null, canPause: false, canSkip: false, canResume: false }]);
  assert.match(html, /Every week.*Items ¥1,050</);
});

test("unreadable subscription prices leave the items total unknown", () => {
  const html = portal.subscriptionsBody([{ id: "2", status: "ACTIVE", nextBillingAt: new Date(), interval: "MONTH", count: 1,
    lines: [{ title: "Studio box", variantTitle: null, quantity: 2, price: { ...total, amount: "oops" } }], shipTo: [], payment: null, canPause: true, canSkip: true, canResume: false }]);
  assert.match(html, /Items Not known/);
  assert.doesNotMatch(html, /NaN/);
});
