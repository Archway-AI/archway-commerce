import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  return {
    begin() {
      cursor = 0;
    },
    reset() {
      slots.length = 0;
      cursor = 0;
    },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [
        slots[i],
        (next: unknown) => {
          slots[i] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[i]) : next;
        },
      ];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect() {},
  };
});

const routerMock = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
type ApiAnswer = { ok: boolean; status: number; data: unknown; pending: unknown; error: string | null; requestId: string | null };
const apiMock = vi.hoisted(() => ({
  handler: (() => ({ ok: true, status: 200, data: {}, pending: null, error: null, requestId: null })) as (
    path: string,
    init?: { method?: string; body?: unknown; idempotencyKey?: string },
  ) => ApiAnswer,
  calls: [] as { path: string; method: string; body?: unknown; idempotencyKey?: string }[],
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/components/governed-notice.tsx", async (original) => ({
  ...(await original<typeof import("../../src/components/governed-notice.tsx")>()),
  callAdminApi: async (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => {
    apiMock.calls.push({
      path,
      method: init?.method ?? "GET",
      body: init?.body,
      ...(init?.idempotencyKey ? { idempotencyKey: init.idempotencyKey } : {}),
    });
    return apiMock.handler(path, init);
  },
}));

import {
  blankBundleForm,
  buildCreateBundleBody,
  buildUpdateBundleBody,
  bundleFormFrom,
  optionSelectionsForProduct,
  summarizeBundle,
} from "../../src/lib/bundle-form.ts";
import {
  buildDraftInput,
  buildDraftPatchInput,
  draftFormFromDetail,
  emptyAddress,
  parseDraftTags,
} from "../../src/lib/draft-input.ts";
import type {
  BundleView,
  DraftOrderDetail,
  PostPurchaseOfferView,
  ProductDetail,
  ProductSummary,
  SellingPlanGroupView,
} from "../../src/lib/engine-types.ts";
import { SEGMENT_LABELS, breadcrumbsForPath, navForRole } from "../../src/lib/nav.ts";
import {
  attachmentSummary,
  blankGroup,
  createBody,
  groupFormFrom,
  groupsForProduct,
  updateBody,
} from "../../src/lib/selling-plan-form.ts";
import { resolveDefaultCountry } from "../../src/lib/shop-country.ts";
import { BundleForm } from "../../src/app/(admin)/bundles/bundle-form.tsx";
import { DraftDetailActions } from "../../src/app/(admin)/drafts/[id]/draft-detail-actions.tsx";
import { DraftOrderForm } from "../../src/app/(admin)/drafts/new/draft-order-form.tsx";
import { PostPurchaseOffersCard, postPurchaseOfferStatusMeta } from "../../src/app/(admin)/orders/[id]/post-purchase-offers.tsx";
import { PurchaseOptionsCard } from "../../src/app/(admin)/products/[id]/purchase-options-card.tsx";
import {
  addUpsellVariantId,
  buildUpsellPickerOptions,
  hasUpsellVariant,
  numericVariantId,
  parseManualVariantIds,
  removeUpsellVariantId,
  upsellVariantToken,
} from "../../src/app/(admin)/settings/checkout/theme/upsell-variants.ts";
import { SellingPlanGroupCard } from "../../src/app/(admin)/subscriptions/subscription-actions.tsx";

type Props = Record<string, unknown> & { children?: ReactNode };

function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [
    node,
    ...Object.values(node.props).flatMap((v) => (Array.isArray(v) || isValidElement(v) ? elements(v) : [])),
  ];
}
const findOne = (tree: ReactNode, match: (el: ReactElement<Props>) => boolean, label: string) => {
  const hits = elements(tree).filter(match);
  expect(hits, label).toHaveLength(1);
  return hits[0]!.props;
};
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  hooks.reset();
  routerMock.push.mockClear();
  routerMock.refresh.mockClear();
  apiMock.calls.length = 0;
  apiMock.handler = () => ({ ok: true, status: 200, data: {}, pending: null, error: null, requestId: null });
});
afterEach(() => vi.restoreAllMocks());

describe("1. Product Bundles UI, model, and navigation", () => {
  const mugId = "01950000-0000-7000-8000-000000000101";
  const teeId = "01950000-0000-7000-8000-000000000102";
  const optSizeId = "01950000-0000-7000-8000-000000000201";
  const bundleId = "01950000-0000-7000-8000-000000000301";

  const sampleBundle: BundleView = {
    product: { id: bundleId, legacyId: 5001, handle: "starter-kit", title: "Starter kit", status: "active", version: 3 },
    variants: [
      {
        id: "01950000-0000-7000-8000-000000000401",
        legacyId: 5002,
        title: "S",
        priceMinor: 4500,
        requiresComponents: true,
        availableQuantity: 2,
        components: [
          { productVariantId: "v-mug", productVariantLegacyId: 101, productId: mugId, title: "Default Title", sku: "MUG-1", quantity: 1 },
          { productVariantId: "v-tee-s", productVariantLegacyId: 102, productId: teeId, title: "S", sku: "TEE-S", quantity: 2 },
        ],
      },
      {
        id: "01950000-0000-7000-8000-000000000402",
        legacyId: 5003,
        title: "M",
        priceMinor: 4500,
        requiresComponents: true,
        availableQuantity: 1,
        components: [
          { productVariantId: "v-mug", productVariantLegacyId: 101, productId: mugId, title: "Default Title", sku: "MUG-1", quantity: 1 },
          { productVariantId: "v-tee-m", productVariantLegacyId: 103, productId: teeId, title: "M", sku: "TEE-M", quantity: 2 },
        ],
      },
    ],
  };

  const teeDetail: ProductDetail = {
    id: teeId,
    title: "Tee",
    handle: "tee",
    status: "active",
    version: 1,
    options: [
      {
        id: optSizeId,
        name: "Size",
        position: 0,
        values: [
          { id: "val-s", name: "S", position: 0 },
          { id: "val-m", name: "M", position: 1 },
        ],
      },
    ],
    variants: [
      { id: "v-tee-s", title: "S", selectedOptions: [{ name: "Size", value: "S" }], priceMinor: "2000" },
      { id: "v-tee-m", title: "M", selectedOptions: [{ name: "Size", value: "M" }], priceMinor: "2000" },
    ],
  };

  it("registers Bundles under Products nav for all roles and labels /bundles breadcrumbs", () => {
    for (const role of ["owner", "staff", "agent"] as const) {
      const productsNav = navForRole(role).flatMap((g) => g.items).find((i) => i.id === "products");
      expect(productsNav?.children?.find((c) => c.id === "bundles")).toEqual({
        id: "bundles",
        label: "Bundles",
        href: "/bundles",
      });
    }
    expect(SEGMENT_LABELS.bundles).toBe("Bundles");
    expect(breadcrumbsForPath("/bundles/new")).toEqual([
      { label: "Home", href: "/" },
      { label: "Bundles", href: "/bundles" },
      { label: "New" },
    ]);
  });

  it("builds valid POST /bundles and PATCH /bundles/:id payloads and rejects invalid inputs", () => {
    expect(buildCreateBundleBody(blankBundleForm(), "USD")).toEqual({ ok: false, error: "Enter a bundle title." });

    const created = buildCreateBundleBody(
      {
        title: "Starter kit",
        handle: "starter-kit",
        status: "active",
        price: "45.00",
        components: [
          { key: 1, productId: mugId, variantId: "", quantity: "1", optionSelections: [] },
          {
            key: 2,
            productId: teeId,
            variantId: "",
            quantity: "2",
            optionSelections: optionSelectionsForProduct(teeDetail.options!),
          },
        ],
      },
      "USD",
    );
    expect(created).toEqual({
      ok: true,
      body: {
        title: "Starter kit",
        handle: "starter-kit",
        status: "active",
        priceMinor: 4500,
        components: [
          { productId: mugId, quantity: 1 },
          { productId: teeId, quantity: 2, optionSelections: [{ componentOptionId: optSizeId, name: "Size", values: ["S", "M"] }] },
        ],
      },
    });

    // Blank price omits priceMinor so the engine sums component prices automatically.
    const autoSum = buildCreateBundleBody(
      {
        title: "Sum kit",
        handle: "",
        status: "draft",
        price: "",
        components: [{ key: 1, productId: mugId, variantId: "", quantity: "3", optionSelections: [] }],
      },
      "USD",
    );
    expect(autoSum.ok).toBe(true);
    if (autoSum.ok) {
      expect(autoSum.body).not.toHaveProperty("priceMinor");
      expect(autoSum.body).not.toHaveProperty("handle");
    }

    // Update omits components when includeComponents is false, and carries expectedVersion.
    const hydrated = bundleFormFrom(sampleBundle, "USD", new Map([[teeId, teeDetail]]));
    expect(hydrated.price).toBe("45.00");
    expect(hydrated.components).toHaveLength(2);
    const patchMeta = buildUpdateBundleBody({ ...hydrated, title: "Starter kit v2" }, "USD", 3, { includeComponents: false });
    expect(patchMeta).toEqual({
      ok: true,
      body: { expectedVersion: 3, title: "Starter kit v2", handle: "starter-kit", status: "active", priceMinor: 4500 },
    });

    // Summary reflects component count, variant count, price range, and summed availability.
    expect(summarizeBundle(sampleBundle)).toEqual({
      variantCount: 2,
      componentCount: 2,
      minPriceMinor: 4500,
      maxPriceMinor: 4500,
      totalAvailable: 3,
    });
  });

  it("submits edit PATCH and confirmed DELETE /bundles/:id?expectedVersion=... from BundleForm", async () => {
    const products: ProductSummary[] = [
      { id: mugId, title: "Mug", handle: "mug", status: "active", version: 1, variants: [{ id: "v-mug", title: "Default Title", priceMinor: "1000" }] },
    ];
    const props = {
      mode: "edit" as const,
      currency: "USD",
      products,
      bundle: sampleBundle,
      initialState: bundleFormFrom(sampleBundle, "USD", new Map([[teeId, teeDetail]])),
      initialProductDetails: { [teeId]: teeDetail },
    };
    const render = () => {
      hooks.begin();
      return BundleForm(props);
    };

    // Submit metadata save (no component edits -> omits components)
    const titleInput = findOne(render(), (el) => el.props["aria-label"] === "Bundle title", "title input");
    (titleInput.onChange as (e: unknown) => void)({ target: { value: "Renamed kit" } });
    const form = findOne(render(), (el) => typeof el.props.onSubmit === "function", "bundle form");
    (form.onSubmit as (e: unknown) => void)({ preventDefault() {} });
    await settle();

    expect(apiMock.calls[0]).toMatchObject({
      path: `/bundles/${bundleId}`,
      method: "PATCH",
      body: { expectedVersion: 3, title: "Renamed kit", handle: "starter-kit", status: "active", priceMinor: 4500 },
    });

    // Open delete confirmation dialog and confirm deletion
    const delBtn = findOne(render(), (el) => el.props["data-archway-action"] === "cm.bundle.delete", "delete bundle btn");
    (delBtn.onClick as () => void)();
    const confirm = findOne(render(), (el) => el.props.confirmLabel === "Delete bundle", "confirm dialog");
    expect(confirm.open).toBe(true);
    (confirm.onConfirm as () => void)();
    await settle();

    expect(apiMock.calls[1]).toMatchObject({
      path: `/bundles/${bundleId}?expectedVersion=3`,
      method: "DELETE",
    });
    expect(routerMock.push).toHaveBeenCalledWith("/bundles");
  });
});

describe("2. Selling Plans product/variant attachment, delete, and Product Purchase options card", () => {
  const prodA = "01950000-0000-7000-8000-00000000a001";
  const prodB = "01950000-0000-7000-8000-00000000a002";
  const varA1 = "01950000-0000-7000-8000-00000000b001";

  const group: SellingPlanGroupView = {
    id: "01950000-0000-7000-8000-00000000g001",
    version: 5,
    name: "Coffee club",
    appName: "archway-subscriptions",
    options: ["Delivery frequency"],
    productIds: [prodA],
    variantIds: [varA1],
    plans: [
      {
        id: "01950000-0000-7000-8000-00000000p001",
        name: "Monthly delivery",
        description: null,
        options: ["Monthly"],
        adjustment: { type: "percentage", value: 15 },
        version: 1,
        billing: { interval: "MONTH", intervalCount: 1 },
        delivery: { interval: "MONTH", intervalCount: 1 },
      },
    ],
  };

  it("includes productIds and variantIds on create/update when set, and preserves attachments when omitted", () => {
    const created = createBody({ ...blankGroup("SUBSCRIPTION"), name: "Coffee club", productIds: [prodA, prodA], variantIds: [varA1] }, "USD");
    expect("body" in created && created.body).toMatchObject({
      name: "Coffee club",
      productIds: [prodA],
      variantIds: [varA1],
    });

    const hydrated = groupFormFrom(group, group.plans[0]!, "USD");
    expect(hydrated.productIds).toEqual([prodA]);
    expect(hydrated.variantIds).toEqual([varA1]);

    const detached = updateBody({ ...hydrated, productIds: [], variantIds: [varA1] }, "USD", { id: group.id, version: 5, planId: group.plans[0]!.id });
    expect("body" in detached && detached.body).toMatchObject({
      expectedVersion: 5,
      productIds: [],
      variantIds: [varA1],
    });

    expect(attachmentSummary(group)).toBe("Attached to 1 product and 1 variant");
    expect(attachmentSummary({ productIds: [], variantIds: [] })).toBe("No products attached");
    expect(groupsForProduct([group], prodA, [])).toEqual([{ group, scope: "product", matchedVariantIds: [] }]);
    expect(groupsForProduct([group], prodB, [varA1])).toEqual([{ group, scope: "variants", matchedVariantIds: [varA1] }]);
    expect(groupsForProduct([group], prodB, [])).toEqual([]);
  });

  it("deletes a selling plan group via DELETE /selling-plan-groups/:id?expectedVersion=... after confirmation", async () => {
    const render = () => {
      hooks.begin();
      return SellingPlanGroupCard({ group, currency: "USD", timeZone: "UTC" });
    };

    const deleteBtn = findOne(render(), (el) => el.props["data-archway-action"] === "cm.selling_plan_group.delete", "delete spg btn");
    (deleteBtn.onClick as () => void)();
    const dialog = findOne(render(), (el) => el.props.confirmLabel === "Delete group", "delete spg dialog");
    expect(dialog.open).toBe(true);
    (dialog.onConfirm as () => void)();
    await settle();

    expect(apiMock.calls).toEqual([
      expect.objectContaining({
        path: `/selling-plan-groups/${group.id}?expectedVersion=5`,
        method: "DELETE",
      }),
    ]);
    expect(routerMock.refresh).toHaveBeenCalledOnce();
  });

  it("renders Purchase options card on /products/[id] with attached plans or a link to /subscriptions", () => {
    const attachedHtml = renderToStaticMarkup(
      createElement(PurchaseOptionsCard, { productId: prodA, variantIds: [], groups: [group], currency: "USD", timeZone: "UTC" }),
    );
    expect(attachedHtml).toContain("Purchase options");
    expect(attachedHtml).toContain("Coffee club");
    expect(attachedHtml).toContain("All variants");
    expect(attachedHtml).toContain("15% off");
    expect(attachedHtml).toContain("/subscriptions?tab=plans");
    expect(attachedHtml).not.toContain("<h1");

    const emptyHtml = renderToStaticMarkup(
      createElement(PurchaseOptionsCard, { productId: prodB, variantIds: [], groups: [group], currency: "USD", timeZone: "UTC" }),
    );
    expect(emptyHtml).toContain("No selling plan groups are attached to this product yet.");
    expect(emptyHtml).toContain("/subscriptions?tab=plans");
  });
});

describe("3. Post-purchase upsells picker and order offers card", () => {
  it("extracts numeric variant IDs, enforces distinct max-3 selection, and preserves manual fallback", () => {
    expect(numericVariantId("43695710371862")).toBe("43695710371862");
    expect(numericVariantId("gid://shopify/ProductVariant/43695710371862")).toBe("43695710371862");
    expect(numericVariantId("01950000-0000-7000-8000-000000000001")).toBeNull();

    expect(upsellVariantToken({ legacyId: 101 })).toBe("101");
    expect(upsellVariantToken({ legacyId: "202" })).toBe("202");
    expect(upsellVariantToken({ legacyId: null })).toBeNull();
    expect(upsellVariantToken({})).toBeNull();

    const products: ProductSummary[] = [
      {
        id: "p1",
        title: "Filter Pack",
        handle: "filter-pack",
        status: "active",
        version: 1,
        variants: [
          { id: "v1", legacyId: "11", title: "50-pack", sku: "FLT-50", priceMinor: "1200", currency: "USD" },
          { id: "v2", title: "No legacy id", priceMinor: "1500", currency: "USD" },
        ],
      },
    ];
    const options = buildUpsellPickerOptions(products, "USD");
    expect(options).toHaveLength(2);
    expect(options[0]).toMatchObject({ token: "11", label: "Filter Pack — 50-pack ($12.00)" });
    expect(options[1]).toMatchObject({ token: null });

    let ids: string[] = ["gid://shopify/ProductVariant/11"];
    expect(hasUpsellVariant(ids, "11")).toBe(true);
    // Duplicate numeric/GID is ignored
    ids = addUpsellVariantId(ids, "11");
    expect(ids).toEqual(["gid://shopify/ProductVariant/11"]);
    // Up to 3 distinct variants allowed
    ids = addUpsellVariantId(ids, "12");
    ids = addUpsellVariantId(ids, "13");
    ids = addUpsellVariantId(ids, "14");
    expect(ids).toEqual(["gid://shopify/ProductVariant/11", "12", "13"]);
    // Removing by bare ID removes the matching GID too
    expect(removeUpsellVariantId(ids, "11")).toEqual(["12", "13"]);
    expect(parseManualVariantIds("11, 12, 13")).toEqual(["11", "12", "13"]);
    expect(parseManualVariantIds("")).toEqual([]);
  });

  it("renders Post-purchase offers card on /orders/[id] only when offers exist, showing status, variant/qty, amount, payment ref, and error code", () => {
    expect(renderToStaticMarkup(createElement(PostPurchaseOffersCard, { offers: [], currency: "USD" }))).toBe("");

    expect(postPurchaseOfferStatusMeta("charged")).toEqual({ label: "Charged", tone: "success" });
    expect(postPurchaseOfferStatusMeta("failed")).toEqual({ label: "Failed", tone: "critical" });
    expect(postPurchaseOfferStatusMeta("requires_action")).toEqual({ label: "Action required", tone: "warning" });

    const offers: PostPurchaseOfferView[] = [
      {
        id: "off-1",
        orderId: "ord-1",
        checkoutId: "chk-1",
        blockId: "blk-1",
        variantId: "var-111",
        quantity: 2,
        idempotencyKey: "idem-1",
        unitMinor: "1500",
        taxMinor: "300",
        totalMinor: "3300",
        currency: "USD",
        status: "charged",
        provider: "stripe",
        providerPaymentId: "pi_3ABC123",
        orderLineId: "line-1",
        editId: "edit-1",
        errorCode: null,
        createdAt: "2026-04-01T12:00:00.000Z",
        completedAt: "2026-04-01T12:00:02.000Z",
      },
      {
        id: "off-2",
        orderId: "ord-1",
        checkoutId: "chk-1",
        blockId: "blk-1",
        variantId: "var-222",
        quantity: 1,
        idempotencyKey: "idem-2",
        unitMinor: "2000",
        taxMinor: "0",
        totalMinor: "2000",
        currency: "USD",
        status: "failed",
        provider: "stripe",
        providerPaymentId: null,
        orderLineId: null,
        editId: null,
        errorCode: "card_declined",
        createdAt: "2026-04-01T12:05:00.000Z",
        completedAt: "2026-04-01T12:05:01.000Z",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(PostPurchaseOffersCard, {
        offers,
        currency: "USD",
        lines: [{ id: "line-1", variantId: "var-111", productTitle: "Mug", variantTitle: "Cobalt" }],
        timeZone: "UTC",
      }),
    );
    expect(html).toContain("Post-purchase offers");
    expect(html).toContain("Charged");
    expect(html).toContain("Mug — Cobalt");
    expect(html).toContain("× 2");
    expect(html).toContain("$33.00");
    expect(html).toContain("incl. $3.00 tax");
    expect(html).toContain("pi_3ABC123");
    expect(html).toContain("Failed");
    expect(html).toContain("var-222");
    expect(html).toContain("card_declined");
    expect(html).not.toContain("<h1");
  });
});

describe("4. Draft Orders default country, edit PATCH, and delete DELETE", () => {
  const sampleDraft: DraftOrderDetail = {
    id: "01950000-0000-7000-8000-00000000d001",
    legacyId: "9001",
    name: "#D1",
    number: 1,
    status: "open",
    email: "buyer@example.com",
    customerId: "01950000-0000-7000-8000-00000000c001",
    currency: "USD",
    lines: [
      { variantId: "01950000-0000-7000-8000-00000000v001", title: "Mug", variantTitle: "Default Title", sku: "MUG", quantity: 2, unitPriceMinor: "1200" },
      { variantId: null, title: "Gift wrap", variantTitle: "", sku: null, quantity: 1, unitPriceMinor: "500" },
    ],
    totals: { subtotalMinor: "2900", discountMinor: "400", shippingMinor: "600", taxMinor: "0", totalMinor: "3100" },
    taxExempt: false,
    shippingTitle: "Standard",
    shippingAddress: {
      name: "Ada Lovelace",
      firstName: "Ada",
      lastName: "Lovelace",
      company: null,
      address1: "10 Downing St",
      address2: null,
      city: "London",
      province: null,
      provinceCode: null,
      zip: "SW1A 2AA",
      country: "United Kingdom",
      countryCode: "GB",
      phone: null,
    },
    billingAddress: null,
    note: "Leave at porch",
    tags: ["vip", "rush"],
    orderId: null,
    completedAt: null,
    paymentUrl: null,
    created: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-04-01T10:00:00.000Z",
    version: 4,
  };

  it("resolves default country from shop settings, then active default location, falling back to US", () => {
    expect(resolveDefaultCountry({ countryCode: "GB", address: null })).toBe("GB");
    expect(resolveDefaultCountry({ countryCode: "", address: { countryCode: "de" } })).toBe("DE");
    expect(
      resolveDefaultCountry(null, [
        { active: true, isDefault: false, address: { countryCode: "FR" } },
        { active: true, isDefault: true, address: { countryCode: "AU" } },
      ]),
    ).toBe("AU");
    expect(resolveDefaultCountry(null, [{ active: false, isDefault: true, address: { countryCode: "CA" } }])).toBe("US");
    expect(resolveDefaultCountry(null, [])).toBe("US");
  });

  it("uses shop defaultCountry (or US fallback) in DraftOrderForm instead of hardcoded CA", () => {
    hooks.begin();
    const defaultTree = DraftOrderForm({ options: [], customers: [], currency: "USD" });
    const shippingFields = findOne(defaultTree, (el) => el.props.label === "Shipping", "default shipping address fields");
    expect((shippingFields.value as { countryCode: string }).countryCode).toBe("US");

    hooks.reset();
    hooks.begin();
    const gbTree = DraftOrderForm({ options: [], customers: [], currency: "GBP", defaultCountry: "GB" });
    const gbFields = findOne(gbTree, (el) => el.props.label === "Shipping", "GB shipping address fields");
    expect((gbFields.value as { countryCode: string }).countryCode).toBe("GB");
  });

  it("hydrates DraftOrderDetail and builds PATCH /draft-orders/:id bodies with expectedVersion, discount, tags, and null clears", () => {
    const form = draftFormFromDetail(sampleDraft, "GB");
    expect(form.discount).toBe("4.00");
    expect(form.tags).toBe("vip, rush");
    expect(form.shippingTitle).toBe("Standard");
    expect(form.shippingPrice).toBe("6.00");
    expect(form.shippingAddress.countryCode).toBe("GB");

    const patch = buildDraftPatchInput(
      { ...form, discount: "5.50", tags: "vip, priority, VIP", note: "Updated note" },
      sampleDraft.version,
    );
    expect(patch).toEqual({
      ok: true,
      body: expect.objectContaining({
        expectedVersion: 4,
        note: "Updated note",
        tags: ["vip", "priority"],
        appliedDiscount: { value: "5.50", valueType: "FIXED_AMOUNT" },
        shippingLine: { title: "Standard", price: "6.00" },
        lineItems: [
          { variantId: "01950000-0000-7000-8000-00000000v001", quantity: 2 },
          { title: "Gift wrap", quantity: 1, originalUnitPrice: "5.00", requiresShipping: true },
        ],
      }),
    });

    // Clearing optional fields sends explicit nulls / empty tags array so the engine clears them cleanly.
    const cleared = buildDraftPatchInput(
      {
        ...form,
        note: "",
        tags: "",
        discount: "",
        shippingTitle: "",
        shippingPrice: "",
        shippingAddress: emptyAddress("GB"),
        customerId: "",
        email: "",
      },
      4,
    );
    expect(cleared).toEqual({
      ok: true,
      body: expect.objectContaining({
        expectedVersion: 4,
        note: null,
        tags: [],
        appliedDiscount: null,
        shippingLine: null,
        shippingAddress: null,
        billingAddress: null,
        purchasingEntity: null,
        email: null,
      }),
    });

    expect(parseDraftTags("a, b, A, , c")).toEqual(["a", "b", "c"]);
    expect(buildDraftInput({ ...form, discount: "not-a-price" })).toEqual({
      ok: false,
      error: "Discount must be a fixed amount such as 5.00.",
    });
  });

  it("hides edit/delete actions on completed drafts and sends DELETE /draft-orders/:id?expectedVersion=... on confirmed open draft deletion", async () => {
    hooks.begin();
    expect(
      DraftDetailActions({ draft: { ...sampleDraft, status: "completed" }, options: [], customers: [], defaultCountry: "GB" }),
    ).toBeNull();

    hooks.reset();
    const render = () => {
      hooks.begin();
      return DraftDetailActions({ draft: sampleDraft, options: [], customers: [], defaultCountry: "GB" });
    };

    const editBtn = findOne(render(), (el) => el.props["data-archway-action"] === "cm.draft_order.update", "edit draft btn");
    (editBtn.onClick as () => void)();
    expect(elements(render()).filter((el) => el.props["data-testid"] === "draft-edit-form")).toHaveLength(1);

    const delBtn = findOne(render(), (el) => el.props["data-archway-action"] === "cm.draft_order.delete", "delete draft btn");
    (delBtn.onClick as () => void)();
    const confirm = findOne(render(), (el) => el.props.confirmLabel === "Delete draft", "delete draft dialog");
    expect(confirm.open).toBe(true);
    (confirm.onConfirm as () => void)();
    await settle();

    expect(apiMock.calls).toEqual([
      expect.objectContaining({
        path: `/draft-orders/${sampleDraft.id}?expectedVersion=4`,
        method: "DELETE",
      }),
    ]);
    expect(routerMock.push).toHaveBeenCalledWith("/drafts");
    expect(routerMock.refresh).toHaveBeenCalledOnce();
  });

  it("submits edited draft lines, discount, shipping, note, and tags via PATCH /draft-orders/:id with expectedVersion", async () => {
    const onSaved = vi.fn();
    const props = {
      options: [{ id: "01950000-0000-7000-8000-00000000v001", label: "Mug / Default Title", priceMinor: 1200 }],
      customers: [],
      currency: "USD",
      defaultCountry: "GB",
      edit: {
        id: sampleDraft.id,
        version: sampleDraft.version,
        initial: draftFormFromDetail(sampleDraft, "GB"),
      },
      onSaved,
    };
    const render = () => {
      hooks.begin();
      return DraftOrderForm(props);
    };

    const noteInput = findOne(render(), (el) => el.props["aria-label"] === "Note", "note input");
    (noteInput.onChange as (e: unknown) => void)({ target: { value: "Ring bell twice" } });
    const discountInput = findOne(render(), (el) => el.props["aria-label"] === "Order discount", "discount input");
    (discountInput.onChange as (e: unknown) => void)({ target: { value: "7.50" } });
    const tagsInput = findOne(render(), (el) => el.props["aria-label"] === "Tags", "tags input");
    (tagsInput.onChange as (e: unknown) => void)({ target: { value: "vip, express" } });
    const form = findOne(render(), (el) => typeof el.props.onSubmit === "function", "draft edit form");
    (form.onSubmit as (e: unknown) => void)({ preventDefault() {} });
    await settle();

    expect(apiMock.calls).toEqual([
      expect.objectContaining({
        path: `/draft-orders/${sampleDraft.id}`,
        method: "PATCH",
        body: expect.objectContaining({
          expectedVersion: 4,
          note: "Ring bell twice",
          tags: ["vip", "express"],
          appliedDiscount: { value: "7.50", valueType: "FIXED_AMOUNT" },
        }),
      }),
    ]);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(routerMock.refresh).toHaveBeenCalledOnce();
  });
});
