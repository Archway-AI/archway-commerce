import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import { digestOf } from "../translations/store.ts";
import { appApi } from "./api.ts";
import { readBulkJsonl } from "./bulk.ts";
import { emptyDrafts, type ExtraDraft } from "./model.ts";
import { runImport } from "./run.ts";

test("Shopify collection sort orders import into the supported catalog values", async () => {
  const shop = await mockShop("import_collection_sorts");
  try {
    const path = "/imports/records";
    const sorts = {
      ALPHA_ASC: "title", ALPHA_DESC: "title", BEST_SELLING: "best_selling", CREATED: "created",
      CREATED_DESC: "created", MANUAL: "manual", PRICE_ASC: "price", PRICE_DESC: "price", MOST_RELEVANT: "manual",
    };
    for (const [sortOrder, expected] of Object.entries(sorts)) {
      const handle = `import-sort-${sortOrder.toLowerCase().replaceAll("_", "-")}`;
      const input = { kind: "collection", ref: handle, data: { handle, title: "Imported collection", sortOrder } };
      assert.equal((await shop.ok("POST", path, input)).action, "create", sortOrder);
      const row = await shop.one("select sort_order from base.cm__collections where org_id = $1 and handle = $2", [shop.orgId, handle]);
      assert.equal(row.sort_order, expected, sortOrder);
    }
    const unknown = await shop.admin("POST", path, {
      kind: "collection", ref: "import-sort-unknown", data: { handle: "import-sort-unknown", title: "Unknown sort", sortOrder: "UNKNOWN" },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error, "sortOrder must be one of manual, best_selling, title, price, created");
  } finally {
    await shop.dropAll();
  }
});

test("legacy Shopify metafields resolve and read back with modern types and the original values", async () => {
  const shop = await mockShop("import_legacy_metafields");
  try {
    const expected = [
      { namespace: "global", key: "title_tag", type: "single_line_text_field", value: "Synthetic product title" },
      { namespace: "custom", key: "rank", type: "number_integer", value: "42" },
      { namespace: "custom", key: "config", type: "json", value: '{"priority": 2}' },
      { namespace: "global", key: "description_tag", type: "multi_line_text_field", value: "Line one\r\nLine two" },
    ];
    const fields = expected.map((field, i) => ({ ...field, type: ["string", "integer", "json_string", "string"][i] }));
    const handle = "legacy-metafields";
    const { id } = await shop.ok("POST", "/products", { handle, title: "Legacy metafields" }, 201);
    const resolved = await shop.ok("POST", "/imports/resolve-metafields", { fields });
    assert.deepEqual(resolved.skipped, []);
    await shop.ok("PUT", "/metafields", { metafields: resolved.fields.map((field: Record<string, string>) => ({ ...field, ownerType: "PRODUCT", ownerId: id })) });
    const { product } = await shop.ok("GET", `/products?handle=${handle}`);
    assert.deepEqual(product.metafields.sort((a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key)),
      expected.sort((a, b) => a.key.localeCompare(b.key)));
  } finally {
    await shop.dropAll();
  }
});

test("Shopify selling plan percentages import whole values and refuse fractions by plan name", async () => {
  const shop = await mockShop("import_plan_percentages");
  try {
    const drafts = emptyDrafts();
    const policy = { interval: "MONTH", intervalCount: 1 };
    for (const [id, name, percentage] of [[1, "Whole plan", "10.0"], [2, "Fractional plan", "10.5"]] as const) {
      const group = { id: `gid://shopify/SellingPlanGroup/${id}`, name };
      const plan = { id: `gid://shopify/SellingPlan/${id}`, __parentId: group.id, name, billingPolicy: policy, deliveryPolicy: policy };
      const pricing = `"pricingPolicies":[{"adjustmentType":"PERCENTAGE","adjustmentValue":{"percentage":${percentage}}}]`;
      readBulkJsonl(`${JSON.stringify(group)}\n${JSON.stringify(plan).slice(0, -1)},${pricing}}`, "USD", drafts);
    }
    const result = await runImport(drafts, { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), by: "test", record: false, dryRun: false });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.items.map(({ action, detail }) => [action, detail]), [
      ["create", undefined], ["skip", 'Selling plan "Fractional plan" percentage must be an integer between 0 and 100'],
    ]);
    const plans = await shop.pool.query("select name, adjustment_value from base.cm__selling_plans where org_id = $1", [shop.orgId]);
    assert.deepEqual(plans.rows, [{ name: "Whole plan", adjustment_value: "10" }]);
  } finally {
    await shop.dropAll();
  }
});

test("a menu metadata backfill preserves nested item IDs and translations", async () => {
  const shop = await mockShop("import_menu_metadata");
  try {
    const input = { kind: "menu", ref: "migration-menu", sourceId: "gid://shopify/Menu/1899", data: {
      handle: "migration-menu", title: "Migration Menu",
      items: [{ type: "HTTP", title: "Home", url: "https://example.com/",
        items: [{ type: "HTTP", title: "About", url: "https://example.com/about" }] }],
    } };
    const path = "/imports/records";
    assert.equal((await shop.ok("POST", path, input)).action, "create");
    const item = await shop.one(`select i.id, i.legacy_id
      from base.cm__menu_items i join base.cm__menus m on (m.org_id,m.id)=(i.org_id,i.menu_id)
      where m.org_id=$1 and m.handle='migration-menu' and i.parent_id is not null`, [shop.orgId]);
    await shop.t_pool_rows(`insert into base.cm__markets (org_id,id,legacy_id,handle,name,currency,is_primary,languages)
      values ($1,gen_random_uuid(),1910,'ca','Canada','CAD',true,'{EN,FR}')`, [shop.orgId]);
    await shop.ok("PUT", `/translations/menu_item/${item.id}`, {
      locale: "fr", translations: [{ key: "title", value: "À propos", translatableContentDigest: digestOf("About") }],
    });
    const updated = { ...input, data: { ...input.data, isDefault: true, createdAt: "2024-02-29T12:30:00Z" } };
    assert.equal((await shop.ok("POST", path, updated)).action, "update");
    const result = await shop.gql('query @inContext(language: FR) { menu(handle: "migration-menu") { items { items { id title } } } }');
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data.menu.items[0].items, [{ id: `gid://shopify/MenuItem/${item.legacy_id}`, title: "À propos" }]);
    assert.equal((await shop.ok("POST", path, updated)).action, "unchanged");
  } finally {
    await shop.dropAll();
  }
});

test("Shopify record imports preview, update by source ID and converge without another event", async () => {
  const shop = await mockShop("import_records");
  try {
    const path = "/imports/records";
    const input = { kind: "redirect", ref: "/legacy-old", sourceId: "gid://shopify/UrlRedirect/918", data: { path: "/legacy-old", target: "/" } };
    const preview = await shop.ok("POST", path + "/preview", input);
    assert.equal(preview.action, "create");
    assert.deepEqual((await shop.ok("GET", "/redirects")).redirects.filter((r: { path: string }) => r.path === input.ref), []);
    assert.equal((await shop.ok("POST", path, input)).action, "create");
    const changed = { ...input, data: { path: "/legacy-renamed", target: "/collections" } };
    assert.equal((await shop.ok("POST", path, changed)).action, "update");
    const topics = await shop.topics();
    assert.equal((await shop.ok("POST", path, changed)).action, "unchanged");
    assert.deepEqual(await shop.topics(), topics);
    const redirects = (await shop.ok("GET", "/redirects")).redirects;
    assert.equal(redirects.find((r: { path: string }) => r.path === changed.data.path).target, changed.data.target);
    assert.equal(redirects.some((r: { path: string }) => r.path === input.ref), false);
    const drafts = emptyDrafts();
    drafts.products.push({
      ref: "migration-tee", sourceId: "1899", handle: "migration-tee", title: "Migration Tee", descriptionHtml: "",
      vendor: "", productType: "", tags: ["blue"], status: "active", seoTitle: null, seoDescription: null, media: [], warnings: [],
      metafields: [{ namespace: "custom", key: "migration_entry", type: "metaobject_reference", value: "gid://shopify/Metaobject/1899" }],
      category: { id: "gid://shopify/TaxonomyCategory/zz-918999", name: "Migration Apparel" },
      variants: [{ sourceId: "gid://shopify/ProductVariant/1899", sku: "MIGRATION-TEE", options: [{ name: "Title", value: "Default Title" }],
        priceMinor: 1000, compareAtMinor: null, barcode: null, weightGrams: null, taxable: true, requiresShipping: true,
        inventoryPolicy: "deny", inventoryTracked: true, onHand: null, imageSrc: null }],
    });
    drafts.customers.push({
      ref: "migration-customer", sourceId: "gid://shopify/Customer/1899", email: "migration-customer@example.com", firstName: "Migration", lastName: "Customer",
      phone: null, addresses: [], consent: null, smsConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2025-01-01T00:00:00.000Z" }, warnings: [], tags: ["wholesale"], note: "Tax documentation received", taxExempt: true,
    });
    drafts.extra.push(...([
      { kind: "collection", ref: "migration", sourceId: "gid://shopify/Collection/1899", data: { handle: "migration", title: "Migration", descriptionHtml: "",
        sortOrder: "MANUAL", productRefs: ["gid://shopify/Product/1899"], ruleSet: null } },
      { kind: "collection", ref: "migration-smart", sourceId: "gid://shopify/Collection/1900", data: { handle: "migration-smart", title: "Migration Smart", descriptionHtml: "",
        sortOrder: "MANUAL", productRefs: [], ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "blue" }] } } },
      { kind: "page", ref: "migration-page", sourceId: "gid://shopify/Page/1899", data: { handle: "migration-page", title: "Migration page", body: "<p>Text</p>", isPublished: false } },
      { kind: "blog", ref: "migration-blog", sourceId: "gid://shopify/Blog/1899", data: { handle: "migration-blog", title: "Migration Blog" } },
      { kind: "article", ref: "migration-article", sourceId: "1899", data: { blogRef: "gid://shopify/Blog/1899", handle: "migration-article",
        title: "Migration Article", body: "<p>Content</p>", summary: "Summary", isPublished: true, publishedAt: "2025-01-01T00:00:00Z", tags: ["news"], author: "Author", image: null } },
      { kind: "menu", ref: "migration-menu", sourceId: "gid://shopify/Menu/1899", data: { handle: "migration-menu", title: "Migration Menu", isDefault: true, createdAt: "2024-02-29T12:30:00Z",
        items: [{ type: "ARTICLE", title: "Article", resourceId: "gid://shopify/Article/1899", url: null, tags: [], items: [] }] } },
      { kind: "inventory", ref: "migration-stock", sourceId: null, data: { productHandle: "migration-tee", variantRef: "gid://shopify/ProductVariant/1899",
        sku: "MIGRATION-TEE", options: [], location: "Imported Warehouse", locationId: "gid://shopify/Location/1899", onHand: 7 } },
      { kind: "giftCard", ref: "migration-gift", sourceId: "gid://shopify/GiftCard/1899", data: { code: null, lastCharacters: "P1L0",
        initialValueMinor: 1000, balanceMinor: 400, currency: (await shop.one<{currency: string}>("select currency from base.cm__shops where org_id = $1", [shop.orgId])).currency,
        expiresOn: "2029-01-01", enabled: true, note: null } },
      { kind: "metaobjectDefinition", ref: "migration_meta", sourceId: "gid://shopify/MetaobjectDefinition/1899", data: { type: "migration_meta", name: "Migration meta",
        description: null, displayNameKey: "label", storefrontAccess: true, fieldDefinitions: [{key:"label",name:"Label",type:"single_line_text_field",required:true}] } },
      { kind: "metaobject", ref: "migration-entry", sourceId: "1899", data: {
        type: "migration_meta", handle: "migration-entry", fields: {label:"Migration"}, status: "active" } },
      { kind: "sellingPlanGroup", ref: "migration-plan", sourceId: "gid://shopify/SellingPlanGroup/1899", data: { merchantCode: "migration", name: "Migration Plan",
        appName: null, options: ["Delivery"], productRefs: ["gid://shopify/Product/1899"], variantRefs: [],
        sellingPlans: [{sourceId:null,name:"Monthly",description:null,options:["Monthly"],billingInterval:"MONTH",billingIntervalCount:1,
          deliveryInterval:"MONTH",deliveryIntervalCount:1,adjustmentType:"percentage",adjustmentValue:10}] } },
    ] satisfies ExtraDraft[]));
    drafts.discounts.push({
      sourceId: "gid://shopify/DiscountAutomaticNode/1899", ref: "Automatic", code: "Automatic", title: "Automatic", method: "automatic",
      kind: "percentage", percentOff: "10", amountOffMinor: null, currency: null, minSubtotalMinor: 0, usageLimit: null, oncePerCustomer: false,
      startsAt: null, endsAt: null, active: true, productRefs: ["gid://shopify/Product/1899"], warnings: [],
    });
    drafts.orders.push({
      ref: "#83456", warnings: [], body: { sourceIdentifier: "historical-pickup", name: "#83456", financialStatus: "PARTIALLY_PAID",
        currency: (await shop.one<{ currency: string }>("select currency from base.cm__shops where org_id=$1", [shop.orgId])).currency,
        lineItems: [{ title: "Guest sale", priceMinor: 2000, quantity: 1 }], totalMinor: 2000, outstandingMinor: 1200,
        processedAt: "2025-01-01T00:00:00Z" },
    });
    const options = { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), by: "test", record: false };
    const previewRun = await runImport(drafts, { ...options, dryRun: true });
    assert.deepEqual(previewRun.errors, []);
    assert.ok(previewRun.items.every(({ action }) => action === "create"), JSON.stringify(previewRun.items));
    const imported = await runImport(drafts, { ...options, dryRun: false });
    assert.deepEqual(imported.errors, []);
    assert.ok(imported.items.every(({ action, kind }) => action === (kind === "productMetafield" ? "update" : "create")), JSON.stringify(imported.items));
    const importedMenu = await shop.one<{ is_default: boolean; created_at: Date }>("select is_default, created_at from base.cm__menus where org_id=$1 and handle='migration-menu'", [shop.orgId]);
    assert.equal(importedMenu.is_default, true);
    assert.equal(importedMenu.created_at.toISOString(), "2024-02-29T12:30:00.000Z");
    assert.equal((await shop.one("select published from base.cm__pages where org_id=$1 and handle='migration-page'", [shop.orgId])).published, false);
    assert.equal((await shop.one("select balance_minor from base.cm__gift_cards where org_id=$1 and last_characters='P1L0'", [shop.orgId])).balance_minor, "400");
    assert.equal((await shop.one("select on_hand from base.cm__inventory_levels l join base.cm__locations p on (p.org_id,p.id)=(l.org_id,l.location_id) where l.org_id=$1 and p.name='Imported Warehouse'", [shop.orgId])).on_hand, 7);
    const customer = (await shop.ok("GET", "/customers?email=migration-customer%40example.com")).customer;
    assert.equal(customer.taxExempt, true);
    assert.equal(customer.smsMarketingConsent.marketingState, "SUBSCRIBED");
    const product = (await shop.ok("GET", "/products?handle=migration-tee")).product;
    assert.match(product.metafields[0].value, /^gid:\/\/shopify\/Metaobject\/\d+$/);
    assert.notEqual(product.metafields[0].value, "gid://shopify/Metaobject/1899");
    const history = (await shop.ok("GET", "/orders/83456")).order;
    assert.equal(history.source, "shopify");
    assert.equal(history.email, "");
    assert.equal(history.totals.capturedMinor, "800");
    assert.equal(history.shopifyHistory.financialStatus, "PARTIALLY_PAID");
    assert.equal((await shop.admin("POST", "/orders/83456/refunds", { amountMinor: 1, reason: "Historical sale" })).status, 409);
    const rerun = await runImport(drafts, { ...options, dryRun: false });
    assert.ok(rerun.items.every(({ action }) => action === "unchanged"), JSON.stringify(rerun.items));
  } finally {
    await shop.dropAll();
  }
});

test("an imported page body is stored sanitized, and importing the same page again leaves it unchanged", async () => {
  const shop = await mockShop("import_page_sanitize");
  try {
    const input = { kind: "page", ref: "unsafe-page", sourceId: "gid://shopify/Page/1900", data: { handle: "unsafe-page", title: "Unsafe", body: "<p>Text</p><img src=x onerror=alert(1)><script>alert(2)</script>", isPublished: true } };
    assert.equal((await shop.ok("POST", "/imports/records", input)).action, "create");
    assert.equal((await shop.one("select body_html from base.cm__pages where org_id=$1 and handle='unsafe-page'", [shop.orgId])).body_html, "<p>Text</p>");
    assert.equal((await shop.ok("POST", "/imports/records", input)).action, "unchanged");
  } finally {
    await shop.dropAll();
  }
});

test("Shopify standard taxonomy metaobject definitions and entries preview, import, and resolve cleanly", async () => {
  const shop = await mockShop("import_taxonomy_metaobjects");
  try {
    const defInput = {
      kind: "metaobjectDefinition",
      ref: "shopify--genre",
      sourceId: "gid://shopify/MetaobjectDefinition/7701",
      data: {
        type: "shopify--genre",
        name: "Genre",
        description: "Standard Shopify taxonomy genre",
        displayNameKey: "label",
        storefrontAccess: true,
        fieldDefinitions: [
          { key: "label", name: "Label", type: "single_line_text_field", required: true },
          { key: "taxonomy_reference", name: "Taxonomy reference", type: "product_taxonomy_value_reference" },
          { key: "related_references", name: "Related references", type: "list.product_taxonomy_value_reference" },
        ],
      },
    };
    const defPreview = await shop.ok("POST", "/imports/records/preview", defInput);
    assert.equal(defPreview.action, "create");
    assert.equal((await shop.ok("POST", "/imports/records", defInput)).action, "create");
    assert.equal((await shop.ok("POST", "/imports/records", defInput)).action, "unchanged");

    const entryInput = {
      kind: "metaobject",
      ref: "shopify--genre:fantasy",
      sourceId: "gid://shopify/Metaobject/7702",
      data: {
        type: "shopify--genre",
        handle: "fantasy",
        status: "active",
        fields: {
          label: "Fantasy",
          taxonomy_reference: "gid://shopify/TaxonomyValue/42",
          related_references: JSON.stringify(["gid://shopify/TaxonomyValue/42", "gid://shopify/TaxonomyValue/99"]),
        },
      },
    };
    assert.equal((await shop.ok("POST", "/imports/records/preview", entryInput)).action, "create");
    assert.equal((await shop.ok("POST", "/imports/records", entryInput)).action, "create");
    assert.equal((await shop.ok("POST", "/imports/records", entryInput)).action, "unchanged");

    const resolved = await shop.ok("POST", "/imports/resolve-metafields", {
      fields: [
        { namespace: "shopify", key: "genre", type: "product_taxonomy_value_reference", value: "gid://shopify/TaxonomyValue/42" },
        { namespace: "shopify", key: "genres", type: "list.product_taxonomy_value_reference", value: JSON.stringify(["gid://shopify/TaxonomyValue/42", "gid://shopify/TaxonomyValue/99"]) },
        { namespace: "shopify", key: "invalid_ref", type: "product_taxonomy_value_reference", value: "gid://shopify/Product/42" },
      ],
    });
    assert.equal(resolved.fields.length, 2);
    assert.equal(resolved.fields[0].value, "gid://shopify/TaxonomyValue/42");
    assert.equal(resolved.fields[1].value, JSON.stringify(["gid://shopify/TaxonomyValue/42", "gid://shopify/TaxonomyValue/99"]));
    assert.equal(resolved.skipped.length, 1);
  } finally {
    await shop.dropAll();
  }
});

test("Shopify built-in knowledge-base-fact metaobject definition with id field type previews, imports, and resolves cleanly", async () => {
  const shop = await mockShop("import_id_metaobjects");
  try {
    // Parse from Shopify Admin GraphQL bulk JSONL shape (`fieldDefinitions[].type.name = "id"`).
    const drafts = emptyDrafts();
    const jsonl = [
      JSON.stringify({
        __typename: "MetaobjectDefinition",
        id: "gid://shopify/MetaobjectDefinition/8801",
        type: "shopify--knowledge-base-fact",
        name: "Knowledge base fact",
        description: "Built-in Shopify knowledge base fact",
        displayNameKey: "question",
        access: { storefront: "PUBLIC_READ" },
        fieldDefinitions: [
          { key: "external_id", name: "External ID", type: { name: "id", category: "ID" }, required: false },
          { key: "question", name: "Question", type: { name: "single_line_text_field" }, required: true },
          { key: "answer", name: "Answer", type: { name: "multi_line_text_field" }, required: true },
        ],
      }),
      JSON.stringify({
        __typename: "Metaobject",
        id: "gid://shopify/Metaobject/8802",
        type: "shopify--knowledge-base-fact",
        handle: "return-policy",
        capabilities: { publishable: { status: "ACTIVE" } },
        fields: [
          { key: "external_id", value: "fact-alpine-042" },
          { key: "question", value: "What is your return window?" },
          { key: "answer", value: "Returns are accepted within 30 days of delivery." },
        ],
      }),
    ].join("\n");
    readBulkJsonl(jsonl, "USD", drafts);
    assert.deepEqual(drafts.errors, []);

    const defDraft = drafts.extra.find((e) => e.kind === "metaobjectDefinition")!;
    assert.ok(defDraft);
    const defPreview = await shop.ok("POST", "/imports/records/preview", { kind: defDraft.kind, sourceId: defDraft.sourceId, data: defDraft.data });
    assert.equal(defPreview.action, "create");

    const options = { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), by: "test", record: false };
    const dryRun = await runImport(drafts, { ...options, dryRun: true });
    assert.deepEqual(dryRun.errors, []);
    assert.deepEqual(dryRun.counts.metaobjectDefinition, { create: 1 });
    assert.deepEqual(dryRun.counts.metaobject, { create: 1 });

    const created = await runImport(drafts, { ...options, dryRun: false });
    assert.deepEqual(created.errors, []);
    assert.deepEqual(created.counts.metaobjectDefinition, { create: 1 });
    assert.deepEqual(created.counts.metaobject, { create: 1 });

    const rerun = await runImport(drafts, { ...options, dryRun: false });
    assert.deepEqual(rerun.errors, []);
    assert.deepEqual(rerun.counts.metaobjectDefinition, { unchanged: 1 });
    assert.deepEqual(rerun.counts.metaobject, { unchanged: 1 });

    const resolved = await shop.ok("POST", "/imports/resolve-metafields", {
      fields: [{ namespace: "erp", key: "external_id", type: "id", value: "nw-ext-9901" }],
    });
    assert.deepEqual(resolved.fields, [{ namespace: "erp", key: "external_id", type: "id", value: "nw-ext-9901" }]);
    assert.deepEqual(resolved.skipped, []);
  } finally {
    await shop.dropAll();
  }
});
