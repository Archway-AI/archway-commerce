import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DISCOUNT_INPUT_SCHEMA,
  buildFunctionInput,
  validateInputQuery,
  type FunctionInputContext,
} from "./input.ts";
import { MAX_QUERY_BYTES } from "./limits.ts";

function makeContext(overrides: Partial<FunctionInputContext> = {}): FunctionInputContext {
  return {
    currency: "USD",
    presentmentCurrencyRate: "1.0",
    subtotalMinor: 7500n,
    lines: [
      {
        id: "gid://shopify/CartLine/1",
        quantity: 2,
        attributes: [{ key: "gift_wrap", value: "yes" }],
        unitMinor: 2500n,
        compareAtMinor: 3000n,
        subtotalMinor: 5000n,
        currency: "USD",
        variant: {
          id: "gid://shopify/ProductVariant/101",
          title: "Medium / Blue",
          sku: "SKU-101",
          product: {
            id: "gid://shopify/Product/10",
            title: "Classic Tee",
            handle: "classic-tee",
            vendor: "Archway",
            productType: "Shirts",
            collectionIds: [
              "550e8400-e29b-41d4-a716-446655440000",
              "gid://shopify/Collection/142",
            ],
            tags: ["Summer", "VIP"],
          },
        },
      },
      {
        id: "gid://shopify/CartLine/2",
        quantity: 1,
        attributes: [],
        unitMinor: 2500n,
        compareAtMinor: null,
        subtotalMinor: 2500n,
        currency: "USD",
        variant: {
          id: "gid://shopify/ProductVariant/102",
          title: "Default Title",
          sku: null,
          product: {
            id: "gid://shopify/Product/20",
            title: "Canvas Tote",
            handle: "canvas-tote",
            vendor: "Archway",
            productType: "Bags",
            collectionIds: [],
          },
        },
      },
    ],
    attributes: [{ key: "channel", value: "web" }],
    buyerIdentity: {
      email: "ada@example.com",
      isAuthenticated: true,
      customer: {
        id: "gid://shopify/Customer/7",
        email: "ada@example.com",
        firstName: "Ada",
        lastName: null,
        tags: ["Wholesale", "Early-Access"],
      },
    },
    enteredDiscountCodes: [{ code: "SAVE10", rejectable: true }],
    shopTimeZone: "UTC",
    discount: {
      discountClasses: ["PRODUCT", "ORDER"],
      configuration: { percentage: 15, message: "15% off" },
    },
    now: new Date("2026-04-15T18:30:00Z"),
    ...overrides,
  };
}

describe("Discount Function GraphQL input query validation and execution", () => {
  test("repeated queries use current inputs and stay scoped to the function target", () => {
    const query = "query { buyerJourney { step } }";
    for (const step of ["CART_INTERACTION", "CHECKOUT_COMPLETION"] as const) {
      const result = buildFunctionInput(query, makeContext({ step }), "cart.validations.generate.run");
      assert.ok(result.ok);
      assert.deepEqual(result.data, { buyerJourney: { step } });
    }
    assert.equal(buildFunctionInput(query, makeContext()).ok, false);
    assert.equal(buildFunctionInput("query { missing }", makeContext(), "cart.validations.generate.run").ok, false);
  });

  test("executes the official Shopify discount template query", () => {
    const query = `
      query CartInput {
        cart {
          lines {
            id
            cost {
              subtotalAmount {
                amount
              }
            }
          }
        }
        discount {
          discountClasses
        }
      }
    `;
    assert.deepEqual(validateInputQuery(query), { valid: true });
    const res = buildFunctionInput(query, makeContext());
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.data, {
      cart: {
        lines: [
          { id: "gid://shopify/CartLine/1", cost: { subtotalAmount: { amount: "50.00" } } },
          { id: "gid://shopify/CartLine/2", cost: { subtotalAmount: { amount: "25.00" } } },
        ],
      },
      discount: {
        discountClasses: ["PRODUCT", "ORDER"],
      },
    });
    assert.equal(res.json, JSON.stringify(res.data));
  });

  test("resolves inline fragments on Merchandise union, cost fields, attributes, shop, and root fields", () => {
    const query = `
      fragment MoneyFields on MoneyV2 {
        amount
        currencyCode
      }

      query RunInput {
        presentmentCurrencyRate
        enteredDiscountCodes {
          code
          rejectable
        }
        shop {
          localTime {
            date
          }
        }
        cart {
          cost {
            subtotalAmount { ...MoneyFields }
            totalAmount { ...MoneyFields }
          }
          channel: attribute(key: "channel") { key value }
          missing: attribute(key: "nope") { key value }
          lines {
            id
            quantity
            gift: attribute(key: "gift_wrap") { key value }
            cost {
              amountPerQuantity { ...MoneyFields }
              compareAtAmountPerQuantity { ...MoneyFields }
              subtotalAmount { ...MoneyFields }
              totalAmount { ...MoneyFields }
            }
            merchandise {
              __typename
              ... on ProductVariant {
                id
                title
                sku
                product {
                  id
                  title
                  handle
                  vendor
                  productType
                }
              }
            }
          }
        }
      }
    `;
    // 32 charged leaves: past Shopify's install cap of 30, yet a query stored before the cap still builds its input.
    assert.deepEqual(validateInputQuery(query), { valid: false, errors: ["Query has complexity of 32, which exceeds max complexity of 30"] });
    const res = buildFunctionInput(query, makeContext());
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.data, {
      presentmentCurrencyRate: "1.0",
      enteredDiscountCodes: [{ code: "SAVE10", rejectable: true }],
      shop: { localTime: { date: "2026-04-15" } },
      cart: {
        cost: {
          subtotalAmount: { amount: "75.00", currencyCode: "USD" },
          totalAmount: { amount: "75.00", currencyCode: "USD" },
        },
        channel: { key: "channel", value: "web" },
        missing: null,
        lines: [
          {
            id: "gid://shopify/CartLine/1",
            quantity: 2,
            gift: { key: "gift_wrap", value: "yes" },
            cost: {
              amountPerQuantity: { amount: "25.00", currencyCode: "USD" },
              compareAtAmountPerQuantity: { amount: "30.00", currencyCode: "USD" },
              subtotalAmount: { amount: "50.00", currencyCode: "USD" },
              totalAmount: { amount: "50.00", currencyCode: "USD" },
            },
            merchandise: {
              __typename: "ProductVariant",
              id: "gid://shopify/ProductVariant/101",
              title: "Medium / Blue",
              sku: "SKU-101",
              product: {
                id: "gid://shopify/Product/10",
                title: "Classic Tee",
                handle: "classic-tee",
                vendor: "Archway",
                productType: "Shirts",
              },
            },
          },
          {
            id: "gid://shopify/CartLine/2",
            quantity: 1,
            gift: null,
            cost: {
              amountPerQuantity: { amount: "25.00", currencyCode: "USD" },
              compareAtAmountPerQuantity: null,
              subtotalAmount: { amount: "25.00", currencyCode: "USD" },
              totalAmount: { amount: "25.00", currencyCode: "USD" },
            },
            merchandise: {
              __typename: "ProductVariant",
              id: "gid://shopify/ProductVariant/102",
              title: "Default Title",
              sku: null,
              product: {
                id: "gid://shopify/Product/20",
                title: "Canvas Tote",
                handle: "canvas-tote",
                vendor: "Archway",
                productType: "Bags",
              },
            },
          },
        ],
      },
    });
  });

  test("formats MoneyV2 decimal strings for 2-decimal, sub-unit, negative, and 0-decimal currencies", () => {
    const query = `
      query {
        cart {
          cost { subtotalAmount { amount currencyCode } }
          lines { cost { amountPerQuantity { amount currencyCode } subtotalAmount { amount currencyCode } } }
        }
      }
    `;

    const jpyCtx = makeContext({
      currency: "JPY",
      subtotalMinor: 2500n,
      lines: [
        {
          ...makeContext().lines[0],
          unitMinor: 2500n,
          subtotalMinor: 2500n,
          currency: "JPY",
        },
      ],
    });
    const jpyRes = buildFunctionInput(query, jpyCtx);
    assert.equal(jpyRes.ok, true);
    if (!jpyRes.ok) return;
    assert.deepEqual(jpyRes.data, {
      cart: {
        cost: { subtotalAmount: { amount: "2500", currencyCode: "JPY" } },
        lines: [
          {
            cost: {
              amountPerQuantity: { amount: "2500", currencyCode: "JPY" },
              subtotalAmount: { amount: "2500", currencyCode: "JPY" },
            },
          },
        ],
      },
    });

    const edgeUsdCtx = makeContext({
      currency: "USD",
      subtotalMinor: 5n,
      lines: [
        {
          ...makeContext().lines[0],
          unitMinor: 0n,
          subtotalMinor: -1250n,
          currency: "USD",
        },
      ],
    });
    const usdRes = buildFunctionInput(query, edgeUsdCtx);
    assert.equal(usdRes.ok, true);
    if (!usdRes.ok) return;
    assert.deepEqual(usdRes.data, {
      cart: {
        cost: { subtotalAmount: { amount: "0.05", currencyCode: "USD" } },
        lines: [
          {
            cost: {
              amountPerQuantity: { amount: "0.00", currencyCode: "USD" },
              subtotalAmount: { amount: "-12.50", currencyCode: "USD" },
            },
          },
        ],
      },
    });
  });

  test("evaluates Product inAnyCollection, inCollections, inCollection with exact and GID/UUID matching", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const query = `
      query {
        cart {
          lines {
            merchandise {
              ... on ProductVariant {
                product {
                  exactUuid: inCollection(id: "${uuid}")
                  gidForUuid: inCollection(id: "gid://shopify/Collection/${uuid}")
                  exactGid: inCollection(id: "gid://shopify/Collection/142")
                  nativeGid: inCollection(id: "gid://archway/Collection/142")
                  unknownGid: inCollection(id: "gid://other/Collection/142")
                  bareForGid: inCollection(id: "142")
                  partialSuffixRejected: inCollection(id: "42")
                  partialGidRejected: inCollection(id: "gid://shopify/Collection/42")
                  wrongTypeRejected: inCollection(id: "gid://shopify/Product/142")
                  anyMatch: inAnyCollection(ids: ["gid://shopify/Collection/999", "gid://shopify/Collection/${uuid}"])
                  noMatch: inAnyCollection(ids: ["gid://shopify/Collection/999"])
                  memberships: inCollections(ids: ["gid://archway/Collection/${uuid}", "142", "missing"]) {
                    collectionId
                    isMember
                  }
                }
              }
            }
          }
        }
      }
    `;

    const res = buildFunctionInput(query, makeContext());
    assert.equal(res.ok, true);
    if (!res.ok) return;

    const lines = (res.data.cart as { lines: Array<{ merchandise: { product: Record<string, unknown> } }> }).lines;
    assert.deepEqual(lines[0].merchandise.product, {
      exactUuid: true,
      gidForUuid: true,
      exactGid: true,
      nativeGid: true,
      unknownGid: false,
      bareForGid: true,
      partialSuffixRejected: false,
      partialGidRejected: false,
      wrongTypeRejected: false,
      anyMatch: true,
      noMatch: false,
      memberships: [
        { collectionId: `gid://shopify/Collection/${uuid}`, isMember: true },
        { collectionId: "142", isMember: true },
        { collectionId: "missing", isMember: false },
      ],
    });
    assert.equal(lines[1].merchandise.product.anyMatch, false);
    assert.deepEqual(lines[1].merchandise.product.memberships, [
      { collectionId: `gid://shopify/Collection/${uuid}`, isMember: false },
      { collectionId: "142", isMember: false },
      { collectionId: "missing", isMember: false },
    ]);
  });

  test("evaluates Product and Customer tags case-insensitively and handles guest buyerIdentity", () => {
    const query = `
      query {
        cart {
          buyerIdentity {
            email
            isAuthenticated
            customer {
              id
              email
              firstName
              lastName
              hasAnyTag(tags: ["wholesale", "other"])
              hasTags(tags: ["WHOLESALE", "missing"]) {
                tag
                hasTag
              }
            }
          }
          lines {
            merchandise {
              ... on ProductVariant {
                product {
                  hasAnyTag(tags: ["vip"])
                  hasTags(tags: ["summer", "winter"]) {
                    tag
                    hasTag
                  }
                }
              }
            }
          }
        }
      }
    `;

    const authRes = buildFunctionInput(query, makeContext());
    assert.equal(authRes.ok, true);
    if (!authRes.ok) return;

    const cart = authRes.data.cart as Record<string, unknown>;
    assert.deepEqual(cart.buyerIdentity, {
      email: "ada@example.com",
      isAuthenticated: true,
      customer: {
        id: "gid://shopify/Customer/7",
        email: "ada@example.com",
        firstName: "Ada",
        lastName: null,
        hasAnyTag: true,
        hasTags: [
          { tag: "WHOLESALE", hasTag: true },
          { tag: "missing", hasTag: false },
        ],
      },
    });
    assert.deepEqual(cart.lines, [
      {
        merchandise: {
          product: {
            hasAnyTag: true,
            hasTags: [
              { tag: "summer", hasTag: true },
              { tag: "winter", hasTag: false },
            ],
          },
        },
      },
      {
        merchandise: {
          product: {
            hasAnyTag: false,
            hasTags: [
              { tag: "summer", hasTag: false },
              { tag: "winter", hasTag: false },
            ],
          },
        },
      },
    ]);

    const guestRes = buildFunctionInput(
      query,
      makeContext({
        buyerIdentity: { email: null, isAuthenticated: false, customer: null },
      }),
    );
    assert.equal(guestRes.ok, true);
    if (!guestRes.ok) return;
    assert.deepEqual((guestRes.data.cart as Record<string, unknown>).buyerIdentity, {
      email: null,
      isAuthenticated: false,
      customer: null,
    });
  });

  test("resolves Discount.metafield for null, object, string, and metafields array configurations", () => {
    const singleQuery = `
      query {
        discount {
          metafield(namespace: "$app:demo", key: "function-configuration") {
            value
            jsonValue
            type
          }
        }
      }
    `;

    const nullRes = buildFunctionInput(
      singleQuery,
      makeContext({ discount: { discountClasses: ["PRODUCT"], configuration: null } }),
    );
    assert.equal(nullRes.ok, true);
    if (nullRes.ok) assert.deepEqual(nullRes.data, { discount: { metafield: null } });

    const objRes = buildFunctionInput(singleQuery, makeContext());
    assert.equal(objRes.ok, true);
    if (objRes.ok) {
      assert.deepEqual(objRes.data, {
        discount: {
          metafield: {
            value: '{"percentage":15,"message":"15% off"}',
            jsonValue: { percentage: 15, message: "15% off" },
            type: "json",
          },
        },
      });
    }

    const jsonStringRes = buildFunctionInput(
      singleQuery,
      makeContext({ discount: { discountClasses: ["ORDER"], configuration: '{"tier":2}' } }),
    );
    assert.equal(jsonStringRes.ok, true);
    if (jsonStringRes.ok) {
      assert.deepEqual(jsonStringRes.data, {
        discount: {
          metafield: { value: '{"tier":2}', jsonValue: { tier: 2 }, type: "json" },
        },
      });
    }

    const plainStringRes = buildFunctionInput(
      singleQuery,
      makeContext({ discount: { discountClasses: ["ORDER"], configuration: "raw-text" } }),
    );
    assert.equal(plainStringRes.ok, true);
    if (plainStringRes.ok) {
      assert.deepEqual(plainStringRes.data, {
        discount: {
          metafield: { value: "raw-text", jsonValue: null, type: "json" },
        },
      });
    }

    const multiQuery = `
      query {
        discount {
          exact: metafield(namespace: "$app:a", key: "cfg") { value jsonValue type }
          otherNs: metafield(namespace: "$app:b", key: "cfg") { value jsonValue type }
          noNs: metafield(key: "cfg") { value jsonValue type }
          wildcardNs: metafield(namespace: "$app:any", key: "shared") { value jsonValue type }
          missing: metafield(namespace: "$app:c", key: "absent") { value jsonValue type }
        }
      }
    `;
    const multiRes = buildFunctionInput(
      multiQuery,
      makeContext({
        discount: {
          discountClasses: ["PRODUCT"],
          configuration: {
            metafields: [
              { namespace: "$app:a", key: "cfg", value: { pct: 10 } },
              { namespace: "$app:b", key: "cfg", value: '{"pct":20}', type: "json" },
              { key: "shared", value: "hello", type: "single_line_text_field" },
            ],
          },
        },
      }),
    );
    assert.equal(multiRes.ok, true);
    if (multiRes.ok) {
      assert.deepEqual(multiRes.data, {
        discount: {
          exact: { value: '{"pct":10}', jsonValue: { pct: 10 }, type: "json" },
          otherNs: { value: '{"pct":20}', jsonValue: { pct: 20 }, type: "json" },
          noNs: { value: '{"pct":10}', jsonValue: { pct: 10 }, type: "json" },
          wildcardNs: { value: "hello", jsonValue: null, type: "single_line_text_field" },
          missing: null,
        },
      });
    }
  });

  test("rejects empty, oversized (UTF-8 bytes), token-flood, syntax-invalid, unknown-field, mutation, and multi-operation queries", () => {
    assert.equal(DISCOUNT_INPUT_SCHEMA.getQueryType()?.name, "Query");

    // Empty and whitespace
    for (const q of ["", "   \n\t  "]) {
      const v = validateInputQuery(q);
      assert.equal(v.valid, false);
    }

    // Exact MAX_QUERY_BYTES passes; MAX_QUERY_BYTES + 1 fails
    const base = "{ presentmentCurrencyRate }";
    const exactLimit = base + " ".repeat(MAX_QUERY_BYTES - Buffer.byteLength(base, "utf8"));
    assert.equal(Buffer.byteLength(exactLimit, "utf8"), MAX_QUERY_BYTES);
    assert.deepEqual(validateInputQuery(exactLimit), { valid: true });

    const overLimitAscii = exactLimit + " ";
    const overAsciiRes = validateInputQuery(overLimitAscii);
    assert.equal(overAsciiRes.valid, false);

    // Multi-byte UTF-8: fewer than 3000 UTF-16 code units, but > 3000 UTF-8 bytes
    const overLimitUtf8 = `# ${"☃".repeat(1000)}\n${base}`;
    assert.ok(overLimitUtf8.length < MAX_QUERY_BYTES);
    assert.ok(Buffer.byteLength(overLimitUtf8, "utf8") > MAX_QUERY_BYTES);
    assert.equal(validateInputQuery(overLimitUtf8).valid, false);

    // Token flood within byte limit (> 1000 tokens in < 3000 bytes)
    const tokenFlood = `{ ${"a:b ".repeat(350)} }`;
    assert.ok(Buffer.byteLength(tokenFlood, "utf8") < MAX_QUERY_BYTES);
    const tokenRes = validateInputQuery(tokenFlood);
    assert.equal(tokenRes.valid, false);
    if (!tokenRes.valid) assert.match(tokenRes.errors[0], /1000 tokens/);

    // Syntax error
    const syntaxRes = validateInputQuery("query { cart { lines { id");
    assert.equal(syntaxRes.valid, false);

    // Unknown fields
    assert.equal(validateInputQuery("query { doesNotExist }").valid, false);
    assert.equal(validateInputQuery("query { cart { secretField } }").valid, false);
    assert.equal(
      validateInputQuery("query { cart { lines { merchandise { ... on ProductVariant { bogus } } } } }").valid,
      false,
    );

    // Wrong argument type / missing required argument
    assert.equal(validateInputQuery("query { cart { attribute { value } } }").valid, false);
    assert.equal(validateInputQuery("query { cart { attribute(key: 123) { value } } }").valid, false);
    assert.equal(
      validateInputQuery(
        "query { cart { lines { merchandise { ... on ProductVariant { product { inAnyCollection(ids: [true]) } } } } } }",
      ).valid,
      false,
    );

    // Mutation & subscription
    const mutRes = validateInputQuery("mutation { cart { lines { id } } }");
    assert.equal(mutRes.valid, false);
    const subRes = validateInputQuery("subscription { cart { lines { id } } }");
    assert.equal(subRes.valid, false);

    // Zero operations (fragment only) & multiple operations
    assert.equal(validateInputQuery("fragment F on Cart { lines { id } }").valid, false);
    assert.equal(
      validateInputQuery("query A { presentmentCurrencyRate } query B { enteredDiscountCodes { code } }").valid,
      false,
    );

    // buildFunctionInput returns { ok: false, message } for invalid query and missing required variable
    const badBuild = buildFunctionInput("query { nope }", makeContext());
    assert.equal(badBuild.ok, false);
    if (!badBuild.ok) assert.match(badBuild.message, /nope/);

    const missingVarBuild = buildFunctionInput(
      "query ($k: String!) { cart { attribute(key: $k) { value } } }",
      makeContext(),
    );
    assert.equal(missingVarBuild.ok, false);
  });

  test("enteredDiscountCodes is a list of EnteredDiscountCode objects", () => {
    const query = "query Q { enteredDiscountCodes { code rejectable } }";
    assert.deepEqual(validateInputQuery(query), { valid: true });
    const res = buildFunctionInput(query, { ...makeContext(), enteredDiscountCodes: [{ code: "SAVE10", rejectable: true }] });
    assert.equal(res.ok, true, res.ok ? "" : res.message);
    if (!res.ok) return;
    assert.deepEqual(res.data, { enteredDiscountCodes: [{ code: "SAVE10", rejectable: true }] });
  });

  test("shop.localTime.date follows the shop's IANA time zone, not UTC", () => {
    const query = "query Q { shop { localTime { date } } }";
    // 02:30 UTC on 16 April is 22:30 on 15 April in Toronto and 11:30 on 16 April in Tokyo.
    const now = new Date("2026-04-16T02:30:00Z");
    const toronto = buildFunctionInput(query, { ...makeContext(), now, shopTimeZone: "America/Toronto" });
    const tokyo = buildFunctionInput(query, { ...makeContext(), now, shopTimeZone: "Asia/Tokyo" });
    assert.ok(toronto.ok && tokyo.ok);
    if (!toronto.ok || !tokyo.ok) return;
    assert.deepEqual(toronto.data, { shop: { localTime: { date: "2026-04-15" } } });
    assert.deepEqual(tokyo.data, { shop: { localTime: { date: "2026-04-16" } } });
  });
});

// Shopify: "Function input queries can have a maximum calculated query cost of 30." Leaves cost 1; fields returning a Metafield and
// hasAnyTag, hasTags, inAnyCollection and inCollections cost 3; fields under them, containers and __typename cost 0; every alias is charged.
// https://shopify.dev/docs/api/functions/latest#input-query-limits
describe("input query cost", () => {
  const leaves = (n: number) => `query { cart { lines { ${Array.from({ length: n }, (_, i) => `a${i}: id`).join(" ")} } } }`;
  const tags = (n: number, extra = "") => `query { cart { lines { merchandise { ... on ProductVariant { product { ${Array.from({ length: n }, (_, i) => `t${i}: hasTags(tags: ["x"]) { hasTag tag }`).join(" ")} } } } ${extra} } } }`;

  test("an install refuses a query that costs more than 30, in Shopify's words", () => {
    assert.deepEqual(validateInputQuery(leaves(30)), { valid: true });
    assert.deepEqual(validateInputQuery(leaves(31)), { valid: false, errors: ["Query has complexity of 31, which exceeds max complexity of 30"] });
    assert.deepEqual(validateInputQuery(tags(10, "__typename")), { valid: true });
    assert.deepEqual(validateInputQuery(tags(10, "id")), { valid: false, errors: ["Query has complexity of 31, which exceeds max complexity of 30"] });
    const viaFragment = `query { cart { lines { ...L ...L2 } } } fragment L on CartLine { ${Array.from({ length: 16 }, (_, i) => `a${i}: id`).join(" ")} } fragment L2 on CartLine { ${Array.from({ length: 15 }, (_, i) => `b${i}: quantity`).join(" ")} }`;
    assert.deepEqual(validateInputQuery(viaFragment), { valid: false, errors: ["Query has complexity of 31, which exceeds max complexity of 30"] });
    const metafields = `query { discount { ${Array.from({ length: 11 }, (_, i) => `m${i}: metafield(key: "k") { value }`).join(" ")} } }`;
    assert.deepEqual(validateInputQuery(metafields), { valid: false, errors: ["Query has complexity of 33, which exceeds max complexity of 30"] });
  });

  test("a fragment spread more than once is charged each time", () => {
    const fragment = `fragment L on CartLine { ${Array.from({ length: 10 }, (_, i) => `a${i}: id`).join(" ")} }`;
    assert.deepEqual(validateInputQuery(`query { cart { lines { ...L } x: lines { ...L } y: lines { ...L } } } ${fragment}`), { valid: true });
    assert.deepEqual(validateInputQuery(`query { cart { lines { ...L } x: lines { ...L } y: lines { ...L id } } } ${fragment}`), {
      valid: false,
      errors: ["Query has complexity of 31, which exceeds max complexity of 30"],
    });
  });

  test("fragments that each spread the next twice are costed in linear time", () => {
    const depth = 22;
    const fragments = Array.from({ length: depth }, (_, i) => `fragment F${i + 1} on CartLine { ...F${i} ...F${i} }`).join(" ");
    const query = `query { cart { lines { ...F${depth} } } } fragment F0 on CartLine { id } ${fragments}`;
    const startedAt = performance.now();
    const result = validateInputQuery(query);
    const ms = performance.now() - startedAt;
    assert.equal(result.valid, false);
    if (!result.valid) assert.match(result.errors[0], /^Query has complexity of \d+, which exceeds max complexity of 30$/);
    assert.ok(ms < 250, `costing took ${Math.round(ms)} ms`);
  });

  test("an input query may not read the schema, at install or when its input is built", () => {
    const reads = ["query { __schema { types { name } } }", 'query { __type(name: "Cart") { name } }', "query { cart { lines { id } } x: __schema { queryType { name } } }"];
    for (const query of reads) {
      const checked = validateInputQuery(query);
      assert.equal(checked.valid, false, query);
      if (!checked.valid) assert.match(checked.errors[0], /introspection/i);
      const built = buildFunctionInput(query, makeContext());
      assert.equal(built.ok, false, query);
      if (!built.ok) assert.match(built.message, /introspection/i);
    }
    const typename = "query { __typename cart { __typename lines { id } } }";
    assert.deepEqual(validateInputQuery(typename), { valid: true });
    assert.equal(buildFunctionInput(typename, makeContext()).ok, true);
  });

  test("a query installed before the cap still builds its input", () => {
    const built = buildFunctionInput(leaves(31), makeContext());
    assert.equal(built.ok, true);
  });
});
