import {
  Kind,
  NoSchemaIntrospectionCustomRule,
  OperationTypeNode,
  buildSchema,
  executeSync,
  getNamedType,
  isInterfaceType,
  isObjectType,
  isUnionType,
  parse,
  specifiedRules,
  validate,
} from "graphql";
import type { DocumentNode, FragmentDefinitionNode, GraphQLFieldResolver, GraphQLNamedType, GraphQLSchema, SelectionSetNode } from "graphql";
import type { FunctionDiscountClass, FunctionTarget, TransformMetafield } from "../db/schema.ts";
import { selectedNamespace } from "../apps/metafield-namespace.ts";
import type { CheckoutPaymentMethod } from "../checkout/payment-methods.ts";
import type { MailingAddress } from "../orders/address.ts";
import { inboundGid, fractionDigits } from "../format.ts";
import { MAX_CONFIGURATION_BYTES, MAX_QUERY_BYTES, MAX_QUERY_COST } from "./limits.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, LINES_DISCOUNT_TARGET, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "./targets.ts";

export type { FunctionDiscountClass };

export type FunctionInputLine = {
  id: string;
  quantity: number;
  attributes: { key: string; value: string }[];
  unitMinor: bigint;
  compareAtMinor: bigint | null;
  subtotalMinor: bigint;
  lineLevelTotalMinor?: bigint;
  currency: string;
  sellingPlanAllocation?: { sellingPlan: { id: string; name: string; description: string | null; recurringDeliveries: boolean } } | null;
  variant: {
    id: string;
    title: string;
    sku: string | null;
    requiresShipping?: boolean;
    weight?: number;
    weightUnit?: "GRAMS";
    product: {
      id: string;
      title: string;
      handle: string;
      vendor: string;
      productType: string;
      isGiftCard?: boolean;
      collectionIds: string[];
      tags?: string[];
    };
  };
};

/** One delivery option as Shopify's CartDeliveryOption shows it: `handle` is the rate's id, `costMinor` what it costs before discounts. */
export type FunctionDeliveryOption = {
  handle: string;
  title: string;
  costMinor: bigint;
  methodType: "SHIPPING" | "PICK_UP" | "LOCAL";
};

/** A shippable set of lines, their destination, and the rates available for that group. */
export type FunctionDeliveryGroup = {
  id: string;
  address: {
    address1: string | null; address2: string | null; city: string | null; provinceCode: string | null;
    countryCode: string | null; zip: string | null; company: string | null; phone: string | null;
    firstName?: string | null; lastName?: string | null;
  } | null;
  cartLines?: FunctionInputLine[];
  options: FunctionDeliveryOption[];
  selectedHandle: string | null;
};

const BUYER_JOURNEY_STEPS = ["CART_INTERACTION", "CHECKOUT_INTERACTION", "CHECKOUT_COMPLETION"] as const;
export type BuyerJourneyStep = typeof BUYER_JOURNEY_STEPS[number];

type FunctionRegistration = {
  id: string;
  appId: string;
  appLegacyId: string;
  installationId: string;
  canReadCustomers: boolean;
  metafields: readonly TransformMetafield[];
};

export type FunctionInputContext = {
  currency: string;
  presentmentCurrencyRate: string;
  subtotalMinor: bigint;
  /** `cart.cost.totalAmount`; the subtotal when absent (the lines target prices before discounts, shipping and tax). */
  totalMinor?: bigint;
  taxMinor?: bigint | null;
  deliveryGroups?: FunctionDeliveryGroup[];
  billingAddress?: MailingAddress | null;
  paymentMethods?: readonly Pick<CheckoutPaymentMethod, "id" | "name" | "placements">[];
  lines: FunctionInputLine[];
  attributes: { key: string; value: string }[];
  buyerIdentity: {
    email: string | null;
    phone?: string | null;
    isAuthenticated: boolean;
    customer: {
      id: string;
      email: string;
      firstName: string | null;
      lastName: string | null;
      tags?: string[];
      numberOfOrders?: number;
    } | null;
  };
  /** Codes the buyer entered that apply to this cart, in Shopify's EnteredDiscountCode shape. */
  enteredDiscountCodes: { code: string; rejectable: boolean }[];
  /** The shop's IANA time zone, which decides the date a function sees in `shop.localTime`. */
  shopTimeZone: string;
  cartTransform?: FunctionRegistration & { blockOnFailure: boolean };
  deliveryCustomization?: FunctionRegistration;
  paymentCustomization?: FunctionRegistration;
  validation?: FunctionRegistration & { blockOnFailure: boolean };
  step?: BuyerJourneyStep;
  language?: string | null;
  country?: string | null;
  cartMetafields?: readonly TransformMetafield[];
  discount: {
    discountClasses: FunctionDiscountClass[];
    configuration: unknown | null;
  };
  now: Date;
};

export type QueryValidationResult =
  | { valid: true }
  | { valid: false; errors: string[] };

export type BuildInputResult =
  | { ok: true; data: Record<string, unknown>; json: string }
  | { ok: false; message: string };

const MAX_QUERY_TOKENS = 1_000;

/** Each target's root fields, as its Shopify input schema has them; every target shares the types below. */
const QUERY_FIELDS: Record<FunctionTarget, string> = {
  [VALIDATION_TARGET]: `cart: Cart!
    buyerJourney: BuyerJourney!
    localization: Localization
    validation: Validation!
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
  [CART_TRANSFORM_TARGET]: `cart: Cart!
    cartTransform: CartTransform!
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
  [LINES_DISCOUNT_TARGET]: `cart: Cart!
    discount: Discount!
    shop: Shop!
    presentmentCurrencyRate: Decimal!
    enteredDiscountCodes: [EnteredDiscountCode!]!`,
  [DELIVERY_DISCOUNT_TARGET]: `cart: Cart!
    discount: Discount!
    shop: Shop!
    presentmentCurrencyRate: Decimal!
    enteredDiscountCodes: [EnteredDiscountCode!]!`,
  [DELIVERY_OPTIONS_TRANSFORM_TARGET]: `cart: Cart!
    deliveryCustomization: DeliveryCustomization!
    localization: Localization
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
  [DELIVERY_CUSTOMIZATION_TARGET]: `cart: Cart!
    deliveryCustomization: DeliveryCustomization!
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
  [PAYMENT_METHODS_TRANSFORM_TARGET]: `cart: Cart!
    paymentCustomization: PaymentCustomization!
    paymentMethods: [PaymentCustomizationPaymentMethod!]!
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
  [PAYMENT_CUSTOMIZATION_TARGET]: `cart: Cart!
    paymentCustomization: PaymentCustomization!
    paymentMethods: [PaymentCustomizationPaymentMethod!]!
    shop: Shop!
    presentmentCurrencyRate: Decimal!`,
};

const VALIDATION_TYPES_SDL = /* GraphQL */ `
  type BuyerJourney {
    step: BuyerJourneyStep
  }
  enum BuyerJourneyStep { ${BUYER_JOURNEY_STEPS.join(" ")} }
  type Validation {
    metafield(namespace: String, key: String!): Metafield
  }
`;

const DELIVERY_TYPES_SDL = /* GraphQL */ `
  extend type ProductVariant {
    inAnyCollection(ids: [ID!]! = []): Boolean!
    inCollections(ids: [ID!]! = []): [CollectionMembership!]!
  }
  enum CartDeliveryGroupType { ONE_TIME_PURCHASE SUBSCRIPTION }
  extend type CartDeliveryGroup {
    cartLines: [CartLine!]!
    groupType: CartDeliveryGroupType!
  }
`;

const CONTEXT_TYPES_SDL = /* GraphQL */ `
  scalar LanguageCode
  scalar CountryCode
  type Language { isoCode: LanguageCode! }
  type Country { isoCode: CountryCode! }
  type Localization {
    language: Language
    country: Country
  }
  extend type Cart {
    metafield(namespace: String, key: String!): Metafield
  }
  extend type MailingAddress {
    firstName: String
    lastName: String
  }
`;

const PAYMENT_TYPES_SDL = /* GraphQL */ `
  enum PaymentCustomizationPaymentMethodPlacement { ACCELERATED_CHECKOUT PAYMENT_METHOD }
  extend type PaymentCustomizationPaymentMethod {
    placements: [PaymentCustomizationPaymentMethodPlacement!]!
  }
`;

const CHECKOUT_COST_SDL = /* GraphQL */ `
  extend type CartCost {
    totalTaxAmount: MoneyV2
  }
`;

const TRANSFORM_TYPES_SDL = /* GraphQL */ `
  extend type Cart {
    billingAddress: MailingAddress
  }
  extend type BuyerIdentity {
    phone: String
  }
  extend type Customer {
    numberOfOrders: Int!
  }
  type CartTransform {
    metafield(namespace: String, key: String!): Metafield
  }
  extend type CartLine {
    sellingPlanAllocation: SellingPlanAllocation
  }
  type SellingPlanAllocation {
    sellingPlan: SellingPlan!
  }
  type SellingPlan {
    id: ID!
    name: String!
    description: String
    recurringDeliveries: Boolean!
  }
  extend type Product {
    isGiftCard: Boolean!
  }
  enum WeightUnit { GRAMS KILOGRAMS OUNCES POUNDS }
  extend type ProductVariant {
    requiresShipping: Boolean!
    weight: Float
    weightUnit: WeightUnit!
  }
`;

const INPUT_TYPES_SDL = /* GraphQL */ `
  scalar Decimal
  scalar CurrencyCode
  scalar JSON

  enum DiscountClass {
    PRODUCT
    ORDER
    SHIPPING
  }

  enum DeliveryMethod {
    SHIPPING
    PICK_UP
    LOCAL
  }

  type CartDeliveryGroup {
    id: ID!
    deliveryAddress: MailingAddress
    deliveryOptions: [CartDeliveryOption!]!
    selectedDeliveryOption: CartDeliveryOption
  }

  type CartDeliveryOption {
    handle: String!
    title: String
    code: String
    deliveryMethodType: DeliveryMethod!
    cost: MoneyV2!
  }

  type MailingAddress {
    address1: String
    address2: String
    city: String
    provinceCode: String
    countryCode: String
    zip: String
    company: String
    phone: String
  }

  type DeliveryCustomization {
    metafield(namespace: String, key: String!): Metafield
  }

  type PaymentCustomization {
    metafield(namespace: String, key: String!): Metafield
  }

  type PaymentCustomizationPaymentMethod {
    id: ID!
    name: String!
  }

  type EnteredDiscountCode {
    code: String!
    rejectable: Boolean!
  }

  type Cart {
    lines: [CartLine!]!
    deliveryGroups: [CartDeliveryGroup!]!
    cost: CartCost!
    buyerIdentity: BuyerIdentity
    attribute(key: String!): Attribute
  }

  type CartLine {
    id: ID!
    quantity: Int!
    cost: CartLineCost!
    merchandise: Merchandise!
    attribute(key: String!): Attribute
  }

  type CartCost {
    subtotalAmount: MoneyV2!
    totalAmount: MoneyV2!
  }

  type CartLineCost {
    amountPerQuantity: MoneyV2!
    compareAtAmountPerQuantity: MoneyV2
    subtotalAmount: MoneyV2!
    totalAmount: MoneyV2!
  }

  type MoneyV2 {
    amount: Decimal!
    currencyCode: CurrencyCode!
  }

  type Attribute {
    key: String!
    value: String
  }

  union Merchandise = ProductVariant

  type ProductVariant {
    id: ID!
    title: String
    sku: String
    product: Product!
  }

  type Product {
    id: ID!
    title: String!
    handle: String!
    vendor: String
    productType: String
    inAnyCollection(ids: [ID!]!): Boolean!
    inCollections(ids: [ID!]!): [CollectionMembership!]!
    inCollection(id: ID!): Boolean!
    hasAnyTag(tags: [String!]!): Boolean!
    hasTags(tags: [String!]!): [HasTagResponse!]!
  }

  type CollectionMembership {
    collectionId: ID!
    isMember: Boolean!
  }

  type HasTagResponse {
    tag: String!
    hasTag: Boolean!
  }

  type BuyerIdentity {
    email: String
    isAuthenticated: Boolean!
    customer: Customer
  }

  type Customer {
    id: ID!
    email: String
    firstName: String
    lastName: String
    hasAnyTag(tags: [String!]!): Boolean!
    hasTags(tags: [String!]!): [HasTagResponse!]!
  }

  type Discount {
    discountClasses: [DiscountClass!]!
    metafield(namespace: String, key: String!): Metafield
  }

  type Metafield {
    value: String!
    jsonValue: JSON
    type: String!
  }

  type Shop {
    localTime: LocalTime!
  }

  type LocalTime {
    date: String!
  }
`;

/** `YYYY-MM-DD` on the wall clock of `timeZone`; an unknown zone falls back to UTC. */
export function localDate(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function formatMinorDecimal(minor: bigint, currency: string): string {
  const digits = fractionDigits(currency.toUpperCase());
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(digits + 1, "0");
  if (digits === 0) return `${neg ? "-" : ""}${abs}`;
  return `${neg ? "-" : ""}${abs.slice(0, -digits)}.${abs.slice(-digits)}`;
}

function moneyV2(minor: bigint, currency: string): { amount: string; currencyCode: string } {
  return { amount: formatMinorDecimal(minor, currency), currencyCode: currency };
}

function findAttribute(
  attributes: readonly { key: string; value: string }[],
  key: string,
): { key: string; value: string } | null {
  const match = attributes.find((attr) => attr.key === key);
  return match ? { key: match.key, value: match.value } : null;
}

function stripCollectionGidTail(id: string): string | null {
  const match = /^gid:\/\/shopify\/Collection\/([\w-]+)(?:\?.*)?$/.exec(inboundGid(id));
  return match ? match[1] : null;
}

function matchesCollectionId(ownedIds: readonly string[], queryId: string): boolean {
  const queryTail = stripCollectionGidTail(queryId);
  for (const owned of ownedIds) {
    if (owned === queryId) return true;
    const ownedTail = stripCollectionGidTail(owned);
    if (queryTail !== null && ownedTail === null && owned === queryTail) return true;
    if (ownedTail !== null && queryTail === null && queryId === ownedTail) return true;
    if (ownedTail !== null && queryTail !== null && ownedTail === queryTail) return true;
  }
  return false;
}

function normalizedTagSet(tags: readonly string[] | undefined): Set<string> {
  return new Set((tags ?? []).map((t) => t.toLowerCase()));
}

function hasAnyTag(owned: readonly string[] | undefined, queryTags: readonly string[]): boolean {
  if (!owned?.length || !queryTags.length) return false;
  const set = normalizedTagSet(owned);
  return queryTags.some((tag) => set.has(tag.toLowerCase()));
}

function hasTags(
  owned: readonly string[] | undefined,
  queryTags: readonly string[],
): { tag: string; hasTag: boolean }[] {
  const set = normalizedTagSet(owned);
  return queryTags.map((tag) => ({ tag, hasTag: set.has(tag.toLowerCase()) }));
}

function tryJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

type MetafieldValue = { value: string; jsonValue: unknown; type: string };

function toMetafieldValue(raw: unknown, type?: unknown): MetafieldValue {
  const fieldType = typeof type === "string" && type.length > 0 ? type : "json";
  if (typeof raw === "string") {
    return { value: raw, jsonValue: tryJsonParse(raw), type: fieldType };
  }
  return {
    value: raw === undefined ? "" : JSON.stringify(raw),
    jsonValue: raw === undefined ? null : raw,
    type: fieldType,
  };
}

type MetafieldConfigEntry = {
  namespace?: unknown;
  key?: unknown;
  value?: unknown;
  type?: unknown;
};

function resolveMetafield(
  cfg: unknown,
  namespace: string | null | undefined,
  key: string,
): MetafieldValue | null {
  if (cfg == null) return null;

  if (typeof cfg === "object" && !Array.isArray(cfg) && Array.isArray((cfg as { metafields?: unknown }).metafields)) {
    const entries = (cfg as { metafields: unknown[] }).metafields;
    const requestedNs = namespace ?? null;
    let fallback: MetafieldConfigEntry | null = null;

    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      const entry = item as MetafieldConfigEntry;
      if (entry.key !== key) continue;
      const entryNs = typeof entry.namespace === "string" ? entry.namespace : null;
      if (entryNs === requestedNs) {
        return toMetafieldValue(entry.value, entry.type);
      }
      if (fallback === null && (requestedNs === null || entryNs === null)) {
        fallback = entry;
      }
    }
    return fallback ? toMetafieldValue(fallback.value, fallback.type) : null;
  }

  return toMetafieldValue(cfg);
}

type InputProduct = FunctionInputLine["variant"]["product"];
type InputCustomer = NonNullable<FunctionInputContext["buyerIdentity"]["customer"]>;

// Each variant inherits the memberships of its product in the cart's catalog snapshot.
type CollectionOwner = InputProduct | FunctionInputLine["variant"];
const collectionIdsOf = (owner: CollectionOwner) => "product" in owner ? owner.product.collectionIds : owner.collectionIds;
const collectionFields = {
  inAnyCollection: (owner: CollectionOwner, args: { ids: string[] }) =>
    args.ids.some((id) => matchesCollectionId(collectionIdsOf(owner), id)),
  inCollections: (owner: CollectionOwner, args: { ids: string[] }) =>
    args.ids.map((id) => ({ collectionId: inboundGid(id), isMember: matchesCollectionId(collectionIdsOf(owner), id) })),
};

const configurationMetafield = (
  owner: FunctionInputContext["discount"],
  args: { namespace?: string | null; key: string },
) => resolveMetafield(owner.configuration, args.namespace, args.key);

const deliveryOption = (option: FunctionDeliveryOption, currency: string) => ({
  handle: option.handle,
  title: option.title,
  code: option.handle,
  deliveryMethodType: option.methodType,
  cost: moneyV2(option.costMinor, currency),
});

function registrationMetafield(
  owner: FunctionRegistration | undefined,
  args: { namespace?: string | null; key: string },
  fields = owner?.metafields,
): MetafieldValue | null {
  if (!owner || !fields) return null;
  const namespace = selectedNamespace(args.namespace, BigInt(owner.appLegacyId));
  if (!namespace) return null;
  const field = fields.find((m) => m.namespace === namespace && m.key === args.key);
  if (!field || Buffer.byteLength(field.value) > MAX_CONFIGURATION_BYTES) return null;
  const { value, type } = field;
  const jsonValue = type === "json" || type === "boolean" || type.startsWith("list.") || type.startsWith("number_")
    ? tryJsonParse(value) : value;
  return { value, type, jsonValue };
}

function buildInputSchema(target: FunctionTarget): GraphQLSchema {
  const payment = target === PAYMENT_METHODS_TRANSFORM_TARGET;
  const validation = target === VALIDATION_TARGET;
  const delivery = target === DELIVERY_OPTIONS_TRANSFORM_TARGET;
  const checkout = payment || validation || delivery;
  const queryType = validation || delivery ? "Input" : "Query";
  const schema = buildSchema(`
    ${INPUT_TYPES_SDL}
    ${checkout || target === CART_TRANSFORM_TARGET ? TRANSFORM_TYPES_SDL : ""}
    ${checkout ? CHECKOUT_COST_SDL : ""}
    ${payment ? PAYMENT_TYPES_SDL : ""}
    ${delivery ? DELIVERY_TYPES_SDL : ""}
    ${validation || delivery ? CONTEXT_TYPES_SDL : ""}
    ${validation ? VALIDATION_TYPES_SDL : ""}
    schema { query: ${queryType} }
    type ${queryType} {
      ${QUERY_FIELDS[target]}
    }
  `);

  const resolvers: Record<string, Record<string, GraphQLFieldResolver<any, FunctionInputContext, any>>> = {
    [queryType]: {
      buyerJourney: (_src, _args, ctx) => ({ step: ctx.step ?? null }),
      localization: (_src, _args, ctx) => {
        // The storefront supplies @inContext values. Never infer them from protected address fields.
        if (!ctx.language && !ctx.country) return null;
        return {
          language: ctx.language ? { isoCode: ctx.language.toUpperCase().replace("-", "_") } : null,
          country: ctx.country ? { isoCode: ctx.country.toUpperCase() } : null,
        };
      },
      validation: (_src, _args, ctx) => ctx.validation ?? {},
      cart: (_src, _args, ctx) => ctx,
      cartTransform: (_src, _args, ctx) => ctx.cartTransform ?? {},
      discount: (_src, _args, ctx) => ctx.discount,
      deliveryCustomization: (_src, _args, ctx) => delivery ? ctx.deliveryCustomization ?? {} : ctx.discount,
      paymentCustomization: (_src, _args, ctx) => payment ? ctx.paymentCustomization ?? {} : ctx.discount,
      paymentMethods: (_src, _args, ctx) => ctx.paymentMethods ?? [],
      shop: (_src, _args, ctx) => ({ localTime: { date: localDate(ctx.now, ctx.shopTimeZone) } }),
      presentmentCurrencyRate: (_src, _args, ctx) => ctx.presentmentCurrencyRate,
      enteredDiscountCodes: (_src, _args, ctx) => ctx.enteredDiscountCodes,
    },
    Cart: {
      lines: (cart: FunctionInputContext) => cart.lines,
      deliveryGroups: (cart: FunctionInputContext) => (cart.deliveryGroups ?? []).map((group) => ({
        id: group.id,
        deliveryAddress: group.address,
        cartLines: group.cartLines,
        // These are the initial checkout shipments. Recurring subscription orders run separately.
        groupType: "ONE_TIME_PURCHASE",
        deliveryOptions: group.options.map((o) => deliveryOption(o, cart.currency)),
        selectedDeliveryOption: (() => {
          const selected = group.options.find((o) => o.handle === group.selectedHandle);
          return selected ? deliveryOption(selected, cart.currency) : null;
        })(),
      })),
      cost: (cart: FunctionInputContext) => ({
        subtotalAmount: moneyV2(cart.subtotalMinor, cart.currency),
        totalAmount: moneyV2(cart.totalMinor ?? cart.subtotalMinor, cart.currency),
        totalTaxAmount: cart.taxMinor == null ? null : moneyV2(cart.taxMinor, cart.currency),
      }),
      buyerIdentity: (cart: FunctionInputContext) => cart.buyerIdentity,
      attribute: (cart: FunctionInputContext, args: { key: string }) => findAttribute(cart.attributes, args.key),
    },
    CartLine: {
      cost: (line: FunctionInputLine) => ({
        amountPerQuantity: moneyV2(line.unitMinor, line.currency),
        compareAtAmountPerQuantity: line.compareAtMinor === null ? null : moneyV2(line.compareAtMinor, line.currency),
        subtotalAmount: moneyV2(line.subtotalMinor, line.currency),
        totalAmount: moneyV2(checkout ? line.lineLevelTotalMinor ?? line.subtotalMinor : line.subtotalMinor, line.currency),
      }),
      merchandise: (line: FunctionInputLine) => line.variant,
      attribute: (line: FunctionInputLine, args: { key: string }) => findAttribute(line.attributes, args.key),
    },
    Product: {
      ...collectionFields,
      inCollection: (product: InputProduct, args: { id: string }) =>
        matchesCollectionId(product.collectionIds, args.id),
      hasAnyTag: (product: InputProduct, args: { tags: string[] }) => hasAnyTag(product.tags, args.tags),
      hasTags: (product: InputProduct, args: { tags: string[] }) => hasTags(product.tags, args.tags),
    },
    Customer: {
      hasAnyTag: (customer: InputCustomer, args: { tags: string[] }) => hasAnyTag(customer.tags, args.tags),
      hasTags: (customer: InputCustomer, args: { tags: string[] }) => hasTags(customer.tags, args.tags),
    },
    Discount: { metafield: configurationMetafield },
    DeliveryCustomization: { metafield: configurationMetafield },
    PaymentCustomization: { metafield: configurationMetafield },
  };

  if (delivery) resolvers.ProductVariant = collectionFields;
  if (validation || delivery) {
    const owner = (ctx: FunctionInputContext) => validation ? ctx.validation : ctx.deliveryCustomization;
    const type = validation ? "Validation" : "DeliveryCustomization";
    resolvers[type] = { metafield: (_owner, args, ctx) => registrationMetafield(owner(ctx), args) };
    resolvers.Cart.metafield = (_cart, args, ctx) => registrationMetafield(owner(ctx), args, ctx.cartMetafields ?? []);
  }
  if (target === CART_TRANSFORM_TARGET) {
    resolvers.CartTransform = { metafield: (_owner, args, ctx) => registrationMetafield(ctx.cartTransform, args) };
  }
  if (payment) {
    resolvers.PaymentCustomization = { metafield: (_owner, args, ctx) => registrationMetafield(ctx.paymentCustomization, args) };
    resolvers.PaymentCustomizationPaymentMethod = {
      placements: (method: CheckoutPaymentMethod) => method.placements ?? ["PAYMENT_METHOD"],
    };
  }

  for (const [typeName, fields] of Object.entries(resolvers)) {
    const type = schema.getType(typeName);
    if (!isObjectType(type)) {
      throw new Error(`Expected object type ${typeName} in ${target} input schema`);
    }
    const schemaFields = type.getFields();
    for (const [fieldName, resolve] of Object.entries(fields)) {
      const field = schemaFields[fieldName];
      // Each target's Query has only its own root fields.
      if (!field && typeName === queryType) continue;
      if (!field) {
        throw new Error(`Unknown field ${typeName}.${fieldName} in ${target} input schema`);
      }
      field.resolve = resolve;
    }
  }

  const merchandise = schema.getType("Merchandise");
  if (isUnionType(merchandise)) {
    merchandise.resolveType = () => "ProductVariant";
  }

  return schema;
}

const INPUT_SCHEMAS = new Map<FunctionTarget, GraphQLSchema>();

/** The input schema of `target`, built once. */
export function inputSchema(target: FunctionTarget): GraphQLSchema {
  let schema = INPUT_SCHEMAS.get(target);
  if (!schema) INPUT_SCHEMAS.set(target, (schema = buildInputSchema(target)));
  return schema;
}

export const DISCOUNT_INPUT_SCHEMA: GraphQLSchema = inputSchema(LINES_DISCOUNT_TARGET);

type ParseAndValidateResult =
  | { valid: true; document: DocumentNode }
  | { valid: false; errors: string[] };

function parseAndValidateQuery(query: string, schema: GraphQLSchema): ParseAndValidateResult {
  if (typeof query !== "string" || query.trim().length === 0) {
    return { valid: false, errors: ["Input query must not be empty"] };
  }

  const byteLength = Buffer.byteLength(query, "utf8");
  if (byteLength > MAX_QUERY_BYTES) {
    return {
      valid: false,
      errors: [`Input query exceeds maximum size of ${MAX_QUERY_BYTES} bytes (got ${byteLength} bytes)`],
    };
  }

  let document: DocumentNode;
  try {
    document = parse(query, { maxTokens: MAX_QUERY_TOKENS });
  } catch (err) {
    return {
      valid: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const operations = document.definitions.filter((def) => def.kind === Kind.OPERATION_DEFINITION);
  const nonQueryOps = operations.filter((op) => op.operation !== OperationTypeNode.QUERY);
  if (nonQueryOps.length > 0) {
    return {
      valid: false,
      errors: nonQueryOps.map((op) => `Input query must only contain query operations (found ${op.operation})`),
    };
  }
  if (operations.length !== 1) {
    return {
      valid: false,
      errors: [`Input query must contain exactly one query operation (found ${operations.length})`],
    };
  }

  // __schema and __type are refused: queryCost cannot price them, and building their output blocks the main thread.
  const validationErrors = validate(schema, document, [...specifiedRules, NoSchemaIntrospectionCustomRule]);
  if (validationErrors.length > 0) {
    return {
      valid: false,
      errors: validationErrors.map((err) => err.message),
    };
  }

  return { valid: true, document };
}

/** Fields Shopify charges 3, with every field under them free. */
const COSTLY_FIELDS = new Set(["hasAnyTag", "hasTags", "inAnyCollection", "inCollections"]);

/**
 * Shopify's input query cost (shopify.dev/docs/api/functions/latest#input-query-limits): each selected leaf costs 1, a field returning a
 * Metafield and the fields in COSTLY_FIELDS cost 3, and containers and __typename cost 0. Every selection is charged, aliases and fragments included.
 * A fragment is costed on its own type condition, so once however often it is spread, and a selection stops counting once it passes MAX_QUERY_COST: a query whose fragments
 * each spread the next twice costs in linear time. So a query within the cap gets its exact cost, and one past it some cost past the cap.
 */
function queryCost(document: DocumentNode, schema: GraphQLSchema): number {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  const fragmentCosts = new Map<string, number>();
  const costOf = (set: SelectionSetNode, parent: GraphQLNamedType): number => {
    let cost = 0;
    for (const sel of set.selections) {
      if (cost > MAX_QUERY_COST) break;
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value === "__typename") continue;
        const field = isObjectType(parent) || isInterfaceType(parent) ? parent.getFields()[sel.name.value] : undefined;
        const type = field && getNamedType(field.type);
        if (type?.name === "Metafield" || COSTLY_FIELDS.has(sel.name.value)) cost += 3;
        else if (sel.selectionSet && type) cost += costOf(sel.selectionSet, type);
        else cost += 1;
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const on = sel.typeCondition ? schema.getType(sel.typeCondition.name.value) : parent;
        if (on) cost += costOf(sel.selectionSet, on);
      } else {
        const fragment = fragments.get(sel.name.value);
        const on = fragment && schema.getType(fragment.typeCondition.name.value);
        if (!on) continue;
        let fragmentCost = fragmentCosts.get(sel.name.value);
        if (fragmentCost === undefined) fragmentCosts.set(sel.name.value, (fragmentCost = costOf(fragment.selectionSet, on)));
        cost += fragmentCost;
      }
    }
    return cost;
  };
  const operation = document.definitions.find((def) => def.kind === Kind.OPERATION_DEFINITION);
  return operation ? costOf(operation.selectionSet, schema.getQueryType()!) : 0;
}

/**
 * Install-time check. The cost cap applies here only: a query stored before it existed keeps building its input at run time,
 * so a discount that applies today still applies.
 */
export function validateInputQuery(query: string, target: FunctionTarget = LINES_DISCOUNT_TARGET): QueryValidationResult {
  const schema = inputSchema(target);
  const result = parseAndValidateQuery(query, schema);
  if (!result.valid) return { valid: false, errors: result.errors };
  const cost = queryCost(result.document, schema);
  if (cost > MAX_QUERY_COST) {
    return { valid: false, errors: [`Query has complexity of ${cost}, which exceeds max complexity of ${MAX_QUERY_COST}`] };
  }
  return { valid: true };
}

// Registrations of one deployment often run back to back. Keep one validated AST per
// target schema. Execution, grants and the buyer's data always come from this invocation.
const lastDocument = new WeakMap<GraphQLSchema, { query: string; document: DocumentNode }>();

export function buildFunctionInput(query: string, ctx: FunctionInputContext, target: FunctionTarget = LINES_DISCOUNT_TARGET): BuildInputResult {
  const schema = inputSchema(target);
  let parsed = lastDocument.get(schema);
  if (!parsed || parsed.query !== query) {
    const result = parseAndValidateQuery(query, schema);
    if (!result.valid) return { ok: false, message: result.errors.join("; ") };
    parsed = { query, document: result.document };
    lastDocument.set(schema, parsed);
  }

  // One cart can have several apps with different live grants. Remove protected subtrees
  // before resolving the query, including fields selected by alias or through a fragment.
  const redact = (target === CART_TRANSFORM_TARGET && ctx.cartTransform?.canReadCustomers !== true)
    || (target === PAYMENT_METHODS_TRANSFORM_TARGET && ctx.paymentCustomization?.canReadCustomers !== true)
    || (target === DELIVERY_OPTIONS_TRANSFORM_TARGET && ctx.deliveryCustomization?.canReadCustomers !== true)
    || (target === VALIDATION_TARGET && ctx.validation?.canReadCustomers !== true);
  const view = redact
    ? {
        ...ctx,
        buyerIdentity: null,
        billingAddress: null,
        deliveryGroups: ctx.deliveryGroups?.map(group => ({ ...group, address: null })),
      }
    : ctx;
  const result = executeSync({
    schema,
    document: parsed.document,
    contextValue: view,
  });

  if (result.errors && result.errors.length > 0) {
    return { ok: false, message: result.errors.map((err) => err.message).join("; ") };
  }
  if (!result.data) {
    return { ok: false, message: "Input query produced no data" };
  }

  try {
    const json = JSON.stringify(result.data);
    const data = JSON.parse(json) as Record<string, unknown>;
    return { ok: true, data, json };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
