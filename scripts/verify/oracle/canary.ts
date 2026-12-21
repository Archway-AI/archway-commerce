// The canary export: a Shopify export with a unique canary string in every string field a person's details could reach, in every shape
// src/importer reads (Admin GraphQL bulk JSONL, src/importer/bulk.ts) and in Shopify's REST JSON names for the same records. It also holds names
// inside free text, unicode and two-letter names, an email split into words, phone numbers in several formats, line-item properties whose name
// starts with "_", unknown extra keys on every record, a customer metafield in a separate REST file, capability URLs and checkout tokens.
//
// Each canary is "qx<n>z" inside a realistic value ("Rosalind Qx12z", "qx13z@gmail.com"). The letters q, x and z never occur in a token (tokens are
// a prefix and hex digits), so finding "qx<n>z" in the output, in any case, is a leak. Two-letter and CJK names and phone digits cannot carry a
// marker; they are listed in `exact` (a string leaf equal to one, or a word equal to one, is a leak) and `digits` (a digit run in the output).
//
// The catalog (product and variant titles, handles, SKUs, vendor, product type, option names and values) and the ids, dates, amounts, enums and
// codes on the keep-list are business data: the canary export gives them ordinary values and the test checks they come out unchanged.
import type { ExportFile } from "./anonymize.ts";

type J = Record<string, any>;

/** `atKey`: a leaf under that key (anywhere) whose value, as a string, equals the original is a survivor (short numbers cannot carry a marker). */
export type CanaryExport = { files: ExportFile[]; canaries: string[]; exact: string[]; digits: string[]; atKey: [string, string][] };

export function canaryExport(): CanaryExport {
  let n = 0;
  const canaries: string[] = [];
  /** A new canary inside `template`, where "#" stands for the marker. */
  const c = (template = "#"): string => { const marker = `qx${++n}z`; canaries.push(marker); return template.replace("#", marker); };
  const exact = ["Al", "李娜", "Bo"];
  const digits = ["4155550142", "2025550177", "442079460958", "33142685300"];
  const atKey: [string, string][] = [];
  let seq = 0;
  /** The PR #91 round 2 reviewer's attacks, on one record: personal numbers under keys no rule names, a child's date of birth, names in enum
   * keys, digits under account and userId, card expiry numbers, a phone written as a decimal, and an object key holding a name. */
  const attacks = (rest = false): Record<string, any> => {
    const n = ++seq;
    const phone = (base: number) => { const v = base + n; digits.push(String(v)); return v; };
    const lastFour = 7300 + n, month = 1 + (n % 12), year = 2040 + n;
    atKey.push(["lastFour", String(lastFour)], [rest ? "exp_month" : "expirationMonth", String(month)], [rest ? "exp_year" : "expirationYear", String(year)], ["callback", `555.01${40 + n}`]);
    const dob = `20${10 + (n % 9)}-0${1 + (n % 9)}-1${n % 10}`;
    exact.push(dob);
    const account = `98765${String(432100 + n)}`, user = `41555${String(50100 + n)}`;
    digits.push(account, user);
    return {
      mobile: phone(4155550000), tel: phone(2025550000), contact: phone(3125550000), postal: phone(902100000), postcode: phone(100010000), lastFour,
      childDob: dob, status: c("#"), kind: c("#").toUpperCase(), type: c("#"), sort_order: c("#"), source_name: c("#"), gateway: c("#"), state: c("#"),
      account, userId: user, callback: `555.01${40 + n}`, [rest ? "exp_month" : "expirationMonth"]: month, [rest ? "exp_year" : "expirationYear"]: year,
      [c("# Quillfeather's key")]: "yes",
    };
  };
  const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" }, presentmentMoney: { amount, currencyCode: "USD" } });

  const gqlAddress = () => ({
    firstName: c("Rosalind #"), lastName: c("#-Ångström"), name: c("Rosalind #"), address1: c("# Evergreen Terrace"), address2: c("Flat 2, c/o #"),
    city: c("Spring#"), zip: c("# 49007"), province: c("Illi#"), provinceCode: "IL", country: c("United #"), countryCodeV2: "US", company: c("# Holdings"),
    phone: "+1 (415) 555-0142", formatted: [c("# Evergreen"), c("Spring# IL")], formattedArea: c("Spring#, IL"), latitude: 41.1, longitude: -87.2, extraNote: c("door code # 1234"),
  });
  const restAddress = () => ({
    first_name: c("Rosalind #"), last_name: c("#"), name: c("# Quack"), address1: c("# Main St"), address2: c("Apt #"), city: c("#ville"), zip: c("#-10234"),
    province: c("New #"), province_code: "NY", country: c("#land"), country_code: "US", country_name: c("United #"), company: c("# LLC"), phone: "202-555-0177", latitude: 40.7, longitude: -74.0,
  });

  const giftTag = c("gift-for-#");
  const bulk: J[] = [
    // Catalog: business data, unchanged; only its free-text fields hold canaries.
    { id: "gid://shopify/Product/1", __typename: "Product", handle: "rose-gold-necklace", title: "Rose Gold Necklace", vendor: "Archway Goods", productType: "Jewelry", status: "ACTIVE",
      descriptionHtml: c("<p>Made for #</p>"), tags: [giftTag], seo: { title: c("# special"), description: c("SEO #") }, unknownField: c("# extra"), createdAt: "2025-01-02T03:04:05Z" },
    { id: "gid://shopify/ProductVariant/11", __parentId: "gid://shopify/Product/1", title: "Rose / Small", sku: "ROSE-GOLD-01", barcode: "0123456789012", price: "120.00", compareAtPrice: "150.00",
      inventoryQuantity: 7, inventoryPolicy: "DENY", selectedOptions: [{ name: "Color", value: "Rose" }, { name: "Size", value: "Small" }], inventoryItem: { tracked: true }, extra: c("# variant note") },
    { id: "gid://shopify/Metafield/12", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "engraving_example", type: "single_line_text_field", value: c("For # with love") },
    { id: "gid://shopify/Metafield/13", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "weight_g", type: "number_integer", value: "12" },
    { id: "gid://shopify/Collection/2", __typename: "Collection", handle: "jewelry", title: "Jewelry", descriptionHtml: c("Curated by #"), sortOrder: "BEST_SELLING",
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "VENDOR", relation: "EQUALS", condition: "Archway Goods" }] }, products: { nodes: [{ id: "gid://shopify/Product/1", handle: "rose-gold-necklace" }] } },

    // A customer with every GraphQL field, two-letter and CJK names in tags, and a metafield child.
    { ...attacks(), id: "gid://shopify/Customer/7", __typename: "Customer", firstName: "Al", lastName: "李娜", displayName: c("Al #"), email: c("#@gmail.com"), phone: "+44 20 7946 0958",
      note: c("VIP: call # before delivery; email her at #.private at gmail dot com"), tags: ["VIP", "Al", "李娜", c("#"), "Bo"], state: "ENABLED", locale: "en",
      defaultEmailAddress: { emailAddress: c("#@example.org"), marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" },
      defaultPhoneNumber: { phoneNumber: "+33 1 42 68 53 00", marketingState: "NOT_SUBSCRIBED" },
      emailMarketingConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2025-02-01T00:00:00Z" },
      defaultAddress: gqlAddress(), addresses: [gqlAddress()], dateOfBirth: "1971-07-04", numberOfOrders: "2", amountSpent: { amount: "240.00", currencyCode: "USD" },
      multipassIdentifier: c("mp-#"), giftMessage: c("To Emma # Carter, from Grandma Rose"), createdAt: "2025-01-05T00:00:00Z", unknownObject: { nested: c("# nested"), alias: c("Bea #") } },
    { id: "gid://shopify/Metafield/71", __parentId: "gid://shopify/Customer/7", namespace: "custom", key: "nickname", type: "single_line_text_field", value: c("Billie #") },
    { id: "gid://shopify/Metafield/72", __parentId: "gid://shopify/Customer/7", namespace: "kids", key: "child_birthday", type: "date", value: "2017-12-02" },
    { id: "gid://shopify/Metafield/73", __parentId: "gid://shopify/Customer/7", namespace: "custom", key: c("#_birthday"), type: "date", value: "2016-03-09" },

    // An order with every child the importer reads.
    { id: "gid://shopify/Order/9", __typename: "Order", name: "#10234", number: 10234, email: c("#@icloud.com"), phone: "(415) 555 0142", note: c("Gift wrap for #"),
      customer: { id: "gid://shopify/Customer/7", firstName: "Al", email: c("#@gmail.com") }, displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED",
      currencyCode: "USD", presentmentCurrencyCode: "USD", taxesIncluded: false, processedAt: "2025-10-02T14:05:00-04:00", createdAt: "2025-10-02T14:05:00-04:00", cancelledAt: null,
      totalPriceSet: money("130.00"), totalTaxSet: money("10.00"), totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"), currentTotalPriceSet: money("130.00"),
      totalRefundedSet: money("0.00"), netPaymentSet: money("130.00"), totalOutstandingSet: money("0.00"),
      discountCodes: ["ROSALIND", c("#VIP")], tags: ["Subscription", c("#-account")], shippingAddress: gqlAddress(), billingAddress: gqlAddress(),
      customAttributes: [{ key: "Gift from", value: c("Grandma #") }, { key: "_personalization_name", value: c("Theodora #") }, { key: c("note for #"), value: "yes" }],
      clientIp: "198.51.100.23", landingPageUrl: c("https://shop.example/products/#?ref=#x"), referrerUrl: c("https://mail.example/#/inbox?u=#y"), sourceName: "580111",
      statusPageUrl: c("https://shop.example/123/orders/abc#def/authenticate?key=#k"), customerLocale: "en-US", poNumber: c("PO-#"),
      clientDetails: { browserIp: "198.51.100.23", userAgent: c("Mozilla/5.0 #"), acceptLanguage: "en-US" }, giftMessage: c("Happy birthday Emma # Carter"), confirmationNumber: c("#CONF"), ...attacks() },
    { id: "gid://shopify/LineItem/91", __parentId: "gid://shopify/Order/9", title: "Rose Gold Necklace", variantTitle: "Rose / Small", name: "Rose Gold Necklace - Rose / Small", sku: "ROSE-GOLD-01",
      vendor: "Archway Goods", quantity: 1, originalUnitPriceSet: money("120.00"), isGiftCard: false,
      customAttributes: [{ key: "Engraving", value: c("For #") }, { key: "_engrave_name", value: c("Mira #") }, { key: "_bundle_id", value: c("bundle-#") }, { key: "Child birthday", value: "2019-04-17" }, { key: "Child name", value: "Qzgracelyn" }],
      discountAllocations: [{ allocatedAmountSet: money("0.00") }], taxLines: [{ title: c("# tax"), rate: 0.0833, priceSet: money("10.00") }], extra: c("# line note"), ...attacks() },
    { id: "gid://shopify/LineItem/92", __parentId: "gid://shopify/Order/9", title: c("Custom portrait of #"), variantTitle: c("# edition"), name: c("Portrait #"), sku: "CUSTOM-1", quantity: 1, originalUnitPriceSet: money("10.00") },
    { id: "gid://shopify/Refund/93", __parentId: "gid://shopify/Order/9", note: c("Refund asked by #"), createdAt: "2025-10-09T12:00:00Z", totalRefundedSet: money("0.00"),
      refundLineItems: { nodes: [{ quantity: 1, restockType: "RETURN", subtotalSet: money("0.00"), lineItem: { id: "gid://shopify/LineItem/91" } }] } },
    { id: "gid://shopify/Return/94", __parentId: "gid://shopify/Order/9", status: "OPEN", createdAt: "2025-10-10T00:00:00Z", note: c("Return: # says too small"),
      returnLineItems: { nodes: [{ quantity: 1, returnReason: "SIZE_TOO_SMALL", returnReasonNote: c("# wanted bigger"), customerNote: c("Love, #") }] } },
    { id: "gid://shopify/Fulfillment/95", __parentId: "gid://shopify/Order/9", status: "SUCCESS", createdAt: "2025-10-03T00:00:00Z",
      trackingInfo: [{ company: c("# Couriers"), number: c("1Z#999"), url: c("https://track.example/1Z#/detail?n=#q") }], fulfillmentLineItems: { nodes: [{ quantity: 1, lineItem: { id: "gid://shopify/LineItem/91" } }] } },
    { id: "gid://shopify/ShippingLine/96", __parentId: "gid://shopify/Order/9", title: c("Hand delivery to #"), code: c("#-courier"), source: "shopify", originalPriceSet: money("0.00"), taxLines: [] },
    { ...attacks(), id: "gid://shopify/OrderTransaction/97", __parentId: "gid://shopify/Order/9", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: money("130.00"),
      paymentId: c("pi_#abc"), authorizationCode: c("AUTH#"), receiptJson: JSON.stringify({ charge: c("ch_#"), billing_details: { name: c("Rosalind #"), email: c("#@pay.example") }, card: { last4: "4242" } }),
      paymentDetails: { __typename: "CardPaymentDetails", company: "Visa", number: c("•••• #"), name: c("# Cardholder"), bin: "424242", expirationMonth: 7, expirationYear: 2031 }, processedAt: "2025-10-02T14:05:00Z", extra: c("# txn") },
    { id: "gid://shopify/Metafield/98", __parentId: "gid://shopify/Order/9", namespace: "custom", key: "gift_message", type: "multi_line_text_field", value: c("From # with love") },
    { id: "gid://shopify/OrderEditAgreement/99", __parentId: "gid://shopify/Order/9", happenedAt: "2025-10-04T00:00:00Z", reason: c("Asked by #"), user: { name: c("Staff #") } },

    { id: "gid://shopify/DraftOrder/3", __typename: "DraftOrder", name: "#D3", displayFinancialStatus: "pa\u0131d", email: c("#@draft.example"), note: c("Draft for #"), invoiceUrl: c("https://shop.example/invoices/#"), shippingAddress: gqlAddress() },
    { id: "gid://shopify/DiscountCodeNode/6", codeDiscount: { __typename: "DiscountCodeBasic", title: c("# friends"), summary: c("For #"), status: "ACTIVE", startsAt: "2025-01-01T00:00:00Z", discountClasses: ["ORDER"],
      codes: { nodes: [{ code: "ROSALIND" }, { code: c("#VIP") }] } } },
    { id: "gid://shopify/GiftCard/5", code: c("GC#9876"), lastCharacters: "9876", maskedCode: "•••• •••• •••• 9876", note: c("For # birthday"), initialValue: { amount: "50.00", currencyCode: "USD" },
      balance: { amount: "50.00", currencyCode: "USD" }, customer: { id: "gid://shopify/Customer/7", email: c("#@gift.example") }, recipientAttributes: { message: c("Dear #"), preferredName: c("#"), sendNotificationAt: "2025-12-24T00:00:00Z" } },

    // Round 3 review (P2-4, P2-6): shapes the importer reads that the anonymizer must leave readable. Business values are ordinary; free text holds canaries.
    { id: "gid://shopify/Product/4", __typename: "Product", handle: "personalised-book", title: "Personalised Book", vendor: "Archway Goods", productType: "Books", status: "UNLISTED",
      category: { id: "gid://shopify/TaxonomyCategory/me-1-3", fullName: "Media > Books > Print Books" }, tags: [] },
    { id: "gid://shopify/ProductVariant/41", __parentId: "gid://shopify/Product/4", title: "Hardcover", sku: "BOOK-HC", price: "30.00", inventoryQuantity: 3, inventoryPolicy: "CONTINUE",
      selectedOptions: [{ name: "Cover", value: "Hardcover" }], inventoryItem: { tracked: true, requiresShipping: true, measurement: { weight: { value: 250, unit: "GRAMS" } } } },
    // A personalization app's hidden variant: the child's name as an option value (kept as catalog, and flagged for review), and a product date metafield.
    { id: "gid://shopify/ProductVariant/43", __parentId: "gid://shopify/Product/4", title: "Qzgracelyn", sku: "BOOK-P-1", price: "30.00", selectedOptions: [{ name: "Cover", value: "Qzgracelyn" }] },
    { id: "gid://shopify/Metafield/44", __parentId: "gid://shopify/Product/4", namespace: "custom", key: "release_date", type: "date", value: "2024-05-01" },
    { __typename: "ProductImage", __parentId: "gid://shopify/Product/4", id: "gid://shopify/ProductImage/42", url: "https://cdn.example/book.jpg", altText: c("Book for #") },
    { id: "gid://shopify/Collection/8", __typename: "Collection", handle: "book-shelf", title: "Book shelf", sortOrder: "RELEVANCE",
      ruleSet: { appliedDisjunctively: true, rules: [{ column: "PRODUCT_CATEGORY_ID", relation: "EQUALS", condition: "gid://shopify/TaxonomyCategory/me-1-3" }, { column: "TYPE", relation: "EQUALS", condition: "Books" }] } },
    { id: "gid://shopify/OrderTransaction/970", __parentId: "gid://shopify/Order/9", kind: "AUTHORIZATION", status: "SUCCESS", gateway: "Cash on Delivery (COD)", amountSet: money("130.00"), processedAt: "2025-10-02T14:00:00Z" },
    { id: "gid://shopify/OrderTransaction/971", __parentId: "gid://shopify/Order/9", kind: "CAPTURE", status: "SUCCESS", gateway: "Acme Pay", amountSet: money("130.00"),
      parentTransaction: { id: "gid://shopify/OrderTransaction/970" }, processedAt: "2025-10-02T14:06:00Z" },
    { __typename: "AutomaticDiscountApplication", __parentId: "gid://shopify/Order/9", title: c("# loyalty"), value: { __typename: "PricingPercentageValue", percentage: 10 },
      targetType: "LINE_ITEM", allocationMethod: "ACROSS", targetSelection: "ALL" },
    { id: "gid://shopify/DiscountNode/61", __typename: "DiscountNode", discount: { __typename: "DiscountAutomaticBasic", title: c("# spring"), status: "ACTIVE", startsAt: "2025-03-01T00:00:00Z",
      discountClasses: ["PRODUCT"], customerGets: { value: { percentage: 0.15 }, items: { collections: { nodes: [{ id: "gid://shopify/Collection/2", handle: "jewelry" }] } } },
      minimumRequirement: { greaterThanOrEqualToSubtotal: { amount: "50.00", currencyCode: "USD" } }, combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: true } } },
    { id: "gid://shopify/DiscountNode/62", __typename: "DiscountNode", discount: { __typename: "DiscountCodeBxgy", title: c("# bxgy"), status: "SCHEDULED", startsAt: "2026-01-01T00:00:00Z",
      customerBuys: { value: { quantity: "2" }, items: { products: { nodes: [{ id: "gid://shopify/Product/1", handle: "rose-gold-necklace" }] } } },
      customerGets: { value: { effect: { percentage: 1 }, quantity: { quantity: "1" } }, items: { products: { nodes: [{ id: "gid://shopify/Product/4", handle: "personalised-book" }] } } },
      codes: { nodes: [{ id: "gid://shopify/DiscountRedeemCode/621", code: c("BOGO#") }] }, usageLimit: 100 } },
    { id: "gid://shopify/DiscountNode/63", __typename: "DiscountNode", discount: { __typename: "DiscountCodeFreeShipping", title: c("# ship"), status: "EXPIRED", destinationSelection: { __typename: "DiscountCountryAll" },
      maximumShippingPrice: { amount: "20.00", currencyCode: "USD" }, minimumRequirement: { greaterThanOrEqualToQuantity: "3" }, codes: { nodes: [{ code: "FREESHIP" }] } } },
    { id: "gid://shopify/SellingPlanGroup/81", name: c("# subscription box"), merchantCode: c("#-box"), appId: "580111", options: [c("Deliver to # every")] },
    { id: "gid://shopify/SellingPlan/811", __parentId: "gid://shopify/SellingPlanGroup/81", name: c("Every 2 weeks for #"), position: 1,
      billingPolicy: { interval: "WEEK", intervalCount: 2 }, deliveryPolicy: { interval: "WEEK", intervalCount: 2 }, pricingPolicies: [{ adjustmentType: "PERCENTAGE", adjustmentValue: { percentage: 10 } }] },
    { id: "gid://shopify/Product/1", __parentId: "gid://shopify/SellingPlanGroup/81", handle: "rose-gold-necklace" },
    { id: "gid://shopify/UrlRedirect/31", path: c("/pages/for-#"), target: "/products/rose-gold-necklace" },
    // Round 4 review (P1-1, P1-2): smart collections on a price and on parts of a title, and every content kind the importer reads.
    { id: "gid://shopify/Collection/21", __typename: "Collection", handle: "over-100", title: "Over 100", sortOrder: "PRICE_DESC",
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "VARIANT_PRICE", relation: "GREATER_THAN", condition: "100" }, { column: "VARIANT_COMPARE_AT_PRICE", relation: "LESS_THAN", condition: "200.50" }] } },
    { id: "gid://shopify/Collection/22", __typename: "Collection", handle: "gold-things", title: "Gold things", sortOrder: "MANUAL",
      ruleSet: { appliedDisjunctively: true, rules: [{ column: "TITLE", relation: "CONTAINS", condition: "Gold" }, { column: "TITLE", relation: "STARTS_WITH", condition: "Rose" },
        { column: "TITLE", relation: "ENDS_WITH", condition: "Book" }, { column: "VENDOR", relation: "EQUALS", condition: "Archway Goods" }, { column: "TYPE", relation: "EQUALS", condition: "Jewelry" },
        { column: "TITLE", relation: "EQUALS", condition: "Rose Gold Necklace" }, { column: "TAG", relation: "EQUALS", condition: giftTag }] } },
    { id: "gid://shopify/Page/32", handle: "about-us", title: c("About # and family"), body: c("<p>Run by #</p>"), isPublished: true },
    { id: "gid://shopify/Blog/33", handle: "journal", title: "Journal" },
    { id: "gid://shopify/Article/34", __parentId: "gid://shopify/Blog/33", handle: c("meet-#"), title: c("Meet #"), body: c("<p># tells</p>"), summary: c("#"), isPublished: true,
      publishedAt: "2025-05-01T00:00:00Z", tags: [c("#-story")], author: { name: c("# Writer") } },
    { id: "gid://shopify/MetaobjectDefinition/35", type: "writer_profile", name: "Author bio", displayNameKey: "about", access: { storefront: "PUBLIC_READ" },
      fieldDefinitions: [{ key: "about", name: "About", type: { name: "single_line_text_field" }, required: true }, { key: "born", name: "Born", type: { name: "date" }, required: false }] },
    { id: "gid://shopify/UrlRedirect/36", path: "/old-necklace", target: c("https://shop.example/pages/contact?ref=#@mail.example") },
    { id: "gid://shopify/Menu/41", handle: "main-menu", title: "Main menu", items: [{ title: "Jewelry", type: "COLLECTION", resourceId: "gid://shopify/Collection/2", url: "/collections/jewelry", tags: [],
      items: [{ title: c("Gifts for #"), type: "HTTP", url: c("https://shop.example/#"), tags: [], items: [] }] }] },
    { id: "gid://shopify/InventoryItem/51", sku: "ROSE-GOLD-01", variant: { id: "gid://shopify/ProductVariant/11", sku: "ROSE-GOLD-01", product: { handle: "rose-gold-necklace" } } },
    { id: "gid://shopify/InventoryLevel/511", __parentId: "gid://shopify/InventoryItem/51", location: { id: "gid://shopify/Location/1", name: c("#'s garage"), isActive: true },
      // Oversold on hand and "unlimited" available: both are real Shopify stock and must stay numbers (round 9).
      quantities: [{ name: "on_hand", quantity: -2 }, { name: "available", quantity: 100000000 }] },
    { id: "gid://shopify/Metaobject/91", type: "writer_profile", handle: c("#-bio"), capabilities: { publishable: { status: "ACTIVE" } },
      fields: [{ key: "about", type: "single_line_text_field", value: c("# writes") }, { key: "born", type: "date", value: "1984-06-02" }] },
    { id: "gid://shopify/SubscriptionContract/71", customer: { id: "gid://shopify/Customer/7" }, note: c("Contract for #") },
    { id: "gid://shopify/Widget/1", __typename: c("Widget#"), label: c("# widget") },
    { id: "gid://shopify/Shop/1", __typename: "Shop", name: c("# Shop"), email: c("#@shop.example"), ianaTimezone: "America/New_York", currencyCode: "USD", myshopifyDomain: c("#.myshopify.com") },
  ];

  // Shopify REST JSON: the same records under their REST names, plus the capability URLs and tokens REST carries.
  const restOrder: J = {
    id: 450789469, admin_graphql_api_id: "gid://shopify/Order/450789469", name: "#1001", order_number: 1001, number: 1, email: c("#@hotmail.com"), contact_email: c("#@hotmail.com"),
    phone: "+1.415.555.0142", note: c("Leave with neighbour #"), browser_ip: "203.0.113.9", token: c("tok#en"), cart_token: c("cart#"), checkout_token: c("chk#"), checkout_id: 901414060,
    order_status_url: c("https://shop.example/1/orders/#/authenticate?key=#key"), landing_site: c("/products/#?utm=#u"), referring_site: c("https://ref.example/#/page?x=#v"),
    financial_status: "paid", fulfillment_status: "fulfilled", currency: "USD", total_price: "41.00", subtotal_price: "36.00", total_tax: "5.00", total_discounts: "0.00", taxes_included: false,
    created_at: "2025-10-02T14:05:00-04:00", processed_at: "2025-10-02T14:05:00-04:00", customer_locale: "en-US", tags: c("#-tag, wholesale"), source_name: "web",
    client_details: { browser_ip: "203.0.113.9", user_agent: c("Safari #"), accept_language: "en-US", session_hash: c("sess#") },
    note_attributes: [{ name: "Gift from", value: c("Grandpa #") }, { name: "_hidden_name", value: c("Pip #") }],
    customer: { id: 207119551, email: c("#@hotmail.com"), first_name: c("#"), last_name: "Sale", phone: "+33 1 42 68 53 00", note: c("#"), tags: c("#, Bo"), default_address: restAddress() },
    billing_address: restAddress(), shipping_address: restAddress(),
    line_items: [
      { id: 466157049, title: "Rose Gold Necklace", variant_title: "Rose / Small", name: "Rose Gold Necklace - Rose / Small", sku: "ROSE-GOLD-01", vendor: "Archway Goods", quantity: 1, price: "36.00",
        properties: [{ name: "Child's name", value: c("Emma #") }, { name: "_engraving", value: c("Zoë #") }, { name: c("label #"), value: "on" }, { name: "Child birthday", value: "2018-09-23" }],
        destination_location: { id: 1, name: c("# Home"), address1: c("# Road"), city: c("#ton"), zip: c("#-90210"), country_code: "US", province_code: "CA" },
        tax_lines: [{ title: c("# State Tax"), price: "5.00", rate: 0.06 }], gift_card: false, extra_key: c("# extra") },
    ],
    shipping_lines: [{ title: c("Ship to #"), code: c("#-std"), price: "0.00", source: "shopify" }],
    discount_codes: [{ code: c("#20"), amount: "0.00", type: "percentage" }],
    refunds: [{ id: 509562969, note: c("Refund for #"), created_at: "2025-10-09T12:00:00Z", transactions: [{ id: 1, kind: "refund", status: "success", amount: "0.00", gateway: "manual",
      authorization: c("auth#"), receipt: { id: c("re_#"), payment_method_details: { card: { last4: "4242", name: c("Card #") } } } }] }],
    fulfillments: [{ id: 255858046, status: "success", tracking_company: c("# Post"), tracking_number: c("TRK#"), tracking_numbers: [c("TRK#b")], tracking_url: c("https://t.example/#/x?y=#z"),
      tracking_urls: [c("https://t.example/#/w")], created_at: "2025-10-03T00:00:00Z" }],
    transactions: [{ id: 389404469, kind: "sale", status: "success", amount: "41.00", gateway: "shopify_payments", authorization: c("A#"),
      receipt: { charge: c("ch_#"), email: c("#@r.example"), card: { last4: "4242", exp_month: 9, exp_year: 2032 } }, payment_details: { credit_card_number: c("•••• #"), credit_card_company: "Visa", credit_card_name: c("#") } }],
    metafields: [{ namespace: "custom", key: "gift_message", value: c("For # always"), type: "single_line_text_field" }],
    giftMessage: c("Dear Emma # Carter"), ...attacks(true), financial_status_note: "see status", processing_method: "direct",
  };
  restOrder.financial_status = c("#");
  const restCustomer: J = {
    id: 207119551, email: c("#@yahoo.com"), first_name: c("Wil#"), last_name: "Sale", phone: "(202) 555-0177", note: c("Prefers # mornings"), tags: c("VIP, #"), state: "enabled",
    verified_email: true, accepts_marketing: true, orders_count: 2, total_spent: "41.00", currency: "USD", created_at: "2025-01-01T00:00:00Z",
    addresses: [restAddress()], default_address: restAddress(), email_marketing_consent: { state: "subscribed", opt_in_level: "single_opt_in", consent_updated_at: "2025-01-01T00:00:00Z" },
    admin_graphql_api_id: "gid://shopify/Customer/207119551", multipass_identifier: c("#mp"), unknown: { deep: [c("# deep")] },
  };
  Object.assign(restCustomer, { ...attacks(true), ...restCustomer });
  // A customer metafield in its own file: the owner is known only by owner_resource and owner_id.
  const restMetafields: J[] = [{ id: 721389482, namespace: "personal", key: "pet", value: c("Rex owned by #"), owner_resource: "customer", owner_id: 207119551, type: "single_line_text_field" }];

  const files: ExportFile[] = [
    { name: "bulk.jsonl", format: "jsonl", records: bulk },
    { name: "orders.json", format: "json", records: [restOrder], shape: "array" },
    { name: "customers.json", format: "json", records: [restCustomer], shape: "array" },
    { name: "customer_metafields.json", format: "json", records: restMetafields, shape: "array" },
  ];
  atKey.push(["expirationMonth", "7"], ["expirationYear", "2031"], ["exp_month", "9"], ["exp_year", "2032"]);
  exact.push("2019-04-17", "2018-09-23", "2017-12-02", "pa\u0131d", "2016-03-09", "1984-06-02");
  return { files, canaries, exact, digits, atKey };
}

/** Counts the canaries left in `files`: markers anywhere (any case), exact short names as a whole leaf or word, phone digits in a digit run. */
export function survivingCanaries(files: ExportFile[], k: Pick<CanaryExport, "canaries" | "exact" | "digits" | "atKey">): { markers: string[]; exact: string[]; digits: string[]; atKey: string[]; total: number } {
  const leaves: string[] = [];
  const keyed = new Set<string>();
  const visit = (v: unknown, key = "") => {
    if (Array.isArray(v)) v.forEach((x) => visit(x, key));
    else if (v && typeof v === "object") Object.entries(v).forEach(([name, x]) => { leaves.push(name); visit(x, name); });
    else if (typeof v === "string" || typeof v === "number") { leaves.push(String(v)); keyed.add(`${key}=${String(v)}`); }
  };
  for (const f of files) f.records.forEach((r) => visit(r));
  const text = leaves.join("\n").toLowerCase();
  const markers = k.canaries.filter((m) => text.includes(m));
  const exact = k.exact.filter((name) => leaves.some((l) => l === name || new RegExp(`(^|[^\\p{L}\\d])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\d]|$)`, "u").test(l)));
  const digitText = leaves.map((l) => l.replace(/\D/g, ""));
  const digits = k.digits.filter((d) => digitText.some((l) => l.includes(d)));
  const atKey = k.atKey.filter(([key, value]) => keyed.has(`${key}=${value}`)).map(([key, value]) => `${key}=${value}`);
  return { markers, exact, digits, atKey, total: markers.length + exact.length + digits.length + atKey.length };
}
