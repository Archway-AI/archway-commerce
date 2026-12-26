import assert from "node:assert/strict";
import { test } from "node:test";
import { Kind, parse, visit } from "graphql";
import { readInputs } from "./files.ts";
import { loadShopifyDrafts, shopifySource } from "./shopify-api.ts";

const csv = (files: Record<string, string>) => readInputs(
  Object.fromEntries(Object.keys(files).map((kind) => [kind, [kind]])), "USD", (kind) => files[kind],
).drafts;

test("product CSV canonicalizes taxonomy GIDs and refuses malformed IDs as category names", () => {
  const read = (id: string) => csv({ products: `Title,Product category,Price\nBedding,${id},50.00\n` });
  const shopify = read("gid://shopify/TaxonomyCategory/hg-15");
  assert.equal(shopify.products[0].category?.id, "gid://shopify/TaxonomyCategory/hg-15");
  assert.deepEqual(read("gid://archway/TaxonomyCategory/hg-15"), shopify);
  for (const id of ["gid://ARCHWAY/TaxonomyCategory/hg-15", "gid://Shopify/TaxonomyCategory/hg-15", "gid://other/TaxonomyCategory/hg-15",
    "gid://archway/Product/hg-15", "gid://archway/TaxonomyCategory/../hg-15", "gid://archway/gid://shopify/TaxonomyCategory/hg-15"]) {
    assert.equal(read(id).errors.length, 1, id);
  }
});

test("current Shopify product and customer CSV headers carry category and customer metadata", () => {
  const drafts = csv({
    products: 'Title,URL handle,Description,Product category,SKU,Price,Collection\nBedding,bedding,<p>Soft</p>,hg-15-1-2,SHEETS,50.00,New Arrivals\n',
    customers: 'email,Tags,Note,Tax Exempt,Accepts Email Marketing\nowner@example.com,repeat,Call on Friday,yes,true\n',
  });
  assert.deepEqual(drafts.errors, []);
  assert.equal(drafts.products[0].variants[0].priceMinor, 5000);
  assert.equal(drafts.products[0].category?.id, 'hg-15-1-2');
  assert.deepEqual(drafts.customers[0].tags, ['repeat']);
  assert.equal(drafts.customers[0].note, 'Call on Friday');
  assert.equal(drafts.customers[0].taxExempt, true);
  assert.deepEqual(drafts.extra.find((d) => d.kind === 'collection')?.data.productRefs, ['bedding']);
});

test("Shopify order history, inventory, gift cards and redirects CSVs share one load", () => {
  const drafts = csv({
    orders: 'Name,Email,Financial Status,Fulfillment Status,Currency,Created at,Total,Subtotal,Lineitem quantity,Lineitem name,Lineitem price,Lineitem sku,Id\n#1001,buyer@example.com,paid,unfulfilled,USD,2025-07-01 01:02:03 +0000,6.00,6.00,1,Sample,5.00,SAMPLE,501\n#1001,,,,,,,,1,Other,1.00,OTHER,\n',
    orderTransactions: 'Order,Name,Kind,Gateway,Created At,Status,Amount,Currency\n501,#1001,sale,manual,2025-07-01 01:02:03 +0000,success,5.00,USD\n',
    inventory: 'Handle,Option1 Value,SKU,Location,On hand (current),On hand (new)\nsample,Default Title,SAMPLE,Main,4,\n',
    giftCards: 'Id,Last Characters,Initial Balance,Current Balance,Currency,Activated?,Expires On\n77,ABCD,20.00,5.00,USD,Yes,2027/01/01\n',
    redirects: 'Redirect from,Redirect to\n/old,/products/sample\n',
  });
  assert.deepEqual(drafts.errors, []);
  assert.equal(drafts.orders.length, 1);
  assert.equal(drafts.orders[0].body.totalMinor, 600);
  assert.equal((drafts.orders[0].body.lineItems as unknown[]).length, 2);
  assert.equal((drafts.orders[0].body.transactions as { amountMinor: number }[])[0].amountMinor, 500);
  assert.deepEqual(drafts.extra.map((d) => d.kind), ['giftCard', 'inventory', 'redirect']);
  const giftCard = drafts.extra.find((d) => d.kind === 'giftCard');
  assert.equal(giftCard?.ref, '77');
  assert.equal(giftCard?.data.code, null);
  assert.equal(giftCard?.data.balanceMinor, 500);
  assert.equal(giftCard?.data.expiresOn, '2027-01-01');
});

test("Shopify read-only port bulk operations download without the Admin credential", async () => {
  const queries: string[] = [];
  const phases: string[] = [];
  const source = shopifySource("pilot.myshopify.com", "test-credential", {
    fetcher: async (url, init) => {
      const endpoint = new URL(url);
      if (endpoint.hostname === "storage.googleapis.com") {
        assert.ok(!new Headers(init?.headers).has("X-Shopify-Access-Token"));
        return new Response('{"id":"gid://shopify/Product/1","handle":"example","title":"Example"}\n');
      }
      assert.equal(endpoint.hostname, "pilot.myshopify.com");
      assert.equal(new Headers(init?.headers).get("X-Shopify-Access-Token"), "test-credential");
      const { query, variables } = JSON.parse(String(init?.body));
      queries.push(query);
      parse(query);
      if (query.includes("bulkOperationRunQuery")) {
        parse(variables.query);
        return Response.json({ data: { bulkOperationRunQuery: { bulkOperation: { id: variables.query.includes('products') ? 'P' : 'N' }, userErrors: [] } } });
      }
      if (query.includes("bulkOperation")) {
        return Response.json({ data: { bulkOperation: { status: "COMPLETED", url: variables.id === 'P' ? 'https://storage.googleapis.com/shopify/result' : null } } });
      }
      assert.match(query, /ImportShopCurrency/);
      return Response.json({ data: { shop: { currencyCode: "USD" }, currentAppInstallation: { accessScopes: [] } } });
    },
    sleep: async () => {},
  });
  const drafts = await loadShopifyDrafts(source, "USD", (phase) => { phases.push(phase); });
  assert.ok(drafts.products.some((p) => p.handle === 'example'));
  assert.ok(phases.includes('products'));
  assert.ok(drafts.skips.some((skip) => skip.ref === "orders older than 60 days"));
  assert.ok(queries.every((q) => !q.includes('bulkOperationRunMutation')));
  assert.throws(() => shopifySource('pilot.myshopify.com.invalid', 'test-credential'), /myshopify.com/);
});

test("Shopify order bulk query keeps connections outside list fields", async () => {
  const fields: string[] = [];
  const bulk: string[] = [];
  await loadShopifyDrafts({
    async bulk(query) { bulk.push(query); return ""; },
    async query<T>() { return { shop: { currencyCode: "USD" }, currentAppInstallation: { accessScopes: [] } } as T; },
  }, "USD");
  const orders = bulk.find((query) => query.startsWith("{ orders "));
  assert.ok(orders);
  const listFields = new Set(["discountAllocations", "discountCodes", "fulfillments", "refunds", "tags", "taxLines", "trackingInfo", "transactions"]);
  visit(parse(orders), {
    Field: {
      enter(node) {
        fields.push(node.name.value);
        const parentList = fields.find((field) => listFields.has(field));
        const isConnection = node.selectionSet?.selections.some((child) =>
          child.kind === Kind.FIELD && ["edges", "nodes", "pageInfo"].includes(child.name.value));
        assert.ok(!isConnection || !parentList, `${node.name.value} is a connection inside the ${parentList} list`);
      },
      leave() { fields.pop(); },
    },
  });
});

test("Shopify fulfillment pages preserve each order line's index and shipped quantity", async () => {
  const orderId = "gid://archway/Order/1";
  const firstLine = "gid://shopify/LineItem/1", secondLine = "gid://shopify/LineItem/2";
  const firstFulfillment = "gid://shopify/Fulfillment/1", secondFulfillment = "gid://shopify/Fulfillment/2";
  const bulk = [
    { id: orderId, currencyCode: "USD", totalPriceSet: { shopMoney: { amount: "30.00" } }, fulfillments: [
      { id: "gid://archway/Fulfillment/1", status: "SUCCESS", createdAt: "2025-01-01T00:00:00Z", trackingInfo: [{ company: "Carrier", number: "TRACK1" }] },
      { id: secondFulfillment, status: "CANCELLED" },
    ] },
    { id: "gid://archway/LineItem/1", __parentId: "gid://shopify/Order/1", title: "First item", quantity: 2, originalUnitPrice: "10.00" },
    { id: secondLine, __parentId: orderId, title: "Second item", quantity: 2, originalUnitPrice: "5.00" },
  ].map((node) => JSON.stringify(node)).join("\n");
  const calls: { id: unknown; cursor: unknown }[] = [];
  const drafts = await loadShopifyDrafts({
    async bulk(query) { return query.startsWith("{ orders ") ? bulk : ""; },
    async query<T>(query: string, variables: Record<string, unknown>) {
      parse(query);
      if (query.includes("ImportShopCurrency")) {
        return { shop: { currencyCode: "USD" }, currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] } } as T;
      }
      assert.match(query, /fulfillment\(id: \$id\)/);
      assert.match(query, /fulfillmentLineItems\(first: \d+, after: \$cursor\)/);
      const { id, cursor } = variables;
      calls.push({ id, cursor });
      assert.ok(id === firstFulfillment || id === secondFulfillment);
      const hasNextPage = id === firstFulfillment && cursor === null;
      const lineId = hasNextPage || id === secondFulfillment ? secondLine : firstLine;
      const quantity = hasNextPage ? 2 : 1;
      return { fulfillment: { fulfillmentLineItems: {
        nodes: [{ id: `gid://shopify/FulfillmentLineItem/${calls.length}`, quantity, lineItem: { id: lineId } }],
        pageInfo: { hasNextPage, endCursor: hasNextPage ? "next-page" : null },
      } } } as T;
    },
  }, "USD");
  assert.deepEqual(drafts.errors, []);
  assert.deepEqual(drafts.orders[0].body.fulfillments, [
    { sourceId: "1", status: "success", trackingCompany: "Carrier", trackingNumber: "TRACK1", trackingUrl: null, createdAt: "2025-01-01T00:00:00Z",
      lineItems: [{ lineIndex: 1, quantity: 2 }, { lineIndex: 0, quantity: 1 }] },
    { sourceId: "2", status: "cancelled", trackingCompany: null, trackingNumber: null, trackingUrl: null, createdAt: undefined,
      lineItems: [{ lineIndex: 1, quantity: 1 }] },
  ]);
  assert.deepEqual(drafts.orders[0].warnings, []);
  assert.deepEqual(calls, [
    { id: firstFulfillment, cursor: null }, { id: firstFulfillment, cursor: "next-page" }, { id: secondFulfillment, cursor: null },
  ]);
});

test("bulk JSONL keeps Shopify's smart collection rule, content and purchase-options references", () => {
  const bulk = [
    { id: "gid://shopify/Collection/1", handle: "summer", title: "Summer", ruleSet: { appliedDisjunctively: true, rules: [{ column: "TAG", relation: "EQUALS", condition: "summer" }] } },
    { id: "gid://shopify/Product/2", handle: "shirt", __parentId: "gid://shopify/Collection/1" },
    { id: "gid://shopify/Blog/3", handle: "store", title: "Store", articles: { nodes: [{ id: "gid://shopify/Article/4", handle: "news", title: "News", isPublished: true, body: "<p>News</p>" }] } },
    { id: "gid://shopify/Page/5", handle: "contact", title: "Contact", body: "<p>Call us</p>", isPublished: false },
    { id: "gid://shopify/Menu/6", handle: "main-menu", createdAt: "2024-02-29T12:30:00Z", isDefault: true, title: "Main menu", items: [{ title: "Store", type: "BLOG", resourceId: "gid://shopify/Blog/3", url: "/blogs/store", items: [{ title: "News", type: "ARTICLE", url: "/blogs/store/news" }] }] },
    { id: "gid://shopify/MetaobjectDefinition/7", name: "Maker", type: "maker", access: { storefront: "PUBLIC_READ" }, fieldDefinitions: [{ key: "name", name: "Name", type: { name: "single_line_text_field" }, required: true }] },
    { id: "gid://shopify/Metaobject/8", type: "maker", handle: "jo", fields: [{ key: "name", value: "Jo" }], capabilities: { publishable: { status: "DRAFT" } } },
    { id: "gid://shopify/SellingPlanGroup/9", merchantCode: "coffee", name: "Subscription", options: ["Frequency"] },
    { id: "gid://shopify/ProductVariant/10", __parentId: "gid://shopify/SellingPlanGroup/9" },
    { id: "gid://shopify/SellingPlan/11", __parentId: "gid://shopify/SellingPlanGroup/9", name: "Monthly", options: ["Monthly"], billingPolicy: { interval: "MONTH", intervalCount: 1 }, deliveryPolicy: { interval: "MONTH", intervalCount: 1 }, pricingPolicies: [{ adjustmentType: "PERCENTAGE", adjustmentValue: { percentage: 10 } }] },
    { id: "gid://shopify/InventoryItem/12", sku: "SHIRT" },
    { id: "gid://shopify/ProductVariant/10", __parentId: "gid://shopify/InventoryItem/12", sku: "SHIRT", product: { handle: "shirt" }, selectedOptions: [{ name: "Size", value: "Small" }] },
    { id: "gid://shopify/InventoryLevel/13?inventory_item_id=12", __parentId: "gid://shopify/InventoryItem/12", location: { id: "gid://shopify/Location/14", name: "East", isActive: false }, quantities: [{ name: "on_hand", quantity: 6 }] },
  ].map((node) => JSON.stringify(node)).join("\n");
  const drafts = csv({ bulk });
  assert.deepEqual(drafts.errors, []);
  assert.deepEqual(drafts.extra.map((d) => d.kind), ["collection", "blog", "article", "page", "menu", "metaobjectDefinition", "metaobject", "sellingPlanGroup", "inventory"]);
  const collection = drafts.extra.find((draft) => draft.kind === "collection");
  assert.deepEqual(collection?.data.productRefs, ["shirt"]);
  assert.equal(collection?.data.ruleSet?.rules[0].condition, "summer");
  assert.equal(drafts.extra.find((draft) => draft.kind === "article")?.data.blogRef, "store");
  const menu = drafts.extra.find((draft) => draft.kind === "menu")?.data;
  assert.equal(menu?.items[0].items[0].title, "News");
  assert.equal(menu?.createdAt, "2024-02-29T12:30:00Z");
  assert.equal(menu?.isDefault, true);
  assert.deepEqual(drafts.extra.find((draft) => draft.kind === "metaobject")?.data.fields, { name: "Jo" });
  assert.equal(drafts.extra.find((draft) => draft.kind === "sellingPlanGroup")?.data.sellingPlans[0].adjustmentValue, 10);
  assert.deepEqual(drafts.extra.find((draft) => draft.kind === "inventory")?.data, {
    variantRef: "10", productHandle: "shirt", sku: "SHIRT", options: [{ name: "Size", value: "Small" }],
    location: "East", locationId: "14", locationActive: false, onHand: 6,
  });
});

test("Shopify discounts preserve supported BXGY and free shipping rules and report a restricted rule", () => {
  const all = { __typename: "DiscountBuyerSelectionAll" };
  const discounts = [
    { __typename: "DiscountAutomaticFreeShipping", title: "Global shipping", context: all,
      destinationSelection: { __typename: "DiscountCountryAll" }, maximumShippingPrice: { amount: "15", currencyCode: "USD" } },
    { __typename: "DiscountCodeBxgy", title: "Buy two", context: all, codes: { nodes: [{ id: "gid://shopify/DiscountRedeemCode/90", code: "TWO" }] },
      customerBuys: { value: { quantity: "2" }, items: { products: { nodes: [{ handle: "shirt" }] } } },
      customerGets: { value: { quantity: { quantity: "1" }, effect: { percentage: 0.5 } }, items: { collections: { nodes: [{ handle: "summer" }] } } } },
    { __typename: "DiscountAutomaticFreeShipping", title: "Domestic only", context: all, destinationSelection: { __typename: "DiscountCountries" } },
  ];
  const drafts = csv({ bulk: discounts.map((discount, i) => JSON.stringify({ id: `gid://shopify/DiscountNode/${i + 1}`, discount })).join("\n") });
  assert.deepEqual(drafts.errors, []);
  assert.deepEqual(drafts.discounts.map((discount) => [discount.kind, discount.method, discount.maxShippingMinor]), [
    ["free_shipping", "automatic", 1500], ["buy_x_get_y", "code", null],
  ]);
  const rule = drafts.discounts[1];
  assert.equal(rule.sourceId, "90");
  assert.equal(rule.percentOff, "50.00");
  assert.equal(rule.buyQuantity, 2);
  assert.equal(rule.getQuantity, 1);
  assert.deepEqual(rule.productRefs, ["shirt"]);
  assert.deepEqual(rule.getCollectionRefs, ["summer"]);
  assert.equal(drafts.skips[0].ref, "Domestic only");
  assert.match(drafts.skips[0].reason, /destination restrictions/);
});

test("a Shopify read asks for taxesIncluded and isGiftCard, and reads each refund's line items and shipping lines (oracle run bugs 1-3)", async () => {
  const queries: string[] = [];
  const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
  const orders = [
    { id: "gid://shopify/Order/1", name: "#1", currencyCode: "USD", processedAt: "2026-10-01T10:00:00Z", displayFinancialStatus: "REFUNDED", taxesIncluded: false,
      totalPriceSet: money("77.00"), totalShippingPriceSet: money("20.00"), totalTaxSet: money("7.00"), totalDiscountsSet: money("0.00"),
      refunds: [{ id: "gid://shopify/Refund/7", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("77.00") }] },
    { id: "gid://shopify/LineItem/2", __parentId: "gid://shopify/Order/1", title: "Field Jacket", quantity: 1, isGiftCard: false, originalUnitPriceSet: money("50.00") },
  ].map((node) => JSON.stringify(node)).join("\n");
  const source = shopifySource("pilot.myshopify.com", "test-credential", {
    fetcher: async (url, init) => {
      if (new URL(url).hostname === "storage.googleapis.com") return new Response(orders);
      const { query, variables } = JSON.parse(String(init?.body));
      queries.push(query);
      parse(query);
      if (query.includes("bulkOperationRunQuery")) {
        parse(variables.query);
        if (variables.query.includes("orders")) queries.push(variables.query);
        return Response.json({ data: { bulkOperationRunQuery: { bulkOperation: { id: variables.query.includes("orders") ? "O" : "N" }, userErrors: [] } } });
      }
      if (query.includes("bulkOperation")) {
        return Response.json({ data: { bulkOperation: { status: "COMPLETED", url: variables.id === "O" ? "https://storage.googleapis.com/shopify/orders" : null } } });
      }
      const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
      if (query.includes("RefundLines")) {
        assert.equal(variables.id, "gid://shopify/Refund/7");
        return Response.json({ data: { refund: { refundLineItems: page([{ lineItem: { id: "gid://shopify/LineItem/2" }, quantity: 1, restockType: "RETURN", subtotalSet: money("50.00"), totalTaxSet: money("5.00") }]) } } });
      }
      if (query.includes("RefundShipping")) {
        return Response.json({ data: { refund: { refundShippingLines: page([{ subtotalAmountSet: money("20.00"), taxAmountSet: money("2.00") }]) } } });
      }
      if (query.includes("query Shipping")) {
        return Response.json({ data: { order: { shippingLines: page([{ title: "Standard", originalPriceSet: money("20.00"), discountedPriceSet: money("20.00"), taxLines: [] }]) } } });
      }
      assert.match(query, /ImportShopCurrency/);
      return Response.json({ data: { shop: { currencyCode: "USD" }, currentAppInstallation: { accessScopes: [{ handle: "read_all_orders" }] } } });
    },
    sleep: async () => {},
  });
  const drafts = await loadShopifyDrafts(source, "USD", () => {});
  const orderQuery = queries.find((q) => q.includes("displayFinancialStatus"));
  assert.match(orderQuery ?? "", /taxesIncluded/);
  assert.match(orderQuery ?? "", /isGiftCard originalUnitPriceSet/);
  assert.match(orderQuery ?? "", /currentTotalPriceSet/);
  const presentmentFields: string[] = [];
  visit(parse(orderQuery!), {
    Field(node) {
      if (node.selectionSet?.selections.some((child) => child.kind === Kind.FIELD && child.name.value === "presentmentMoney")) {
        presentmentFields.push(node.name.value);
      }
    },
  });
  for (const field of ["totalPriceSet", "amountSet", "totalRefundedSet"]) assert.ok(presentmentFields.includes(field), field);
  // Every shipping line it reads says its price after its discounts: ShippingLine.discountedPriceSet is non-null and asked for each time.
  assert.match(queries.find((q) => q.includes("query Shipping")) ?? "", /discountedPriceSet/);
  assert.deepEqual(drafts.orders[0].body.shippingLines, [{ title: "Standard", priceMinor: 2000, discountedPriceMinor: 2000, taxLines: [] }]);
  assert.deepEqual(drafts.orders[0].body.refunds, [{
    sourceId: "7", amountMinor: 7700, note: null, createdAt: "2026-10-02T10:00:00Z",
    lineItems: [{ lineIndex: 0, quantity: 1, subtotalMinor: 5000, taxMinor: 500, restockType: "RETURN" }], shippingMinor: 2000, shippingTaxMinor: 200,
  }]);
});
