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
import type { FunctionDiscountClass } from "../db/schema.ts";
import { inboundGid, fractionDigits } from "../format.ts";
import { MAX_QUERY_BYTES, MAX_QUERY_COST } from "./limits.ts";

export type { FunctionDiscountClass };

export type FunctionInputLine = {
  id: string;
  quantity: number;
  attributes: { key: string; value: string }[];
  unitMinor: bigint;
  compareAtMinor: bigint | null;
  subtotalMinor: bigint;
  currency: string;
  variant: {
    id: string;
    title: string;
    sku: string | null;
    product: {
      id: string;
      title: string;
      handle: string;
      vendor: string;
      productType: string;
      collectionIds: string[];
      tags?: string[];
    };
  };
};

export type FunctionInputContext = {
  currency: string;
  presentmentCurrencyRate: string;
  subtotalMinor: bigint;
  lines: FunctionInputLine[];
  attributes: { key: string; value: string }[];
  buyerIdentity: {
    email: string | null;
    isAuthenticated: boolean;
    customer: {
      id: string;
      email: string;
      firstName: string | null;
      lastName: string | null;
      tags?: string[];
    } | null;
  };
  /** Codes the buyer entered that apply to this cart, in Shopify's EnteredDiscountCode shape. */
  enteredDiscountCodes: { code: string; rejectable: boolean }[];
  /** The shop's IANA time zone, which decides the date a function sees in `shop.localTime`. */
  shopTimeZone: string;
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

const DISCOUNT_INPUT_SDL = /* GraphQL */ `
  scalar Decimal
  scalar CurrencyCode
  scalar JSON

  enum DiscountClass {
    PRODUCT
    ORDER
    SHIPPING
  }

  type Query {
    cart: Cart!
    discount: Discount!
    shop: Shop!
    presentmentCurrencyRate: Decimal!
    enteredDiscountCodes: [EnteredDiscountCode!]!
  }

  type EnteredDiscountCode {
    code: String!
    rejectable: Boolean!
  }

  type Cart {
    lines: [CartLine!]!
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

function buildDiscountInputSchema(): GraphQLSchema {
  const schema = buildSchema(DISCOUNT_INPUT_SDL);

  const resolvers: Record<string, Record<string, GraphQLFieldResolver<any, FunctionInputContext, any>>> = {
    Query: {
      cart: (_src, _args, ctx) => ctx,
      discount: (_src, _args, ctx) => ctx.discount,
      shop: (_src, _args, ctx) => ({ localTime: { date: localDate(ctx.now, ctx.shopTimeZone) } }),
      presentmentCurrencyRate: (_src, _args, ctx) => ctx.presentmentCurrencyRate,
      enteredDiscountCodes: (_src, _args, ctx) => ctx.enteredDiscountCodes,
    },
    Cart: {
      lines: (cart: FunctionInputContext) => cart.lines,
      cost: (cart: FunctionInputContext) => ({
        subtotalAmount: moneyV2(cart.subtotalMinor, cart.currency),
        totalAmount: moneyV2(cart.subtotalMinor, cart.currency),
      }),
      buyerIdentity: (cart: FunctionInputContext) => cart.buyerIdentity,
      attribute: (cart: FunctionInputContext, args: { key: string }) => findAttribute(cart.attributes, args.key),
    },
    CartLine: {
      cost: (line: FunctionInputLine) => ({
        amountPerQuantity: moneyV2(line.unitMinor, line.currency),
        compareAtAmountPerQuantity: line.compareAtMinor === null ? null : moneyV2(line.compareAtMinor, line.currency),
        subtotalAmount: moneyV2(line.subtotalMinor, line.currency),
        totalAmount: moneyV2(line.subtotalMinor, line.currency),
      }),
      merchandise: (line: FunctionInputLine) => line.variant,
      attribute: (line: FunctionInputLine, args: { key: string }) => findAttribute(line.attributes, args.key),
    },
    Product: {
      inAnyCollection: (product: InputProduct, args: { ids: string[] }) =>
        args.ids.some((id) => matchesCollectionId(product.collectionIds, id)),
      inCollections: (product: InputProduct, args: { ids: string[] }) =>
        args.ids.map((id) => ({ collectionId: inboundGid(id), isMember: matchesCollectionId(product.collectionIds, id) })),
      inCollection: (product: InputProduct, args: { id: string }) =>
        matchesCollectionId(product.collectionIds, args.id),
      hasAnyTag: (product: InputProduct, args: { tags: string[] }) => hasAnyTag(product.tags, args.tags),
      hasTags: (product: InputProduct, args: { tags: string[] }) => hasTags(product.tags, args.tags),
    },
    Customer: {
      hasAnyTag: (customer: InputCustomer, args: { tags: string[] }) => hasAnyTag(customer.tags, args.tags),
      hasTags: (customer: InputCustomer, args: { tags: string[] }) => hasTags(customer.tags, args.tags),
    },
    Discount: {
      metafield: (
        discount: FunctionInputContext["discount"],
        args: { namespace?: string | null; key: string },
      ) => resolveMetafield(discount.configuration, args.namespace, args.key),
    },
  };

  for (const [typeName, fields] of Object.entries(resolvers)) {
    const type = schema.getType(typeName);
    if (!isObjectType(type)) {
      throw new Error(`Expected object type ${typeName} in discount input schema`);
    }
    const schemaFields = type.getFields();
    for (const [fieldName, resolve] of Object.entries(fields)) {
      const field = schemaFields[fieldName];
      if (!field) {
        throw new Error(`Unknown field ${typeName}.${fieldName} in discount input schema`);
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

export const DISCOUNT_INPUT_SCHEMA: GraphQLSchema = buildDiscountInputSchema();

type ParseAndValidateResult =
  | { valid: true; document: DocumentNode }
  | { valid: false; errors: string[] };

function parseAndValidateQuery(query: string): ParseAndValidateResult {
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
  const validationErrors = validate(DISCOUNT_INPUT_SCHEMA, document, [...specifiedRules, NoSchemaIntrospectionCustomRule]);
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
function queryCost(document: DocumentNode): number {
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
        const on = sel.typeCondition ? DISCOUNT_INPUT_SCHEMA.getType(sel.typeCondition.name.value) : parent;
        if (on) cost += costOf(sel.selectionSet, on);
      } else {
        const fragment = fragments.get(sel.name.value);
        const on = fragment && DISCOUNT_INPUT_SCHEMA.getType(fragment.typeCondition.name.value);
        if (!on) continue;
        let fragmentCost = fragmentCosts.get(sel.name.value);
        if (fragmentCost === undefined) fragmentCosts.set(sel.name.value, (fragmentCost = costOf(fragment.selectionSet, on)));
        cost += fragmentCost;
      }
    }
    return cost;
  };
  const operation = document.definitions.find((def) => def.kind === Kind.OPERATION_DEFINITION);
  return operation ? costOf(operation.selectionSet, DISCOUNT_INPUT_SCHEMA.getQueryType()!) : 0;
}

/**
 * Install-time check. The cost cap applies here only: a query stored before it existed keeps building its input at run time,
 * so a discount that applies today still applies.
 */
export function validateInputQuery(query: string): QueryValidationResult {
  const result = parseAndValidateQuery(query);
  if (!result.valid) return { valid: false, errors: result.errors };
  const cost = queryCost(result.document);
  if (cost > MAX_QUERY_COST) {
    return { valid: false, errors: [`Query has complexity of ${cost}, which exceeds max complexity of ${MAX_QUERY_COST}`] };
  }
  return { valid: true };
}

export function buildFunctionInput(query: string, ctx: FunctionInputContext): BuildInputResult {
  const parsed = parseAndValidateQuery(query);
  if (!parsed.valid) {
    return { ok: false, message: parsed.errors.join("; ") };
  }

  const result = executeSync({
    schema: DISCOUNT_INPUT_SCHEMA,
    document: parsed.document,
    contextValue: ctx,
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
