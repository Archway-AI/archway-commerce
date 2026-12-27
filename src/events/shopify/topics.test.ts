// Shopify's topics, the filter and includeFields: what no database is needed for.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isEnumType } from "graphql";
import { loadAdminGraphqlSchema } from "../../admin-graphql/schema.ts";
import { EVENT_CATALOGUE, topicEnum } from "../catalogue.ts";
import { pickFields } from "./fields.ts";
import { parseFilter, passes } from "./filter.ts";
import { shapeDifferences, SAMPLES } from "./contract-support.ts";
import { catalogueTopicOfShopify, COMPLIANCE_TOPICS, parityTable, resolveTopic, SHOPIFY_ENUM, shopifyTopicName } from "./topics.ts";

describe("the topic table", () => {
  test("it lists exactly the values of the 2026-10 WebhookSubscriptionTopic enum", () => {
    const topicEnum = loadAdminGraphqlSchema().getType("WebhookSubscriptionTopic");
    assert.ok(isEnumType(topicEnum), "WebhookSubscriptionTopic enum missing from Admin GraphQL schema");
    const enumValues = topicEnum.getValues().map((v) => v.name).sort();
    assert.deepEqual(SHOPIFY_ENUM.map(([v]) => v).sort(), enumValues, "src/events/shopify/topics.ts is out of step with the schema");
  });

  test("every value is emitted or unsupported with a reason, and no emitted topic is missing from the catalogue", () => {
    const table = parityTable();
    assert.equal(table.length, SHOPIFY_ENUM.length);
    for (const row of table) {
      if (row.support === "emitted") assert.ok(row.via && row.via in EVENT_CATALOGUE, `${row.enum} says emitted but the catalogue has no ${row.via}`);
      else assert.ok(row.reason && row.reason.length > 10, `${row.enum} has no reason`);
    }
    assert.ok(table.filter((r) => r.support === "emitted").length >= 50);
  });

  test("the name a delivery carries is Shopify's, and Shopify's names and enum values both reach the catalogue topic", () => {
    assert.equal(shopifyTopicName("customers/marketing_consent_update"), "customers_email_marketing_consent/update");
    assert.equal(shopifyTopicName("products/update"), "products/update");
    assert.equal(catalogueTopicOfShopify("customers_email_marketing_consent/update"), "customers/marketing_consent_update");
    assert.equal(catalogueTopicOfShopify("customers_marketing_consent/update"), "customers/sms_marketing_consent_update");
    assert.equal(shopifyTopicName("customers/sms_marketing_consent_update"), "customers_marketing_consent/update");
    assert.equal(resolveTopic("CUSTOMERS_MARKETING_CONSENT_UPDATE"), "customers/sms_marketing_consent_update");
    assert.equal(resolveTopic("CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE"), "customers/marketing_consent_update");
    assert.equal(topicEnum("customers/sms_marketing_consent_update"), "CUSTOMERS_MARKETING_CONSENT_UPDATE");
    assert.equal(topicEnum("customers/marketing_consent_update"), "CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE");
    assert.equal(catalogueTopicOfShopify("CUSTOMERS_EMAIL_MARKETING_CONSENT_UPDATE"), "customers/marketing_consent_update");
    assert.equal(resolveTopic("PRODUCTS_UPDATE"), "products/update");
    assert.equal(resolveTopic("products/update"), "products/update");
    assert.equal(resolveTopic("nope/nope"), undefined);
    for (const t of COMPLIANCE_TOPICS) assert.ok(t in EVENT_CATALOGUE, `${t} is a catalogue topic`);
  });
});

describe("includeFields", () => {
  test("dotted paths reach into objects and through arrays", () => {
    assert.deepEqual(pickFields({ id: 1, a: { b: 2, c: 3 }, d: 4 }, ["id", "a.b"]), { id: 1, a: { b: 2 } });
    assert.deepEqual(pickFields({ id: 1, variants: [{ id: 5, price: "1.00", sku: "x" }, { id: 6, price: "2.00", sku: "y" }] }, ["variants.id", "variants.price"]),
      { variants: [{ id: 5, price: "1.00" }, { id: 6, price: "2.00" }] });
    assert.deepEqual(pickFields({ id: 1 }, []), { id: 1 });
    assert.deepEqual(pickFields({ id: 1 }, ["missing"]), {});
    assert.deepEqual(pickFields({ a: { b: 1, c: 2 } }, ["a", "a.b"]), { a: { b: 1, c: 2 } }, "a whole object wins over a path inside it");
  });
});

describe("the delivery filter", () => {
  const product = { id: 1000000001, title: "Example Product", status: "active", product_type: "Shirts", vendor: "Example Vendor", tags: "shirts, cotton",
    variants: [{ id: 1, title: "Large Oxford", price: "120.00", taxable: true, weight: 0.2 }, { id: 2, title: "Small", price: "10.00", taxable: false, weight: 0.1 }] };
  const ok = (text: string, payload: unknown = product) => {
    const parsed = parseFilter(text);
    assert.ok("filter" in parsed, JSON.stringify(parsed));
    return passes(parsed.filter, payload);
  };

  test("an expression that joins every kind of term passes the payload it is written for", () => {
    assert.equal(ok("id:* AND status:active AND (product_type:Shirts OR product_type:Hats) AND variants.taxable:true AND variants.weight:<5 AND variants.price:>=100 AND variants.title:Large*"), true);
  });
  test("`:` is a case sensitive equality, a trailing * is a prefix, and a number compares as a number", () => {
    assert.equal(ok("status:Active"), false);
    assert.equal(ok("vendor:Example*"), true);
    assert.equal(ok("variants.price:>=100"), true);
    assert.equal(ok("variants.price:>200"), false);
    assert.equal(ok("id:1000000001"), true);
  });
  test("an array matches when any element does; tags is the one string", () => {
    assert.equal(ok("variants.title:Small"), true);
    assert.equal(ok("variants.title:Missing"), false);
    assert.equal(ok("tags:shirts"), false, "the whole string is compared, not each tag");
    assert.equal(ok('tags:"shirts, cotton"'), true);
    assert.equal(ok("tags:shirts*"), true);
  });
  test("a field the payload lacks is false, so a negation of it is true; a bare term never matches", () => {
    assert.equal(ok("nope:x"), false);
    assert.equal(ok("-nope:*"), true);
    assert.equal(ok("hello"), false);
    assert.equal(ok("status:active AND -invalid_field:*"), true);
  });
  test("a syntax error is refused", () => {
    for (const bad of ["(status:active", "status:active)", 'title:"open']) assert.ok("problem" in parseFilter(bad), bad);
  });
});

describe("the sample comparison", () => {
  test("every Shopify topic Archway sends, and every compliance topic, has a sample", () => {
    const sent = parityTable().filter((r) => r.support === "emitted").map((r) => r.topic);
    assert.deepEqual([...sent, ...COMPLIANCE_TOPICS].filter((t) => !(t in SAMPLES)), []);
  });

  test("it passes the sample itself and says what differs", () => {
    const sample = SAMPLES["products/update"] as Record<string, unknown>;
    assert.deepEqual(shapeDifferences("products/update", sample), []);
    const { title, ...rest } = sample;
    void title;
    const diffs = shapeDifferences("products/update", { ...rest, extra: 1, id: String(sample.id) });
    assert.ok(diffs.some((d) => d.startsWith("title: missing")), diffs.join("\n"));
    assert.ok(diffs.some((d) => d.startsWith("extra: extra")), diffs.join("\n"));
    assert.ok(diffs.some((d) => d.startsWith("id: string where Shopify has number")), diffs.join("\n"));
  });
});
