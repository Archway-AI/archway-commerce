// The address book in the admin: several addresses per customer, add, edit, delete, the default, and country and province checks from the
// engine's own data. Every change is a governed action and queues its customer_addresses/* event.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { isCountryCode, isProvinceOf } from "./zones.ts";

const OTTAWA = { address1: "1 Main St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1" };
const AUSTIN = { address1: "9 Congress Ave", city: "Austin", provinceCode: "TX", countryCode: "US", zip: "78701" };

describe("the country list", () => {
  test("is served sorted, with provinces for the three countries that need one", async () => {
    const d = await depthWorld("cus2c");
    try {
      const r = await d.api("GET", "/countries");
      assert.equal(r.status, 200);
      const names = r.body.countries.map((c: any) => c.name);
      assert.deepEqual([...names].sort((a: string, b: string) => a.localeCompare(b)), names);
      assert.ok(r.body.countries.find((c: any) => c.code === "CA").provinces.includes("ON"));
      assert.deepEqual(r.body.countries.find((c: any) => c.code === "FR").provinces, []);
      assert.ok(r.body.countries.length > 190 && !r.body.countries.some((c: any) => c.code === "ZZ"));
    } finally { await d.drop(); }
  });
});

describe("country and province data (pure)", () => {
  test("countries come from the runtime's region names", () => {
    for (const c of ["US", "CA", "GB", "JP", "XK"]) assert.ok(isCountryCode(c), c);
    for (const c of ["ZZ", "XX", "QQ", "EU", "usa", "U", ""]) assert.ok(!isCountryCode(c), c);
  });
  test("provinces are listed where an address needs one", () => {
    assert.ok(isProvinceOf("CA", "ON") && isProvinceOf("CA", "CA-ON") && !isProvinceOf("CA", "TX"));
    assert.ok(isProvinceOf("US", "tx") && !isProvinceOf("US", "ON"));
    assert.ok(isProvinceOf("FR", "anything"), "a country without a list takes any province");
  });
});

describe("the address book", () => {
  let d: DepthWorld;
  let cid: string;
  before(async () => { d = await depthWorld("cus2"); cid = (await d.customer()).id; });
  after(async () => { await d.drop(); });
  const book = async () => ((await d.api("GET", `/customers/${cid}`)).body.addresses as any[]);

  test("the first address is the default; later ones are not, unless asked", async () => {
    const one = await d.api("POST", `/customers/${cid}/addresses`, { address: OTTAWA });
    assert.equal(one.status, 201, one.text);
    assert.equal(one.body.address.isDefault, true);
    const two = await d.api("POST", `/customers/${cid}/addresses`, { address: AUSTIN });
    assert.equal(two.body.address.isDefault, false);
    const three = await d.api("POST", `/customers/${cid}/addresses`, { address: { ...AUSTIN, address1: "2 Other St" }, setAsDefault: true });
    assert.equal(three.body.address.isDefault, true);
    const all = await book();
    assert.equal(all.length, 3);
    assert.deepEqual(all.filter((a) => a.isDefault).map((a) => a.address1), ["2 Other St"], "one default only");
  });

  test("an address can be changed, made the default and deleted; the default cannot be deleted", async () => {
    const all = await book();
    const first = all.find((a) => a.address1 === "1 Main St");
    const edit = await d.api("PATCH", `/customers/${cid}/addresses/${first.id}`, { address: { city: "Gatineau", provinceCode: "QC" } });
    assert.equal(edit.status, 200, edit.text);
    assert.deepEqual([edit.body.address.city, edit.body.address.provinceCode, edit.body.address.address1], ["Gatineau", "QC", "1 Main St"]);
    const def = await d.api("PUT", `/customers/${cid}/default-address`, { addressId: first.id });
    assert.equal(def.status, 200, def.text);
    assert.equal((await book()).find((a) => a.isDefault).id, first.id);
    const refused = await d.api("DELETE", `/customers/${cid}/addresses/${first.id}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.userErrors[0].code, "DELETING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED");
    const other = (await book()).find((a) => !a.isDefault);
    const gone = await d.api("DELETE", `/customers/${cid}/addresses/${other.id}`);
    assert.equal(gone.status, 200, gone.text);
    assert.equal(gone.body.deletedAddressId, other.id);
    assert.ok(!(await book()).some((a) => a.id === other.id));
  });

  test("a duplicate address is refused", async () => {
    const r = await d.api("POST", `/customers/${cid}/addresses`, { address: { ...OTTAWA, city: "Gatineau", provinceCode: "QC" } });
    assert.equal(r.status, 409);
    assert.equal(r.body.userErrors[0].code, "CUSTOMER_ADDRESS_ALREADY_EXISTS");
  });

  test("country, province, phone and field checks answer as userErrors with their paths", async () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ ...OTTAWA, countryCode: "ZZ" }, "countryCode", "COUNTRY_CODE_NOT_VALID"],
      [{ ...OTTAWA, provinceCode: "TX" }, "zoneCode", "ZONE_CODE_NOT_VALID"],
      [{ ...OTTAWA, phone: "abc" }, "phoneNumber", "PHONE_NUMBER_NOT_VALID"],
      [{ ...OTTAWA, city: "<b>x</b>" }, "city", "CONTAINS_HTML_TAGS"],
      [{ countryCode: "CA", provinceCode: "ON" }, "address1", "ADDRESS1_MISSING"],
    ];
    const before = (await book()).length;
    for (const [address, field, code] of cases) {
      const r = await d.api("POST", `/customers/${cid}/addresses`, { address });
      assert.equal(r.status, 400, JSON.stringify(address));
      assert.ok(r.body.userErrors.some((e: any) => e.code === code && e.field.join(".") === `address.${field}`), `${code}: ${r.text}`);
    }
    assert.equal((await d.api("POST", `/customers/${cid}/addresses`, { address: { ...OTTAWA, bogus: 1 } })).status, 400);
    assert.equal((await book()).length, before, "nothing was written");
  });

  test("each change queues its event", async () => {
    const topics = async (t: string) => (await d.outboxTopics(d.orgA, t)).filter((e) => e.payload.customer_id === (d_legacy));
    const d_legacy = Number((await d.rows("select legacy_id from base.cm__customers where id = $1", [cid]))[0].legacy_id);
    assert.ok((await topics("customer_addresses/create")).length >= 3);
    assert.ok((await topics("customer_addresses/update")).length >= 2);
    assert.ok((await topics("customer_addresses/delete")).length >= 1);
  });

  test("another shop's customer and addresses are out of reach", async () => {
    const theirs = await d.customer({}, d.apiB);
    const made = await d.apiB("POST", `/customers/${theirs.id}/addresses`, { address: OTTAWA });
    assert.equal(made.status, 201);
    const addrB = made.body.address.id;
    assert.equal((await d.api("POST", `/customers/${theirs.id}/addresses`, { address: AUSTIN })).status, 404);
    assert.equal((await d.api("PATCH", `/customers/${cid}/addresses/${addrB}`, { address: { city: "Hijack" } })).status, 404, "their address id under my customer");
    assert.equal((await d.api("DELETE", `/customers/${cid}/addresses/${addrB}`)).status, 404);
    assert.equal((await d.api("PUT", `/customers/${cid}/default-address`, { addressId: addrB })).status, 404);
    assert.equal((await d.api("PATCH", `/customers/${theirs.id}/addresses/${addrB}`, { address: { city: "Hijack" } })).status, 404);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}`)).body.addresses[0].city, "Ottawa");
  });
});
