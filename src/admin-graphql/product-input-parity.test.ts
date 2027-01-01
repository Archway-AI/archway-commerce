import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { govRequests, media, products, urlRedirects } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

describe("Admin GraphQL strict input parity (productCreate, productUpdate, productVariantsBulkUpdate, fulfillmentCreate)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("agql_input_parity");
  });
  after(async () => {
    await w.done();
  });

  async function gql(query: string, variables: Json = {}, opts: { key?: string; token?: string } = {}): Promise<Json> {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": opts.token ?? ADMIN_TOKEN,
        ...(opts.key ? { "idempotency-key": opts.key } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body;
  }

  const PRODUCT_CREATE = `mutation($product: ProductCreateInput, $media: [CreateMediaInput!]) {
    productCreate(product: $product, media: $media) {
      product {
        id handle title
        options { id name position values optionValues { id name hasVariants } }
        variants(first: 20) {
          nodes { id title price sku selectedOptions { name value } }
        }
        media(first: 10) { nodes { id alt } }
        featuredMedia { id }
        m1: metafield(namespace: "custom", key: "material") { id namespace key type value }
        m2: metafield(namespace: "custom", key: "weight_rating") { id namespace key type value }
        m3: metafield(namespace: "custom", key: "defined_code") { id namespace key type value }
      }
      shop { id }
      userErrors { field message code }
    }
  }`;

  const PRODUCT_UPDATE = `mutation($product: ProductUpdateInput, $media: [CreateMediaInput!], $identifier: ProductUpdateIdentifiers) {
    productUpdate(product: $product, media: $media, identifier: $identifier) {
      product {
        id handle title
        media(first: 10) { nodes { id alt } }
        featuredMedia { id }
        m1: metafield(namespace: "custom", key: "material") { id namespace key type value }
        m2: metafield(namespace: "custom", key: "care") { id namespace key type value }
      }
      userErrors { field message code }
    }
  }`;

  const VARIANTS_BULK_UPDATE = `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $media: [CreateMediaInput!], $allowPartialUpdates: Boolean) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, media: $media, allowPartialUpdates: $allowPartialUpdates) {
      product { id }
      productVariants {
        id price compareAtPrice taxable inventoryPolicy barcode
        barcodes(first: 5) { nodes { value } }
        media(first: 5) { nodes { id } }
        inventoryItem {
          id sku tracked requiresShipping
          unitCost { amount currencyCode }
          countryCodeOfOrigin provinceCodeOfOrigin harmonizedSystemCode
          countryHarmonizedSystemCodes(first: 10) { nodes { countryCode harmonizedSystemCode } }
          measurement { weight { value unit } }
        }
      }
      userErrors { field message code }
    }
  }`;

  const VARIANTS_BULK_CREATE = `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) {
      productVariants { id title price selectedOptions { name value } }
      userErrors { field message code }
    }
  }`;

  const FULFILLMENT_CREATE = `mutation($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) {
      fulfillment {
        id status totalQuantity
        trackingInfo(first: 5) { company number url }
      }
      userErrors { field message code }
    }
  }`;

  async function productCount() {
    const rows = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, w.shop.orgId));
    return rows.length;
  }

  test("productCreate wires productOptions and metafields end-to-end with Shopify 2024-04+ variant flow and replay", async () => {
    // Define one metafield definition so omitting `type` on productCreate works against definitions.
    const defRes = await gql(`mutation {
      metafieldDefinitionCreate(definition: {
        name: "Defined code"
        namespace: "custom"
        key: "defined_code"
        type: "single_line_text_field"
        ownerType: PRODUCT
      }) { userErrors { field message code } }
    }`);
    assert.deepEqual(defRes.data.metafieldDefinitionCreate.userErrors, []);

    const idemKey = `create-opts-${randomUUID()}`;
    const vars = {
      product: {
        title: "Studio Crewneck",
        productOptions: [
          { name: "Size", position: 1, values: [{ name: "S" }, { name: "M" }, { name: "L" }] },
          { name: "Color", position: 2, values: [{ name: "Black" }, { name: "White" }] },
        ],
        metafields: [
          { namespace: "custom", key: "material", type: "single_line_text_field", value: "Heavyweight Cotton" },
          { namespace: "custom", key: "weight_rating", type: "number_integer", value: "420" },
          { namespace: "custom", key: "defined_code", value: "CRW-01" },
        ],
      },
    };

    const created = (await gql(PRODUCT_CREATE, vars, { key: idemKey })).data.productCreate;
    assert.deepEqual(created.userErrors, []);
    const prod = created.product;
    assert.equal(prod.handle, "studio-crewneck");
    assert.deepEqual(
      prod.options.map((o: Json) => ({
        name: o.name,
        position: o.position,
        values: o.optionValues.map((v: Json) => [v.name, v.hasVariants]),
      })),
      [
        { name: "Size", position: 1, values: [["S", true], ["M", false], ["L", false]] },
        { name: "Color", position: 2, values: [["Black", true], ["White", false]] },
      ],
    );
    assert.equal(prod.variants.nodes.length, 1);
    assert.equal(prod.variants.nodes[0].title, "S / Black");
    assert.equal(prod.variants.nodes[0].price, "0.0");
    assert.deepEqual(prod.variants.nodes[0].selectedOptions, [
      { name: "Size", value: "S" },
      { name: "Color", value: "Black" },
    ]);
    assert.equal(prod.m1.value, "Heavyweight Cotton");
    assert.equal(prod.m2.value, "420");
    assert.equal(prod.m3.value, "CRW-01");

    // Idempotency-Key replay succeeds cleanly without tripping OPTION_ALREADY_EXISTS or creating a duplicate product.
    const replayed = (await gql(PRODUCT_CREATE, vars, { key: idemKey })).data.productCreate;
    assert.deepEqual(replayed.userErrors, []);
    assert.equal(replayed.product.id, prod.id);
    assert.equal(replayed.product.variants.nodes.length, 1);
    assert.equal(replayed.product.m1.value, "Heavyweight Cotton");

    // Verify governance ledger recorded cm.product.create, cm.product_options.edit, and cm.metafield.set.
    const ledger = await w.db.select({ action: govRequests.action }).from(govRequests).where(eq(govRequests.orgId, w.shop.orgId));
    const actions = new Set(ledger.map((r) => r.action));
    assert.ok(actions.has("cm.product.create"));
    assert.ok(actions.has("cm.product_options.edit"));
    assert.ok(actions.has("cm.metafield.set"));

    // Standard Shopify 2024-04+ 2-step flow: price initial variant + bulk-create additional variants.
    const firstVarId = prod.variants.nodes[0].id;
    const updFirst = (await gql(VARIANTS_BULK_UPDATE, {
      productId: prod.id,
      variants: [{ id: firstVarId, price: "68.00", inventoryItem: { sku: "CRW-S-BLK" } }],
    })).data.productVariantsBulkUpdate;
    assert.deepEqual(updFirst.userErrors, []);
    assert.equal(updFirst.productVariants[0].price, "68.0");
    assert.equal(updFirst.productVariants[0].inventoryItem.sku, "CRW-S-BLK");

    const addedVars = (await gql(VARIANTS_BULK_CREATE, {
      productId: prod.id,
      variants: [
        { optionValues: [{ optionName: "Size", name: "M" }, { optionName: "Color", name: "Black" }], price: "68.00" },
        { optionValues: [{ optionName: "Size", name: "S" }, { optionName: "Color", name: "White" }], price: "72.00" },
      ],
    })).data.productVariantsBulkCreate;
    assert.deepEqual(addedVars.userErrors, []);
    assert.deepEqual(addedVars.productVariants.map((v: Json) => v.title), ["M / Black", "S / White"]);
  });

  test("productCreate fails loud on unsupported schema fields and invalid options/metafields without creating orphan products", async () => {
    const before = await productCount();

    const unsupportedCases: [string, Json][] = [
      ["giftCard", { title: "Bad GC", giftCard: true }],
      ["requiresSellingPlan", { title: "Bad Sub", requiresSellingPlan: true }],
      ["templateSuffix", { title: "Bad Tpl", templateSuffix: "landing" }],
      ["giftCardTemplateSuffix", { title: "Bad GCTpl", giftCardTemplateSuffix: "holiday" }],
      ["combinedListingRole", { title: "Bad CL", combinedListingRole: "PARENT" }],
      ["claimOwnership", { title: "Bad Own", claimOwnership: { bundles: true } }],
    ];
    for (const [field, product] of unsupportedCases) {
      const res = (await gql(PRODUCT_CREATE, { product })).data.productCreate;
      assert.equal(res.product, null, `${field} should not create product`);
      assert.ok(res.userErrors.length >= 1, `${field} must return userErrors`);
      assert.deepEqual(res.userErrors[0].field, ["product", field]);
      assert.equal(res.userErrors[0].code, "INVALID");
    }

    // Invalid productOptions / metafields must also fail before creating a product.
    const invalidCases: [string, Json, string[]][] = [
      ["4 options", {
        title: "Too Many Opts",
        productOptions: ["A", "B", "C", "D"].map((name) => ({ name, values: [{ name: "1" }] })),
      }, ["product", "productOptions"]],
      ["linkedMetafield", {
        title: "Linked Opt",
        productOptions: [{ name: "Color", values: [{ name: "Red" }], linkedMetafield: { namespace: "shopify", key: "color" } }],
      }, ["product", "productOptions", "0", "linkedMetafield"]],
      ["linkedMetafieldValue", {
        title: "Linked Val",
        productOptions: [{ name: "Color", values: [{ name: "Red", linkedMetafieldValue: "red" }] }],
      }, ["product", "productOptions", "0", "values", "0", "linkedMetafieldValue"]],
      ["metafield id on create", {
        title: "Bad MF ID",
        metafields: [{ id: adminGid("Metafield", 999), namespace: "custom", key: "k", type: "single_line_text_field", value: "v" }],
      }, ["product", "metafields", "0", "id"]],
      ["metafield missing type", {
        title: "Missing MF Type",
        metafields: [{ namespace: "custom", key: "undefined_key", value: "v" }],
      }, ["product", "metafields", "0", "type"]],
      ["metafield bad int value", {
        title: "Bad MF Val",
        metafields: [{ namespace: "custom", key: "count", type: "number_integer", value: "not-an-int" }],
      }, ["product", "metafields", "0", "value"]],
    ];
    for (const [label, product, expectedField] of invalidCases) {
      const res = (await gql(PRODUCT_CREATE, { product })).data.productCreate;
      assert.equal(res.product, null, `${label} should not create product`);
      assert.ok(res.userErrors.length >= 1, `${label} must return userErrors`);
      assert.deepEqual(res.userErrors[0].field, expectedField, `${label}: ${JSON.stringify(res.userErrors)}`);
    }
    assert.equal(await productCount(), before, "failed productCreate calls must leave zero orphan products");

    // Default / null values for unsupported fields must succeed cleanly.
    const ok = (await gql(PRODUCT_CREATE, {
      product: {
        title: "Default Flags OK",
        giftCard: false,
        requiresSellingPlan: false,
        templateSuffix: null,
        giftCardTemplateSuffix: "",
        combinedListingRole: null,
        claimOwnership: { bundles: false },
      },
    })).data.productCreate;
    assert.deepEqual(ok.userErrors, []);
    assert.equal(ok.product.handle, "default-flags-ok");
  });

  test("productUpdate wires metafields, redirectNewHandle, media append without position collision, and fails loud on unsupported fields", async () => {
    const created = (await gql(PRODUCT_CREATE, {
      product: {
        title: "Linen Shirt",
        handle: "linen-shirt-v1",
        metafields: [{ namespace: "custom", key: "material", type: "single_line_text_field", value: "Flax" }],
      },
      media: [
        { originalSource: "https://cdn.example.test/linen-0.jpg", alt: "Front", mediaContentType: "IMAGE" },
        { originalSource: "https://cdn.example.test/linen-1.jpg", alt: "Back", mediaContentType: "IMAGE" },
      ],
    })).data.productCreate;
    assert.deepEqual(created.userErrors, []);
    const productId = created.product.id;
    const materialMfId = created.product.m1.id;
    const [img0, img1] = created.product.media.nodes;

    // 1. Update handle with redirectNewHandle: true + update existing metafield by id + add new metafield + append 2 new media items.
    const idemKey = `upd-redirect-${randomUUID()}`;
    const updVars = {
      product: {
        id: productId,
        handle: "linen-shirt-v2",
        redirectNewHandle: true,
        metafields: [
          { id: materialMfId, value: "Belgian Linen" },
          { namespace: "custom", key: "care", type: "single_line_text_field", value: "Cold wash" },
        ],
      },
      media: [
        { originalSource: "https://cdn.example.test/linen-2.jpg", alt: "Detail", mediaContentType: "IMAGE" },
        { originalSource: "https://cdn.example.test/linen-3.jpg", alt: "Tag", mediaContentType: "IMAGE" },
      ],
    };
    const updated = (await gql(PRODUCT_UPDATE, updVars, { key: idemKey })).data.productUpdate;
    assert.deepEqual(updated.userErrors, []);
    assert.equal(updated.product.handle, "linen-shirt-v2");
    assert.equal(updated.product.m1.value, "Belgian Linen");
    assert.equal(updated.product.m2.value, "Cold wash");

    // Verify media append order and exact DB positions (0, 1, 2, 3 — no collision at position 0!).
    assert.equal(updated.product.media.nodes.length, 4);
    assert.equal(updated.product.media.nodes[0].id, img0.id);
    assert.equal(updated.product.media.nodes[1].id, img1.id);
    assert.equal(updated.product.media.nodes[2].alt, "Detail");
    assert.equal(updated.product.media.nodes[3].alt, "Tag");
    assert.equal(updated.product.featuredMedia.id, img0.id, "featuredMedia must stay at position 0");

    const [prodRow] = await w.db.select({ id: products.id }).from(products)
      .where(and(eq(products.orgId, w.shop.orgId), eq(products.handle, "linen-shirt-v2")));
    const mediaRows = await w.db.select({ url: media.url, position: media.position }).from(media)
      .where(and(eq(media.orgId, w.shop.orgId), eq(media.productId, prodRow.id)))
      .orderBy(asc(media.position));
    assert.deepEqual(mediaRows.map((m) => m.position), [0, 1, 2, 3]);
    assert.deepEqual(mediaRows.map((m) => m.url), [
      "https://cdn.example.test/linen-0.jpg",
      "https://cdn.example.test/linen-1.jpg",
      "https://cdn.example.test/linen-2.jpg",
      "https://cdn.example.test/linen-3.jpg",
    ]);

    // Updating an existing media URL's alt preserves its position without colliding at 0.
    const altUpdated = (await gql(PRODUCT_UPDATE, {
      product: { id: productId },
      media: [{ originalSource: "https://cdn.example.test/linen-1.jpg", alt: "Back Updated", mediaContentType: "IMAGE" }],
    })).data.productUpdate;
    assert.deepEqual(altUpdated.userErrors, []);
    assert.equal(altUpdated.product.media.nodes[1].id, img1.id);
    assert.equal(altUpdated.product.media.nodes[1].alt, "Back Updated");
    assert.equal(altUpdated.product.featuredMedia.id, img0.id);

    // Verify governed redirect /products/linen-shirt-v1 -> /products/linen-shirt-v2 exists.
    const redirRead = await gql(`query { urlRedirects(first: 10, query: "path:/products/linen-shirt-v1") { nodes { path target } } }`);
    assert.deepEqual(redirRead.data.urlRedirects.nodes, [{ path: "/products/linen-shirt-v1", target: "/products/linen-shirt-v2" }]);

    // Idempotent retry replays cleanly without duplicate redirect error.
    const replayed = (await gql(PRODUCT_UPDATE, updVars, { key: idemKey })).data.productUpdate;
    assert.deepEqual(replayed.userErrors, []);
    assert.equal(replayed.product.handle, "linen-shirt-v2");

    // 2. redirectNewHandle: true when redirect for old path ALREADY exists handles gracefully!
    const preExisting = await gql(`mutation {
      urlRedirectCreate(urlRedirect: { path: "/products/linen-shirt-v2", target: "/products/custom-landing" }) {
        urlRedirect { id } userErrors { message }
      }
    }`);
    assert.deepEqual(preExisting.data.urlRedirectCreate.userErrors, []);
    const conflictSafe = (await gql(PRODUCT_UPDATE, {
      product: { id: productId, handle: "linen-shirt-v3", redirectNewHandle: true },
    })).data.productUpdate;
    assert.deepEqual(conflictSafe.userErrors, []);
    assert.equal(conflictSafe.product.handle, "linen-shirt-v3");

    // 3. redirectNewHandle: true when handle does NOT change creates no self-loop redirect.
    const sameHandle = (await gql(PRODUCT_UPDATE, {
      product: { id: productId, handle: "linen-shirt-v3", redirectNewHandle: true },
    })).data.productUpdate;
    assert.deepEqual(sameHandle.userErrors, []);
    const selfRows = await w.db.select().from(urlRedirects)
      .where(and(eq(urlRedirects.orgId, w.shop.orgId), eq(urlRedirects.path, "/products/linen-shirt-v3")));
    assert.equal(selfRows.length, 0);

    // 4. redirectNewHandle: false creates NO redirect on handle change.
    const noRedir = (await gql(PRODUCT_UPDATE, {
      product: { id: productId, handle: "linen-shirt-v4", redirectNewHandle: false },
    })).data.productUpdate;
    assert.deepEqual(noRedir.userErrors, []);
    const noRedirRows = await w.db.select().from(urlRedirects)
      .where(and(eq(urlRedirects.orgId, w.shop.orgId), eq(urlRedirects.path, "/products/linen-shirt-v3")));
    assert.equal(noRedirRows.length, 0);

    // 5. Unsupported fields on productUpdate fail loud without modifying the product.
    const unsupportedUpdates: [string, Json][] = [
      ["requiresSellingPlan", { id: productId, title: "Should Not Save", requiresSellingPlan: true }],
      ["templateSuffix", { id: productId, title: "Should Not Save", templateSuffix: "editorial" }],
      ["giftCardTemplateSuffix", { id: productId, title: "Should Not Save", giftCardTemplateSuffix: "gift" }],
      ["deleteConflictingConstrainedMetafields", { id: productId, title: "Should Not Save", deleteConflictingConstrainedMetafields: true }],
    ];
    for (const [field, product] of unsupportedUpdates) {
      const res = (await gql(PRODUCT_UPDATE, { product })).data.productUpdate;
      assert.equal(res.product, null, `${field} should fail`);
      assert.ok(res.userErrors.length >= 1, `${field} must return userErrors`);
      assert.deepEqual(res.userErrors[0].field, ["product", field]);
      assert.equal(res.userErrors[0].code, "INVALID");
    }
    const afterFailed = await gql(`query($id: ID!) { product(id: $id) { title } }`, { id: productId });
    assert.equal(afterFailed.data.product.title, "Linen Shirt");

    // Explicit default deleteConflictingConstrainedMetafields: false succeeds cleanly.
    const withDefault = (await gql(PRODUCT_UPDATE, {
      product: { id: productId, title: "Linen Shirt Updated", deleteConflictingConstrainedMetafields: false },
    })).data.productUpdate;
    assert.deepEqual(withDefault.userErrors, []);
    assert.equal(withDefault.product.title, "Linen Shirt Updated");
  });

  test("productVariantsBulkUpdate wires inventoryItem fields, mediaId, barcode clearing, and fails loud on unsupported fields", async () => {
    const prod = (await gql(PRODUCT_CREATE, {
      product: {
        title: "Bulk Parity Jacket",
        productOptions: [{ name: "Size", values: [{ name: "S" }, { name: "M" }] }],
      },
      media: [{ originalSource: "https://cdn.example.test/jacket.jpg", alt: "Jacket", mediaContentType: "IMAGE" }],
    })).data.productCreate.product;
    const otherProd = (await gql(PRODUCT_CREATE, {
      product: { title: "Other Product" },
      media: [{ originalSource: "https://cdn.example.test/other.jpg", alt: "Other", mediaContentType: "IMAGE" }],
    })).data.productCreate.product;

    const addM = (await gql(VARIANTS_BULK_CREATE, {
      productId: prod.id,
      variants: [{ optionValues: [{ optionName: "Size", name: "M" }], price: "95.00" }],
    })).data.productVariantsBulkCreate;
    assert.deepEqual(addM.userErrors, []);

    const v1 = prod.variants.nodes[0].id;
    const v2 = addM.productVariants[0].id;
    const mediaId = prod.media.nodes[0].id;
    const foreignMediaId = otherProd.media.nodes[0].id;

    // 1. Wire all inventoryItem fields, mediaId, and single barcode.
    const populated = (await gql(VARIANTS_BULK_UPDATE, {
      productId: prod.id,
      variants: [{
        id: v1,
        price: "120.00",
        mediaId,
        barcodes: [{ value: "BC-JACKET-S" }],
        inventoryItem: {
          sku: "JKT-S",
          tracked: true,
          requiresShipping: true,
          cost: "42.50",
          countryCodeOfOrigin: "IT",
          provinceCodeOfOrigin: "MI",
          harmonizedSystemCode: "620193",
          countryHarmonizedSystemCodes: [
            { countryCode: "US", harmonizedSystemCode: "62019320" },
            { countryCode: "CA", harmonizedSystemCode: "6201930010" },
          ],
          measurement: { weight: { value: 1.25, unit: "KILOGRAMS" } },
        },
      }],
    })).data.productVariantsBulkUpdate;
    assert.deepEqual(populated.userErrors, []);
    const updated1 = populated.productVariants[0];
    assert.equal(updated1.price, "120.0");
    assert.equal(updated1.barcode, "BC-JACKET-S");
    assert.deepEqual(updated1.media.nodes, [{ id: mediaId }]);
    assert.equal(updated1.inventoryItem.sku, "JKT-S");
    assert.deepEqual(updated1.inventoryItem.unitCost, { amount: "42.5", currencyCode: "CAD" });
    assert.equal(updated1.inventoryItem.countryCodeOfOrigin, "IT");
    assert.equal(updated1.inventoryItem.provinceCodeOfOrigin, "MI");
    assert.equal(updated1.inventoryItem.harmonizedSystemCode, "620193");
    assert.deepEqual(updated1.inventoryItem.countryHarmonizedSystemCodes.nodes, [
      { countryCode: "CA", harmonizedSystemCode: "6201930010" },
      { countryCode: "US", harmonizedSystemCode: "62019320" },
    ]);
    assert.deepEqual(updated1.inventoryItem.measurement.weight, { value: 1250, unit: "GRAMS" });

    // 2. Clear weight (measurement: { weight: null }), cost, customs, mediaId, and barcodes: [].
    const cleared = (await gql(VARIANTS_BULK_UPDATE, {
      productId: prod.id,
      variants: [{
        id: v1,
        mediaId: null,
        barcodes: [],
        inventoryItem: {
          cost: null,
          countryCodeOfOrigin: null,
          provinceCodeOfOrigin: null,
          harmonizedSystemCode: null,
          countryHarmonizedSystemCodes: [],
          measurement: { weight: null },
        },
      }],
    })).data.productVariantsBulkUpdate;
    assert.deepEqual(cleared.userErrors, []);
    const cleared1 = cleared.productVariants[0];
    assert.equal(cleared1.barcode, null);
    assert.deepEqual(cleared1.barcodes.nodes, []);
    assert.deepEqual(cleared1.media.nodes, []);
    assert.equal(cleared1.inventoryItem.unitCost, null);
    assert.equal(cleared1.inventoryItem.countryCodeOfOrigin, null);
    assert.equal(cleared1.inventoryItem.provinceCodeOfOrigin, null);
    assert.equal(cleared1.inventoryItem.harmonizedSystemCode, null);
    assert.deepEqual(cleared1.inventoryItem.countryHarmonizedSystemCodes.nodes, []);
    assert.equal(cleared1.inventoryItem.measurement.weight, null);

    // 3. Reject >1 barcodes, typed barcode, blank barcode, negative weight (including small negative -0.001), negative cost, foreign/wrong-type mediaId, shippingPackageId.
    const validationCases: [string, Json, string, string[]][] = [
      ["barcodes.length > 1", { id: v1, barcodes: [{ value: "A" }, { value: "B" }] }, "TOO_MANY_BARCODES", ["variants", "0", "barcodes"]],
      ["typed barcode", { id: v1, barcodes: [{ value: "123456", type: "UPC" }] }, "INVALID_BARCODE_TYPE", ["variants", "0", "barcodes", "0", "type"]],
      ["blank barcode", { id: v1, barcodes: [{ value: "   " }] }, "BLANK_BARCODE_VALUE", ["variants", "0", "barcodes", "0", "value"]],
      ["negative weight -5", { id: v1, inventoryItem: { measurement: { weight: { value: -5, unit: "GRAMS" } } } }, "INVALID_VALUE", ["variants", "0", "inventoryItem", "measurement", "weight"]],
      ["tiny negative weight -0.001", { id: v1, inventoryItem: { measurement: { weight: { value: -0.001, unit: "GRAMS" } } } }, "INVALID_VALUE", ["variants", "0", "inventoryItem", "measurement", "weight"]],
      ["negative cost", { id: v1, inventoryItem: { cost: "-1.00" } }, "NEGATIVE_PRICE_VALUE", ["variants", "0", "inventoryItem", "cost"]],
      ["shippingPackageId", { id: v1, inventoryItem: { measurement: { shippingPackageId: adminGid("ShippingPackage", 1) } } }, "INVALID_INPUT", ["variants", "0", "inventoryItem", "measurement", "shippingPackageId"]],
      ["foreign mediaId", { id: v1, mediaId: foreignMediaId }, "MUST_BE_FOR_THIS_PRODUCT", ["variants", "0", "mediaId"]],
      ["wrong media typename", { id: v1, mediaId: mediaId.replace("MediaImage", "Video") }, "MUST_BE_FOR_THIS_PRODUCT", ["variants", "0", "mediaId"]],
    ];
    for (const [label, variantInput, expectedCode, expectedField] of validationCases) {
      const res = (await gql(VARIANTS_BULK_UPDATE, {
        productId: prod.id,
        variants: [variantInput, { id: v2, inventoryItem: { sku: "SHOULD-NOT-APPLY" } }],
      })).data.productVariantsBulkUpdate;
      assert.equal(res.productVariants, null, `${label} must abort batch when allowPartialUpdates is false`);
      assert.equal(res.userErrors[0].code, expectedCode, `${label}: ${JSON.stringify(res.userErrors)}`);
      assert.deepEqual(res.userErrors[0].field, expectedField, `${label}: ${JSON.stringify(res.userErrors)}`);
    }

    // 4. Fail loud on every unsupported ProductVariantsBulkInput field (+ top-level media).
    const unsupportedBulkCases: [string, Json][] = [
      ["optionValues", { optionValues: [{ optionName: "Size", name: "L" }] }],
      ["metafields", { metafields: [{ namespace: "custom", key: "k", type: "single_line_text_field", value: "v" }] }],
      ["inventoryQuantities", { inventoryQuantities: [{ availableQuantity: 5, locationId: adminGid("Location", w.shop.locationId) }] }],
      ["quantityAdjustments", { quantityAdjustments: [{ adjustment: 1, locationId: adminGid("Location", w.shop.locationId) }] }],
      ["taxCode", { taxCode: "P0000000" }],
      ["mediaSrc", { mediaSrc: ["https://cdn.example.test/extra.jpg"] }],
      ["unitPriceMeasurement", { unitPriceMeasurement: { quantityValue: 1, quantityUnit: "KG", referenceValue: 1, referenceUnit: "KG" } }],
      ["showUnitPrice", { showUnitPrice: true }],
      ["requiresComponents", { requiresComponents: true }],
      ["published", { published: false }],
    ];
    for (const [field, extra] of unsupportedBulkCases) {
      const res = (await gql(VARIANTS_BULK_UPDATE, {
        productId: prod.id,
        variants: [{ id: v1, ...extra }, { id: v2, inventoryItem: { sku: "SHOULD-NOT-APPLY" } }],
      })).data.productVariantsBulkUpdate;
      assert.equal(res.productVariants, null, `${field} must abort batch`);
      assert.ok(res.userErrors.length >= 1, `${field} must return userErrors`);
      assert.deepEqual(res.userErrors[0].field, ["variants", "0", field], `${field}: ${JSON.stringify(res.userErrors)}`);
    }

    // Top-level media argument also fails loud.
    const topMedia = (await gql(VARIANTS_BULK_UPDATE, {
      productId: prod.id,
      variants: [{ id: v1, taxable: false }],
      media: [{ originalSource: "https://cdn.example.test/new.jpg", mediaContentType: "IMAGE" }],
    })).data.productVariantsBulkUpdate;
    assert.equal(topMedia.productVariants, null);
    assert.deepEqual(topMedia.userErrors[0].field, ["media"]);
    assert.equal(topMedia.userErrors[0].code, "INVALID_INPUT");

    // Verify v2 was NEVER mutated by any of the aborted batches above.
    const checkV2 = await gql(`query($id: ID!) { node(id: $id) { ... on ProductVariant { sku } } }`, { id: v2 });
    assert.equal(checkV2.data.node.sku, null);

    // allowPartialUpdates: true applies v2 while reporting unsupported field on v1.
    const partial = (await gql(VARIANTS_BULK_UPDATE, {
      productId: prod.id,
      allowPartialUpdates: true,
      variants: [{ id: v1, taxCode: "P0000000" }, { id: v2, inventoryItem: { sku: "JKT-M" } }],
    })).data.productVariantsBulkUpdate;
    assert.equal(partial.userErrors.length, 1);
    assert.deepEqual(partial.userErrors[0].field, ["variants", "0", "taxCode"]);
    assert.equal(partial.productVariants.length, 1);
    assert.equal(partial.productVariants[0].id, v2);
    assert.equal(partial.productVariants[0].inventoryItem.sku, "JKT-M");
  });

  test("fulfillmentCreate fails loud on originAddress and multiple tracking numbers/urls while accepting single tracking entries", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    const orderGid = adminGid("Order", order.legacyId);
    const foQuery = await gql(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id } } } }`, { id: orderGid });
    const foId = foQuery.data.order.fulfillmentOrders.nodes[0].id;

    // 1. originAddress fails loud.
    const badOrigin = (await gql(FULFILLMENT_CREATE, {
      fulfillment: {
        originAddress: { countryCode: "US", city: "Austin", provinceCode: "TX", zip: "78701" },
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
      },
    })).data.fulfillmentCreate;
    assert.equal(badOrigin.fulfillment, null);
    assert.deepEqual(badOrigin.userErrors[0].field, ["fulfillment", "originAddress"]);
    assert.equal(badOrigin.userErrors[0].code, "INVALID");

    // 2. trackingInfo.numbers.length > 1 fails loud.
    const multiNums = (await gql(FULFILLMENT_CREATE, {
      fulfillment: {
        trackingInfo: { company: "UPS", numbers: ["1Z111", "1Z222"] },
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
      },
    })).data.fulfillmentCreate;
    assert.equal(multiNums.fulfillment, null);
    assert.deepEqual(multiNums.userErrors[0].field, ["fulfillment", "trackingInfo", "numbers"]);
    assert.equal(multiNums.userErrors[0].code, "INVALID");

    // 3. trackingInfo.urls.length > 1 fails loud.
    const multiUrls = (await gql(FULFILLMENT_CREATE, {
      fulfillment: {
        trackingInfo: { company: "UPS", urls: ["https://track.example.test/1", "https://track.example.test/2"] },
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
      },
    })).data.fulfillmentCreate;
    assert.equal(multiUrls.fulfillment, null);
    assert.deepEqual(multiUrls.userErrors[0].field, ["fulfillment", "trackingInfo", "urls"]);
    assert.equal(multiUrls.userErrors[0].code, "INVALID");

    // 4. Conflicting singular + plural tracking fields fail loud.
    const conflicting = (await gql(FULFILLMENT_CREATE, {
      fulfillment: {
        trackingInfo: { number: "1Z111", numbers: ["1Z222"], url: "https://track.example.test/1", urls: ["https://track.example.test/2"] },
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
      },
    })).data.fulfillmentCreate;
    assert.equal(conflicting.fulfillment, null);
    assert.equal(conflicting.userErrors.length, 2);

    // Confirm zero fulfillments were created by any of the rejected requests.
    const countBefore = (await w.t.pool.query(
      "select count(*)::int as n from base.cm__fulfillments where org_id = $1 and order_id = $2",
      [w.shop.orgId, order.id],
    )).rows[0].n;
    assert.equal(countBefore, 0);

    // 5. Single-element numbers + urls succeeds cleanly.
    const valid = (await gql(FULFILLMENT_CREATE, {
      fulfillment: {
        trackingInfo: { company: "UPS", numbers: ["1ZSINGLE"], urls: ["https://track.example.test/single"] },
        notifyCustomer: false,
        lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: foId }],
      },
    })).data.fulfillmentCreate;
    assert.deepEqual(valid.userErrors, []);
    assert.equal(valid.fulfillment.status, "SUCCESS");
    assert.equal(valid.fulfillment.totalQuantity, 2);
    assert.deepEqual(valid.fulfillment.trackingInfo, [{
      company: "UPS",
      number: "1ZSINGLE",
      url: "https://track.example.test/single",
    }]);
  });
});
