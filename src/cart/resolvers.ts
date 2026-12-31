import { and, asc, eq, sql } from "drizzle-orm";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import { LOCAL_RATE_PREFIX } from "../fulfillment/local-delivery.ts";
import { GraphQLError, isObjectType } from "graphql";
import { createCatalogPort } from "../catalog/port.ts";
import { loadVariantNodes } from "../catalog/resolvers.ts";
import type { ShownPrices } from "../catalog/market-pricing.ts";
import { storefrontOrigin } from "../content/common.ts";
import type { Ctx, ResolverMap } from "../context.ts";
import { customerAddresses, orderLines, orders } from "../db/schema.ts";
import { gid, iso, money as formatMoney } from "../format.ts";
import { allocateByWeight } from "../money/allocate.ts";
import { multiplyMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { MailingAddress as OrderMailingAddress } from "../orders/address.ts";
import { shopperPrices } from "../orders/imported-refunds.ts";
import { displayOrderName } from "../orders/name.ts";
import { checkoutChargeOf } from "../subscriptions/checkout.ts";
import { checkoutChargeOf as depositOf, presentTerms, termsOf } from "../subscriptions/deferred.ts";
import { allocationNode } from "../subscriptions/storefront.ts";
import { cartGid, cloneCart, deliveryAddressGid, lineGid, readCart, writeCart, writeCartMetafields } from "./cart.ts";
import { completionAttempt, prepareCompletion, submitCompletion } from "./completion.ts";
import { cartDeliveryGroups, ONE_GROUP, pickedShippingMinor } from "./delivery-groups.ts";
import { cartMetafieldName, validateCartMetafields, type CartMetafieldInput } from "./metafields.ts";
import type { CartChange, CartSnapshot, CreateInput } from "./cart.ts";
import type { Attribute, DeliveryAddress } from "../db/schema.ts";
import { shopSettings } from "../shop/settings.ts";
import { checkoutLink } from "../checkout/origin.ts";
import { checkoutOriginOrThrow } from "../ops/deployment.ts";
import { compareAtPrice, readFixedPrices, unitPrice, type Presentment } from "../markets/store.ts";

function money(minor: bigint | string, currencyCode: string) {
  return { __typename: "MoneyV2", ...formatMoney(minor, currencyCode) };
}

/** Splits `total` in proportion to `weights` (whole minor units; the last one takes the remainder). Equal parts when every weight is zero. */
function shares(total: bigint, weights: bigint[]): bigint[] {
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0n);
  const out: bigint[] = [];
  let given = 0n;
  for (const [i, w] of weights.entries()) {
    const part = i === weights.length - 1 ? total - given : sum === 0n ? total / BigInt(weights.length) : (total * w) / sum;
    out.push(part);
    given += part;
  }
  return out;
}

function presentCart(snapshot: CartSnapshot, ctx: Ctx) {
  const { cart, credentials, pricing, entries } = snapshot;
  const { currency } = cart;
  // The variants' own prices are the shop's. In a market the merchandise shows the market's price for the same variant.
  const market = snapshot.inputs.presentment;
  const shown = (variantId: string, minor: string) => (market ? unitPrice(market, variantId, BigInt(minor)) : BigInt(minor));
  const shownCompareAt = (variantId: string, minor: string | null) => (market ? compareAtPrice(market, variantId, minor === null ? null : BigInt(minor)) : minor === null ? null : BigInt(minor));
  // Shopify's cart: the subtotal is the lines after the discounts on the lines, the total takes off the order-level discount and the gift cards,
  // and the charge is the lines before any discount.
  const subtotalAmount = money(pricing.lineLevelSubtotalMinor, currency);
  // Once the buyer has picked delivery, the total holds the shipping picked (Shopify's); before, it is the items only.
  const shippingPicked = cart.deliveryAddress ? pickedShippingMinor(pricing, cart.selectedDeliveryOptions) : null;
  const afterDiscounts = sumMinor([pricing.totalMinor, shippingPicked ?? 0n]);
  // A gift card can never pay toward purchasing a gift-card product, even before shipping is picked.
  const giftCardLinesMinor = sumMinor(
    entries.flatMap(({ variant }, i) => (variant.isGiftCard ? [pricing.lines[i]!.totalMinor] : [])),
  );
  const giftCardEligibleMinor = positiveMinor(subtractMinor(afterDiscounts, giftCardLinesMinor));
  let remainingForCards = giftCardEligibleMinor;
  const giftCardPays = pricing.giftCardMinor < giftCardEligibleMinor ? pricing.giftCardMinor : giftCardEligibleMinor;
  const cost = {
    subtotalAmount,
    totalAmount: money(afterDiscounts - giftCardPays, currency),
    // A line on a plan with a trial charges nothing at checkout (checkoutChargeOf), a pre-order its deposit; every other line its price before discounts.
    checkoutChargeAmount: money(sumMinor(pricing.lines.map((l, i) => {
      const plan = entries[i]?.plan?.plan;
      const terms = plan ? termsOf(plan) : null;
      return terms ? depositOf(presentTerms(terms, market), l.subtotalMinor, entries[i]!.line.quantity) : checkoutChargeOf(plan, l.subtotalMinor);
    })), currency),
    subtotalAmountEstimated: true,
    totalAmountEstimated: true,
    totalDutyAmountEstimated: true,
    totalTaxAmountEstimated: true,
  };

  // One application per discount that took something off: a code or an automatic discount, on items or on shipping.
  const applied = pricing.applications.filter(a => a.applicable && (a.amountMinor > 0n || a.shippingAmountMinor > 0n));
  const applicationFor = (a: (typeof applied)[number]) => ({
    __typename: a.method === "automatic" ? "CartAutomaticDiscountApplication" : "CartCodeDiscountApplication",
    key: a.key,
    code: a.code,
    title: a.title,
    totalAllocatedAmount: money(a.amountMinor > 0n ? a.amountMinor : a.shippingAmountMinor, currency),
    // An order discount is spread across the whole cart; a product or shipping discount is given to each entitled item.
    allocationMethod: a.class === "order" ? "ACROSS" : "EACH",
    targetSelection: a.class === "order" ? "ALL" : "ENTITLED",
    targetType: a.kind === "free_shipping" ? "SHIPPING_LINE" : "LINE_ITEM",
    value: a.value?.kind === "fixed_amount"
      ? money(a.value.amountMinor, currency)
      : { __typename: "PricingPercentageValue", percentage: a.value && "basisPoints" in a.value ? a.value.basisPoints / 100 : 100 },
  });
  const applications = applied.map(applicationFor);
  const applicationsByKey = new Map(applications.map(application => [application.key, application]));
  const classes = new Map(pricing.applications.map(a => [a.key, a.class]));
  const allocate = (key: string, discountedAmount: ReturnType<typeof money>) => {
    const application = applicationsByKey.get(key);
    return {
      __typename: application?.__typename === "CartAutomaticDiscountApplication" ? "CartAutomaticDiscountAllocation" : "CartCodeDiscountAllocation",
      code: application?.code,
      title: application?.title,
      discountedAmount,
      targetType: application?.targetType ?? "LINE_ITEM",
      discountApplication: application,
      sourceDiscountApplication: application,
      lineLevel: classes.get(key) !== "order",
    };
  };
  let catalogProducts: ReturnType<ReturnType<typeof createCatalogPort>["products"]> | undefined;
  const loadCatalogProducts = () => catalogProducts ??= createCatalogPort(ctx.db, ctx.orgId)
    .products({ ids: [...new Set(entries.flatMap(({ variant }) => [variant.productId, ...variant.components.map((c) => c.variant.productId)]))] });
  let componentPresentment: Promise<Presentment | null> | undefined;
  const loadComponentPresentment = () => componentPresentment ??= (async () => {
    if (!market) return null;
    const missing = [...new Set(entries.flatMap(({ variant }) => variant.components.map((c) => c.variant.id)))]
      .filter((id) => !market.fixed.has(id));
    if (!missing.length) return market;
    const fixed = await readFixedPrices(ctx.db, ctx.orgId, market.marketId, missing);
    return fixed.size ? { ...market, fixed: new Map([...market.fixed, ...fixed]) } : market;
  })();
  const cartShownPrices = (
    p: Presentment | null,
    variantId: string,
    priceMinor: string,
    compareAtMinor: string | null,
  ): ShownPrices => {
    if (!p) {
      return {
        presentment: null,
        currency,
        price: BigInt(priceMinor),
        compareAt: compareAtMinor === null ? null : BigInt(compareAtMinor),
        fixed: false,
      };
    }
    return {
      presentment: p,
      currency: p.currency,
      price: unitPrice(p, variantId, BigInt(priceMinor)),
      compareAt: compareAtPrice(p, variantId, compareAtMinor === null ? null : BigInt(compareAtMinor)),
      fixed: p.fixed.has(variantId),
    };
  };
  // Unpublished products and bundle components can still have saved cart lines that the buyer needs to see and remove.
  const unpublishedVariantNode = (
    fallback: {
      id: string;
      legacyId: string;
      productId: string;
      title: string;
      sku: string | null;
      priceMinor: string;
      compareAtMinor: string | null;
      currency: string;
      requiresShipping: boolean;
      product: { id: string; legacyId: string; title: string; handle: string; vendor: string; productType: string; tags?: string[] };
      selectedOptions: { name: string; value: string }[];
      image: { id: string | null; imageLegacyId: string | null; url: string; altText: string | null; width: number | null; height: number | null } | null;
    },
    cartPricing: ShownPrices,
  ) => {
    const mediaItem = fallback.image && { ...fallback.image, alt: fallback.image.altText, kind: "image" as const };
    return {
      __typename: "ProductVariant" as const,
      id: fallback.id,
      legacyId: fallback.legacyId,
      ownerId: fallback.productId,
      title: fallback.title,
      sku: fallback.sku,
      barcode: null,
      position: 1,
      available: false,
      sellable: null,
      backorder: false,
      taxable: false,
      requiresShipping: fallback.requiresShipping,
      weightGrams: null,
      currency: fallback.currency,
      priceMinor: fallback.priceMinor,
      compareAtMinor: fallback.compareAtMinor,
      mediaId: mediaItem?.id ?? null,
      components: [],
      groupedBy: [],
      valueIndexes: fallback.selectedOptions.map(() => 0),
      cartPricing,
      product: {
        ...fallback.product,
        id: fallback.productId,
        tags: fallback.product.tags ?? [],
        description: "",
        descriptionHtml: "",
        isGiftCard: false,
        category: null,
        seoTitle: null,
        seoDescription: null,
        publishedAt: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        combinedListingParentId: null,
        options: fallback.selectedOptions.map(({ name, value }) => ({ name, values: [{ name: value }] })),
        media: mediaItem ? [mediaItem] : [],
        extraMedia: [],
        variants: [],
      },
    };
  };

  const nodes = entries.map(({ line, variant, plan }, index) => {
    const priced = pricing.lines[index];
    // A scheduled sale price: the line sells at the sale price and shows the price it replaced as the "compare at" price.
    const amountPerQuantity = money(priced.unitMinor, currency);
    const compareAtAmountPerQuantity = priced.compareAtMinor === null ? null : money(priced.compareAtMinor, currency);
    const cost = {
      amountPerQuantity,
      compareAtAmountPerQuantity,
      subtotalAmount: money(priced.subtotalMinor, currency),
      totalAmount: money(priced.lineLevelTotalMinor, currency),
    };
    const discountAllocations = [...priced.allocations].map(([key, amount]) => allocate(key, money(amount, currency)));
    const available = variant.status === "active" &&
      (!variant.inventoryTracked || variant.inventoryPolicy === "continue" || BigInt(variant.available) > 0n);
    const merchandise = {
      __typename: "ProductVariant",
      id: gid("ProductVariant", variant.legacyId),
      title: variant.title,
      sku: variant.sku,
      image: variant.image,
      product: variant.product,
      selectedOptions: variant.selectedOptions,
      price: money(shown(variant.id, variant.priceMinor), currency),
      compareAtPrice: shownCompareAt(variant.id, variant.compareAtMinor) === null ? null : money(shownCompareAt(variant.id, variant.compareAtMinor)!, currency),
      availableForSale: available,
    };
    const node = {
      __typename: variant.components.length ? "ComponentizableCartLine" : "CartLine",
      id: lineGid(cart.token, line.id),
      quantity: line.quantity,
      attributes: line.attributes,
      cost,
      estimatedCost: { ...cost, amount: amountPerQuantity, compareAtAmount: compareAtAmountPerQuantity },
      discountAllocations,
      // A cart in checkout is still editable (writeCart allows it); only a paid cart is not, and that one is not served at all.
      instructions: { canRemove: cart.status !== "completed", canUpdateQuantity: cart.status !== "completed" && !line.transform?.mergedFrom },
      merchandise,
      requiresShipping: variant.requiresShipping,
      async catalogMerchandise() {
        const products = await loadCatalogProducts();
        const product = products.find(product => product?.id === variant.productId);
        const liveVariant = product?.variants.find(item => item.id === variant.id);
        if (liveVariant && product) {
          const title = line.transform?.title;
          const image = line.transform?.imageUrl && variant.image;
          return { ...liveVariant, __typename: "ProductVariant",
            cartPricing: cartShownPrices(market, liveVariant.id, liveVariant.priceMinor, liveVariant.compareAtMinor),
            ...(title ? { title } : {}),
            ...(image ? { mediaId: null } : {}),
            ...(line.transform?.components ? { available } : {}),
            product: { ...product, ...(title ? { title } : {}), ...(image ? { media: [{ ...image, alt: image.altText, kind: "image" }] } : {}) },
          };
        }

        return unpublishedVariantNode(
          variant,
          cartShownPrices(market, variant.id, variant.priceMinor, variant.compareAtMinor),
        );
      },
      // The plan the line is bought on: its price per unit before the plan is what the allocation says it replaces.
      // Its price per delivery is the line's own unit price, which takes a scheduled sale: the price checkout charges and the contract keeps.
      sellingPlanAllocation: plan ? allocationNode({ ...plan.plan, terms: termsOf(plan.plan) }, plan.group, {
        price: shown(variant.id, variant.priceMinor), currency, presentment: market,
      }, priced.unitMinor) : null,
      parentRelationship: null,
      lineComponents: [] as unknown[],
    };
    // A bundle line is the parent; its components are CartLines that point back at it, with the parent's price shared out among them by list price.
    // They are read-only: they have no id the cart accepts, so only the parent can be changed or removed.
    const weights = variant.components.map(c => multiplyMinor(c.weightMinor ?? BigInt(c.variant.priceMinor), BigInt(c.quantity)));
    const subtotals = shares(priced.subtotalMinor, weights);
    const totals = shares(priced.lineLevelTotalMinor, weights);
    node.lineComponents = variant.components.map((component, k) => {
      const quantity = component.quantity * line.quantity;
      const perUnit = money(subtotals[k] / BigInt(quantity), currency);
      const componentCost = { amountPerQuantity: perUnit, compareAtAmountPerQuantity: null, subtotalAmount: money(subtotals[k], currency), totalAmount: money(totals[k], currency) };
      const componentMerchandise = {
        __typename: "ProductVariant", id: gid("ProductVariant", component.variant.legacyId), title: component.variant.title, sku: component.variant.sku, image: null,
        product: component.variant.product, selectedOptions: [], price: money(market ? unitPrice(market, component.variant.id, BigInt(component.variant.priceMinor)) : BigInt(component.variant.priceMinor), currency), compareAtPrice: null, availableForSale: component.availableForSale ?? available,
      };
      return {
        __typename: "CartLine", id: lineGid(cart.token, `${line.id}-component-${k}`), quantity, attributes: component.attributes ?? [] as Attribute[], cost: componentCost,
        estimatedCost: { ...componentCost, amount: perUnit, compareAtAmount: null }, discountAllocations: [],
        instructions: { canRemove: false, canUpdateQuantity: false }, merchandise: componentMerchandise, requiresShipping: component.requiresShipping ?? variant.requiresShipping,
        async catalogMerchandise() {
          const [products, compMarket] = await Promise.all([loadCatalogProducts(), loadComponentPresentment()]);
          const product = products.find((p) => p?.id === component.variant.productId);
          const liveVariant = product?.variants.find((item) => item.id === component.variant.id);
          if (liveVariant && product) {
            return {
              ...liveVariant,
              __typename: "ProductVariant",
              cartPricing: cartShownPrices(compMarket, liveVariant.id, liveVariant.priceMinor, liveVariant.compareAtMinor),
              product,
            };
          }
          return unpublishedVariantNode(
            {
              ...component.variant,
              compareAtMinor: null,
              requiresShipping: component.requiresShipping ?? variant.requiresShipping,
              selectedOptions: [],
              image: null,
            },
            cartShownPrices(compMarket, component.variant.id, component.variant.priceMinor, null),
          );
        },
        sellingPlanAllocation: null, parentRelationship: { parent: node }, lineComponents: [],
      };
    });
    return node;
  });

  // Delivery: a cart that was given an address has a group per shipment (one, unless its lines sit in two or more shipping profiles), each with
  // the rates that fit it and the one picked (cartSelectedDeliveryOptionsUpdate), or null until picked (matching Shopify). Without an address Shopify has no groups.
  const address = cart.deliveryAddress;
  const shippable = nodes.filter(node => node.requiresShipping);
  const lineIdOf = new Map(nodes.map((node, i) => [node, entries[i].line.id]));
  const groups = address && shippable.length ? cartDeliveryGroups(credentials.token, pricing, cart.selectedDeliveryOptions) : [];
  const freeShipping = applied.filter(a => a.shippingAmountMinor > 0n);
  // A free-shipping discount on a split cart is shared among its groups in proportion to the rate each was charged.
  const weights = groups.length > 1 ? groups.map(g => {
    // An alternative covering the whole order shows its discounted price. Allocate against the original rate.
    const options = g.key === ONE_GROUP ? pricing.engine.shipping.options : g.options;
    return options.find(o => o.id === g.chargedId)?.amountMinor ?? 0n;
  }) : [1n];
  const deliveryGroups = groups.map((group, index) => {
    const options = group.options.map(option => ({
      __typename: "CartDeliveryOption",
      handle: option.id, code: option.id, title: option.title, description: null,
      deliveryMethodType: option.kind === "pickup" ? "PICK_UP" : option.id.startsWith(LOCAL_RATE_PREFIX) ? "LOCAL" : "SHIPPING",
      estimatedCost: money(option.amountMinor, currency),
    }));
    return {
      __typename: "CartDeliveryGroup",
      id: group.id,
      groupType: "ONE_TIME_PURCHASE",
      deliveryAddress: { __typename: "MailingAddress", id: `gid://shopify/MailingAddress/${credentials.token}`, ...mailingAddress(address!) },
      deliveryOptions: options,
      selectedDeliveryOption: options.find(option => option.handle === group.selectedId) ?? null,
      cartLines: group.lineIds ? shippable.filter(node => group.lineIds!.includes(lineIdOf.get(node)!)) : shippable,
      discountAllocations: freeShipping.flatMap(a => {
        const amount = allocateByWeight(a.shippingAmountMinor, weights)[index];
        return amount > 0n ? [allocate(a.key, money(amount, currency))] : [];
      }),
    };
  });
  const deliveryAddresses = address ? [{
    __typename: "CartSelectableAddress", id: deliveryAddressGid(cart), selected: true, oneTimeUse: false,
    address: { __typename: "CartDeliveryAddress", ...cartDeliveryAddress(address) },
  }] : [];

  const urls = shopSettings(ctx.orgId).urls;
  const verifiedCustomer = snapshot.inputs.verifiedCustomer;
  const customer = verifiedCustomer ? (() => {
    let addressesPromise: Promise<(typeof customerAddresses.$inferSelect)[]> | undefined;
    const loadAddresses = () => (addressesPromise ??= ctx.db.select().from(customerAddresses)
      .where(and(eq(customerAddresses.orgId, ctx.orgId), eq(customerAddresses.customerId, verifiedCustomer.id)))
      .orderBy(asc(customerAddresses.createdAt), asc(customerAddresses.legacyId)));

    let orderCountPromise: Promise<number> | undefined;
    const loadOrderCount = () => (orderCountPromise ??= (verifiedCustomer.numberOfOrders != null
      ? Promise.resolve(verifiedCustomer.numberOfOrders)
      : ctx.db.select({ count: sql<number>`count(*)::int` }).from(orders)
        .where(and(eq(orders.orgId, ctx.orgId), eq(orders.customerId, verifiedCustomer.id)))
        .then(([row]) => row?.count ?? 0)));

    return {
      __typename: "Customer",
      id: gid("Customer", verifiedCustomer.legacyId),
      email: verifiedCustomer.email,
      firstName: verifiedCustomer.firstName,
      lastName: verifiedCustomer.lastName,
      phone: verifiedCustomer.phone,
      acceptsMarketing: verifiedCustomer.acceptsMarketing,
      displayName: [verifiedCustomer.firstName, verifiedCustomer.lastName].filter(Boolean).join(" ") || verifiedCustomer.email,
      createdAt: iso(verifiedCustomer.createdAt),
      updatedAt: iso(verifiedCustomer.updatedAt),
      tags: [...verifiedCustomer.tags],
      numberOfOrders: async () => String(await loadOrderCount()),
      defaultAddress: async () => {
        const def = (await loadAddresses()).find((row) => row.isDefault);
        return def ? customerMailingAddress(def) : null;
      },
      addresses: async (args: PageArgs) => connection((await loadAddresses()).map(customerMailingAddress), args, "Customer address"),
      orders: async (args: PageArgs & { query?: string | null; sortKey?: string | null }) => {
        const orderBy = args.sortKey === "PROCESSED_AT"
          ? [asc(orders.placedAt), asc(orders.legacyId)]
          : args.sortKey === "TOTAL_PRICE"
            ? [asc(orders.totalMinor), asc(orders.legacyId)]
            : [asc(orders.legacyId)];
        const rows = await ctx.db.select().from(orders)
          .where(and(eq(orders.orgId, ctx.orgId), eq(orders.customerId, verifiedCustomer.id)))
          .orderBy(...orderBy);
        const filtered = args.query?.trim() ? filterCustomerOrders(rows, args.query) : rows;
        const page = connection(filtered.map((row) => customerOrderNode(ctx, row)), args, "Order");
        return { ...page, totalCount: String(filtered.length) };
      },
      metafield: () => null,
      metafields: ({ identifiers }: { identifiers?: CartFieldKey[] | null }) => (identifiers ?? []).map(() => null),
    };
  })() : null;
  return {
    id: cartGid(credentials),
    createdAt: iso(cart.createdAt),
    updatedAt: iso(cart.updatedAt),
    // Read when the field is asked for: a deployed shop with no public URL answers an error here, not a link to localhost, and a cart that does not select the link still works.
    checkoutUrl: () => checkoutLink(checkoutOriginOrThrow(urls), credentials.token, credentials.key),
    totalQuantity: nodes.reduce((sum, line) => sum + line.quantity, 0),
    note: cart.note ?? "",
    attributes: cart.attributes,
    cartMetafields: cart.cartMetafields,
    buyerIdentity: {
      email: cart.buyerEmail, phone: cart.buyerPhone, countryCode: cart.buyerCountry,
      customer,
      deliveryAddressPreferences: address ? [{ __typename: "MailingAddress", id: `gid://shopify/MailingAddress/${credentials.token}`, ...mailingAddress(address) }] : [],
    },
    cost,
    estimatedCost: cost,
    discountApplications: applications,
    discountAllocations: applications.filter(a => a.targetType === "LINE_ITEM").map(({ key, totalAllocatedAmount }) => allocate(key, totalAllocatedAmount)),
    discountCodes: pricing.discountCodes.map(({ code, applicable }) => ({ code, applicable })),
    // The gift cards that can pay now, each with what it pays of this cart and what is left on it after. Shopify makes the field non-null: no card is an empty list.
    appliedGiftCards: pricing.giftCards.map(({ id, appliedMinor, balanceAfterMinor }) => {
      const card = snapshot.inputs.giftCards.find(c => c.id === id)!;
      const amount = appliedMinor < remainingForCards ? appliedMinor : remainingForCards;
      remainingForCards -= amount;
      const used = money(amount, currency);
      const balance = money(balanceAfterMinor + appliedMinor - amount, currency);
      return {
        __typename: "AppliedGiftCard", id: gid("AppliedGiftCard", card.legacyId), lastCharacters: card.lastCharacters,
        amountUsed: used, amountUsedV2: used, presentmentAmountUsed: used, balance, balanceV2: balance,
      };
    }),
    delivery: { addresses: deliveryAddresses },
    deliveryGroups,
    nodes,
  };
}

type Cart = ReturnType<typeof presentCart>;
type PageArgs = { first?: number | null; last?: number | null; after?: string | null; before?: string | null; reverse?: boolean | null };

let regionNames: Intl.DisplayNames | undefined;
const countryName = (code: string) => {
  try { return (regionNames ??= new Intl.DisplayNames(["en"], { type: "region" })).of(code) ?? code; }
  catch { return code; }
};

function cartDeliveryAddress(address: DeliveryAddress) {
  const name = [address.firstName, address.lastName].filter(Boolean).join(" ") || null;
  const country = countryName(address.countryCode);
  const locality = [address.city, [address.provinceCode, address.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return {
    ...address, name, latitude: null, longitude: null,
    formattedArea: [address.city, address.provinceCode, country].filter(Boolean).join(", "),
    formatted: (args: { withCompany?: boolean | null; withName?: boolean | null }) => [
      args.withName ? name : null, args.withCompany === false ? null : address.company, address.address1, address.address2, locality, country,
    ].filter(Boolean),
  };
}

const mailingAddress = (address: DeliveryAddress) => ({
  ...cartDeliveryAddress(address), country: countryName(address.countryCode), countryCodeV2: address.countryCode, province: address.provinceCode ?? null,
});

function presentMailingAddress(input: {
  id: string;
  address1: string | null;
  address2: string | null;
  city: string | null;
  company: string | null;
  countryCode: string | null;
  country?: string | null;
  firstName: string | null;
  lastName: string | null;
  name?: string | null;
  phone: string | null;
  province?: string | null;
  provinceCode: string | null;
  zip: string | null;
}) {
  const code = input.countryCode?.trim() || null;
  const country = input.country ?? (code ? countryName(code) : null);
  const name = input.name ?? ([input.firstName, input.lastName].filter(Boolean).join(" ") || null);
  const provinceCode = input.provinceCode ?? null;
  const province = input.province ?? provinceCode;
  const locality = [input.city, [provinceCode ?? province, input.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return {
    __typename: "MailingAddress",
    id: input.id,
    address1: input.address1,
    address2: input.address2,
    city: input.city,
    company: input.company,
    country,
    countryCode: code,
    countryCodeV2: code,
    firstName: input.firstName,
    lastName: input.lastName,
    latitude: null,
    longitude: null,
    name,
    phone: input.phone,
    province,
    provinceCode,
    zip: input.zip,
    formattedArea: [input.city, provinceCode ?? province, country].filter(Boolean).join(", ") || null,
    formatted: (args: { withCompany?: boolean | null; withName?: boolean | null }) => [
      args.withName ? name : null,
      args.withCompany === false ? null : input.company,
      input.address1,
      input.address2,
      locality,
      country,
    ].filter((line): line is string => Boolean(line)),
  };
}

function customerMailingAddress(row: typeof customerAddresses.$inferSelect) {
  return presentMailingAddress({
    id: gid("MailingAddress", row.legacyId),
    address1: row.address1,
    address2: row.address2,
    city: row.city,
    company: row.company,
    countryCode: row.countryCode,
    firstName: row.firstName,
    lastName: row.lastName,
    phone: row.phone,
    provinceCode: row.zoneCode,
    zip: row.zip,
  });
}

function orderMailingAddress(orderLegacyId: bigint, kind: "ShippingAddress" | "BillingAddress", address: OrderMailingAddress | null, fallbackPhone: string | null) {
  if (!address) return null;
  return presentMailingAddress({
    id: `gid://shopify/${kind}/${orderLegacyId}`,
    address1: address.address1,
    address2: address.address2,
    city: address.city,
    company: address.company,
    countryCode: address.countryCode ?? null,
    country: address.country,
    firstName: address.firstName,
    lastName: address.lastName,
    name: address.name,
    phone: address.phone ?? fallbackPhone,
    province: address.province,
    provinceCode: address.provinceCode ?? null,
    zip: address.zip,
  });
}

type OrderRow = typeof orders.$inferSelect;
const ORDER_FINANCIAL: Record<OrderRow["financialStatus"], string> = {
  pending: "PENDING", authorized: "AUTHORIZED", partially_paid: "PARTIALLY_PAID", paid: "PAID",
  partially_refunded: "PARTIALLY_REFUNDED", refunded: "REFUNDED", voided: "VOIDED",
};
const ORDER_FULFILLMENT: Record<OrderRow["fulfillmentStatus"], string> = {
  unfulfilled: "UNFULFILLED", partial: "PARTIALLY_FULFILLED", fulfilled: "FULFILLED",
};
const ORDER_CANCEL_REASON: Record<string, string> = {
  customer: "CUSTOMER", declined: "DECLINED", fraud: "FRAUD", inventory: "INVENTORY", staff: "STAFF", other: "OTHER",
};

function filterCustomerOrders(rows: OrderRow[], query: string): OrderRow[] {
  const terms = [...query.matchAll(/(?:(\w+):)?("[^"]*"|\S+)/g)];
  if (!terms.length) return rows;
  return rows.filter((row) => {
    const orderName = displayOrderName(row).toLowerCase();
    for (const m of terms) {
      const field = m[1]?.toLowerCase();
      const value = m[2].replace(/^"|"$/g, "").toLowerCase();
      if (!value) continue;
      if (field === "name") { if (!orderName.includes(value)) return false; }
      else if (field === "financial_status") { if (ORDER_FINANCIAL[row.financialStatus].toLowerCase() !== value) return false; }
      else if (field === "fulfillment_status") { if (ORDER_FULFILLMENT[row.fulfillmentStatus].toLowerCase() !== value) return false; }
      else if (!orderName.includes(value) && String(row.number) !== value) return false;
    }
    return true;
  });
}

function customerOrderNode(ctx: Ctx, order: OrderRow) {
  const c = order.currency.trim();
  const shown = shopperPrices(order);
  const subtotalAfterDiscounts = positiveMinor(subtractMinor(shown.subtotalMinor, order.discountMinor));
  const currentTotalMinor = positiveMinor(subtractMinor(order.totalMinor, order.refundedMinor));
  const totalPrice = money(order.totalMinor, c);
  const subtotalPrice = money(subtotalAfterDiscounts, c);
  const totalShippingPrice = money(shown.shippingMinor, c);
  const totalTax = money(order.taxMinor, c);
  const totalRefunded = money(order.refundedMinor, c);
  const duties = order.dutyMinor > 0n ? money(order.dutyMinor, c) : null;
  const origin = storefrontOrigin(ctx.orgId).replace(/\/+$/, "");

  return {
    __typename: "Order",
    id: gid("Order", order.legacyId),
    name: displayOrderName(order),
    orderNumber: order.number,
    processedAt: iso(order.placedAt),
    currencyCode: c,
    email: order.email,
    phone: order.phone,
    edited: order.editedAt !== null,
    canceledAt: order.status === "cancelled" ? iso(order.cancelledAt ?? order.updatedAt) : null,
    cancelReason: order.status === "cancelled" ? (ORDER_CANCEL_REASON[order.cancelReason ?? ""] ?? null) : null,
    financialStatus: ORDER_FINANCIAL[order.financialStatus],
    fulfillmentStatus: ORDER_FULFILLMENT[order.fulfillmentStatus],
    customAttributes: order.attributes,
    customerLocale: null,
    customerUrl: null,
    statusUrl: `${origin}/account/orders/${order.number}`,
    originalTotalPrice: totalPrice,
    currentTotalPrice: money(currentTotalMinor, c),
    currentSubtotalPrice: subtotalPrice,
    currentTotalShippingPrice: totalShippingPrice,
    currentTotalTax: totalTax,
    currentTotalDuties: duties,
    originalTotalDuties: duties,
    subtotalPrice,
    subtotalPriceV2: subtotalPrice,
    totalPrice,
    totalPriceV2: totalPrice,
    totalShippingPrice,
    totalShippingPriceV2: totalShippingPrice,
    totalTax,
    totalTaxV2: totalTax,
    totalRefunded,
    totalRefundedV2: totalRefunded,
    shippingAddress: orderMailingAddress(order.legacyId, "ShippingAddress", order.shippingAddress, order.phone),
    billingAddress: orderMailingAddress(order.legacyId, "BillingAddress", order.billingAddress, order.phone),
    discountApplications: (args: PageArgs) => connection([], args, "Discount application"),
    shippingDiscountAllocations: [],
    successfulFulfillments: () => [],
    metafield: () => null,
    metafields: ({ identifiers }: { identifiers?: CartFieldKey[] | null }) => (identifiers ?? []).map(() => null),
    lineItems: async (args: PageArgs) => {
      const rows = await ctx.db.select().from(orderLines)
        .where(and(eq(orderLines.orgId, ctx.orgId), eq(orderLines.orderId, order.id)))
        .orderBy(asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id));
      const visible = rows.filter((line) => line.editedQuantity !== 0);
      let loadedVariants: Promise<Map<string, Awaited<ReturnType<typeof loadVariantNodes>>[number]>> | undefined;
      const variantById = (variantId: string) => {
        if (!loadedVariants) {
          const ids = [...new Set(visible.flatMap((line) => (line.variantId ? [line.variantId] : [])))];
          loadedVariants = loadVariantNodes(ctx, ids).then((nodes) => new Map(ids.map((id, i) => [id, nodes[i]])));
        }
        return loadedVariants.then((map) => map.get(variantId) ?? null);
      };
      const items = visible.map((line) => {
        const currentQuantity = line.editedQuantity ?? line.quantity;
        const originalMinor = multiplyMinor(line.unitPriceMinor, BigInt(line.quantity));
        const discountedMinor = positiveMinor(subtractMinor(originalMinor, line.discountMinor));
        return {
          id: line.id,
          title: line.productTitle,
          quantity: line.quantity,
          currentQuantity,
          customAttributes: line.attributes,
          originalTotalPrice: money(originalMinor, c),
          discountedTotalPrice: money(discountedMinor, c),
          discountAllocations: [],
          variant: line.variantId ? () => variantById(line.variantId!) : null,
        };
      });
      return connection(items, args, "Order line item");
    },
  };
}

function connection<T extends { id: string }>(items: T[], args: PageArgs, what: string) {
  const { after, before, first, last, reverse } = args;
  const nodes = reverse ? [...items].reverse() : items;
  const edges = nodes.map(node => ({ node, cursor: Buffer.from(node.id).toString("base64url") }));
  const start = after == null ? 0 : edges.findIndex(edge => edge.cursor === after) + 1;
  const end = before == null ? edges.length : edges.findIndex(edge => edge.cursor === before);
  if ((after != null && start === 0) || end < 0) throw new GraphQLError(`Invalid ${what.toLowerCase()} cursor.`, { extensions: { code: "BAD_REQUEST" } });
  const window = edges.slice(start, end);
  const head = window.slice(0, first ?? (last == null ? 250 : window.length));
  const page = last == null ? head : head.slice(Math.max(0, head.length - last));
  return {
    edges: page,
    nodes: page.map(edge => edge.node),
    pageInfo: {
      hasPreviousPage: start > 0 || head.length > page.length,
      hasNextPage: end < edges.length || window.length > head.length,
      startCursor: page[0]?.cursor ?? null,
      endCursor: page.at(-1)?.cursor ?? null,
    },
  };
}

type CartFieldKey = { namespace?: string | null; key: string };

function cartMetafieldId(cartId: string, { namespace, key }: CartFieldKey) {
  return gid("Metafield", derivedLegacyId(`${cartId}:${namespace}.${key}`));
}

function cartMetafield(cart: Cart, { namespace, key }: CartFieldKey) {
  const field = cart.cartMetafields.find((f) => f.namespace === (namespace ?? "custom") && f.key === key);
  if (!field) return null;
  return {
    ...field, __typename: "Metafield", id: cartMetafieldId(cart.id, field),
    list: field.type.startsWith("list."), createdAt: cart.createdAt, updatedAt: cart.updatedAt, parentResource: { ...cart, __typename: "Cart" },
  };
}

type SetInput = CartMetafieldInput & { ownerId: string };

async function setCartMetafields(ctx: Ctx, inputs: SetInput[]) {
  const fail = (code: string | null, message: string, elementIndex?: number, field?: string) => ({
    metafields: null,
    userErrors: [{ code, message, elementIndex, field: field == null ? ["metafields"] : ["metafields", String(elementIndex), field] }],
  });
  if (!inputs.length) return fail("BLANK", "Provide at least one cart metafield.");
  const owner = inputs[0].ownerId;
  const mixed = inputs.findIndex(input => input.ownerId !== owner);
  if (mixed !== -1) return fail("INVALID_OWNER", "All metafields must belong to the same cart.", mixed, "ownerId");
  const fields = validateCartMetafields(inputs);
  if (!Array.isArray(fields)) return fail(fields.code, "Invalid cart metafield input.", fields.elementIndex, fields.field);
  const result = await writeCartMetafields(ctx, owner, { kind: "set", fields });
  if (result === "BUSY") return fail(null, "The cart is busy. Please try again.");
  if (result === "INVALID_OWNER") return fail("INVALID_OWNER", "The cart is unavailable.", 0, "ownerId");
  if (result === "LIMIT") {
    return fail("LESS_THAN_OR_EQUAL_TO", "The cart metafield count or size limit was exceeded.");
  }
  const cart = presentCart(result, ctx);
  return { metafields: fields.map(field => cartMetafield(cart, field)), userErrors: [] };
}

async function deleteCartMetafield(ctx: Ctx, input: { ownerId: string; key: string }) {
  const missing = { deletedId: null, userErrors: [{ code: "METAFIELD_DOES_NOT_EXIST", message: "Cart metafield not found.", field: ["input", "key"] }] };
  const name = cartMetafieldName(input.key);
  if (!name) return missing;
  const result = await writeCartMetafields(ctx, input.ownerId, { kind: "delete", name });
  if (result === "BUSY") return { deletedId: null, userErrors: [{ code: null, message: "The cart is busy. Please try again.", field: ["input"] }] };
  if (result === "INVALID_OWNER") return { deletedId: null, userErrors: [{ code: "INVALID_OWNER", message: "The cart is unavailable.", field: ["input", "ownerId"] }] };
  if (result === "MISSING") return missing;
  return { deletedId: cartMetafieldId(result.deletedFrom, name), userErrors: [] };
}

const cartLines = (cart: Cart, args: PageArgs) => connection(cart.nodes, args, "Cart line");
const deliveryGroups = (cart: Cart, args: PageArgs) => connection(cart.deliveryGroups, args, "Cart delivery group");

const attribute = (parent: { attributes: Attribute[] }, { key }: { key: string }) =>
  parent.attributes.find(attribute => attribute.key === key) ?? null;

async function mutate(change: CartChange, ctx: Parameters<typeof writeCart>[0], id?: string) {
  const payload = await writeCart(ctx, change, id);
  return { ...payload, cart: payload.cart && presentCart(payload.cart, ctx) };
}

type Args<K extends CartChange["kind"]> = Omit<Extract<CartChange, { kind: K }>, "kind"> & { cartId: string };

export const cartResolvers = {
  QueryRoot: {
    cartCompletionAttempt: (_parent, { attemptId }: { attemptId: string }, ctx) => completionAttempt(ctx, attemptId),
    async cart(_parent, { id }: { id: string }, ctx) {
      const cart = await readCart(ctx, id);
      return cart && presentCart(cart, ctx);
    },
  },
  Mutation: {
    cartPaymentUpdate: (_parent, { cartId, payment }: Args<"payment">, ctx) => mutate({ kind: "payment", payment }, ctx, cartId),
    async cartPrepareForCompletion(_parent, { cartId }: { cartId: string }, ctx) {
      const { result, userErrors } = await prepareCompletion(ctx, cartId);
      return { result: result && { ...result, cart: presentCart(result.cart, ctx) }, userErrors };
    },
    cartSubmitForCompletion: (_parent, { cartId, attemptToken }: { cartId: string; attemptToken: string }, ctx) =>
      submitCompletion(ctx, cartId, attemptToken),
    cartMetafieldsSet: (_parent, { metafields }: { metafields: SetInput[] }, ctx) => setCartMetafields(ctx, metafields),
    cartMetafieldDelete: (_parent, { input }: { input: { ownerId: string; key: string } }, ctx) => deleteCartMetafield(ctx, input),
    cartCreate: (_parent, { input }: { input?: CreateInput | null }, ctx) =>
      mutate({ kind: "create", input: input ?? {} }, ctx),
    async cartClone(_parent, { cartId }: { cartId: string }, ctx) {
      const payload = await cloneCart(ctx, cartId);
      return { ...payload, cart: payload.cart && presentCart(payload.cart, ctx) };
    },
    cartRemovePersonalData: (_parent, { cartId }: { cartId: string }, ctx) =>
      mutate({ kind: "removePersonalData" }, ctx, cartId),
    cartLinesAdd: (_parent, { cartId, lines }: Args<"add">, ctx) =>
      mutate({ kind: "add", lines }, ctx, cartId),
    cartLinesUpdate: (_parent, { cartId, lines }: Args<"update">, ctx) =>
      mutate({ kind: "update", lines }, ctx, cartId),
    cartLinesRemove: (_parent, { cartId, lineIds, viewKeys }: Omit<Args<"remove">, "lineIds"> & { lineIds?: string[] | null }, ctx) =>
      mutate({ kind: "remove", lineIds: lineIds ?? [], viewKeys }, ctx, cartId),
    cartDiscountCodesUpdate: (_parent, { cartId, discountCodes }: Args<"discount">, ctx) =>
      mutate({ kind: "discount", discountCodes }, ctx, cartId),
    cartBillingAddressUpdate: (_parent, { cartId, billingAddress }: Args<"billing">, ctx) =>
      mutate({ kind: "billing", billingAddress }, ctx, cartId),
    cartBuyerIdentityUpdate: (_parent, { cartId, buyerIdentity }: Args<"buyer">, ctx) =>
      mutate({ kind: "buyer", buyerIdentity }, ctx, cartId),
    cartGiftCardCodesAdd: (_parent, { cartId, giftCardCodes }: { cartId: string; giftCardCodes: string[] }, ctx) =>
      mutate({ kind: "giftCards", change: { kind: "add", codes: giftCardCodes } }, ctx, cartId),
    cartGiftCardCodesUpdate: (_parent, { cartId, giftCardCodes }: { cartId: string; giftCardCodes: string[] }, ctx) =>
      mutate({ kind: "giftCards", change: { kind: "set", codes: giftCardCodes } }, ctx, cartId),
    cartGiftCardCodesRemove: (_parent, { cartId, appliedGiftCardIds }: { cartId: string; appliedGiftCardIds: string[] }, ctx) =>
      mutate({ kind: "giftCards", change: { kind: "remove", appliedGiftCardIds } }, ctx, cartId),
    cartNoteUpdate: (_parent, { cartId, note }: Args<"note">, ctx) =>
      mutate({ kind: "note", note }, ctx, cartId),
    cartAttributesUpdate: (_parent, { cartId, attributes }: Args<"attributes">, ctx) =>
      mutate({ kind: "attributes", attributes }, ctx, cartId),
    cartDeliveryAddressesAdd: (_parent, { cartId, addresses }: Args<"addressesAdd">, ctx) =>
      mutate({ kind: "addressesAdd", addresses }, ctx, cartId),
    cartDeliveryAddressesReplace: (_parent, { cartId, addresses }: Args<"addressesReplace">, ctx) =>
      mutate({ kind: "addressesReplace", addresses }, ctx, cartId),
    cartDeliveryAddressesUpdate: (_parent, { cartId, addresses }: Args<"addressesUpdate">, ctx) =>
      mutate({ kind: "addressesUpdate", addresses }, ctx, cartId),
    cartDeliveryAddressesRemove: (_parent, { cartId, addressIds }: Args<"addressesRemove">, ctx) =>
      mutate({ kind: "addressesRemove", addressIds }, ctx, cartId),
    cartSelectedDeliveryOptionsUpdate: (_parent, { cartId, selectedDeliveryOptions }: Args<"deliveryOptions">, ctx) =>
      mutate({ kind: "deliveryOptions", selectedDeliveryOptions }, ctx, cartId),
  },
  Cart: {
    lines: cartLines, deliveryGroups, attribute, metafield: cartMetafield,
    metafields: (cart: Cart, { identifiers }: { identifiers: CartFieldKey[] }) => identifiers.map((key) => cartMetafield(cart, key)),
  },
  CartDeliveryGroup: { cartLines: (group: { cartLines: Cart["nodes"] }, args: PageArgs) => connection(group.cartLines, args, "Cart line") },
  // A bundle's line (Shopify's ComponentizableCartLine) answers the same fields a CartLine does, and `lineComponents`.
  ComponentizableCartLine: {
    attribute,
    merchandise(line: Cart["nodes"][number], _args, _ctx, info) {
      const type = info.schema.getType("ProductVariant");
      return isObjectType(type) && type.getFields().id.resolve ? line.catalogMerchandise() : line.merchandise;
    },
    // Shopify: true (the default) lists the line's own discounts; false adds the order-level discount spread across the line.
    discountAllocations: (line: Cart["nodes"][number], { lineLevelOnly }: { lineLevelOnly?: boolean | null }) =>
      lineLevelOnly === false ? line.discountAllocations : line.discountAllocations.filter(a => a.lineLevel),
  },
  CartLine: {
    attribute,
    merchandise(line: Cart["nodes"][number], _args, _ctx, info) {
      const type = info.schema.getType("ProductVariant");
      return isObjectType(type) && type.getFields().id.resolve ? line.catalogMerchandise() : line.merchandise;
    },
    // Shopify: true (the default) lists the line's own discounts; false adds the order-level discount spread across the line.
    discountAllocations: (line: Cart["nodes"][number], { lineLevelOnly }: { lineLevelOnly?: boolean | null }) =>
      lineLevelOnly === false ? line.discountAllocations : line.discountAllocations.filter(a => a.lineLevel),
  },
} satisfies ResolverMap;
