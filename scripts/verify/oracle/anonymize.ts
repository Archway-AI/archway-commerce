// pnpm verify anonymize --in <raw-dir> --out <anon-dir> [--salt-file f] [--renumber] [--catalog-review]
//
// Turns a Shopify export (the bulk JSONL src/importer reads; JSON files are anonymized too) into a copy in which every value is either on the
// KEEP-LIST, judged by its key and its shape together, or replaced, whole, by a token. Nothing is kept because no rule recognised it as personal: a
// field or type this file has never heard of is tokenized. docs/verification-oracle.md has the full rules; importer-reader.test.ts keeps the
// lists in step with what src/importer/bulk.ts reads.
//
//   keep-list  ids under id keys, dates under date keys, amounts and counts under their keys, Shopify's exact enum values per key, known type
//              names and gateways, currency/country/province/locale/timezone codes, the catalog (product, variant and collection titles, handles,
//              SKUs, vendor, options, and a reference's when that exact value is in the catalog), an order's own name, and metafield namespaces,
//              keys and values by owner and type.
//   tokenize   every other value, whole: <KIND>_<16 hex of HMAC-SHA256(salt, kind + value)>; an email stays an email, a phone an E.164 number,
//              a path a path, a metafield value a valid value of its type, because the importer and the engine refuse anything else.
//   drop       date of birth and coordinates.
//
// Then, before anything is written:
//   coverage   every leaf path of the input has a status (kept, tokenized or dropped); a path without one fails the run.
//   facts      every keep-list value of the input (businessFacts) is compared with the output; any change fails the run.
//   scan       every output string must be a token or pass the keep-list. Certain kept fields are also checked against tokenized personal values.
//              The scan reports field paths and counts.
// Only a clean run writes anything, and MANIFEST.json, written last, records every file's sha256 and this anonymizer's version: the oracle refuses
// fixtures without it. The salt is written outside the output directory, into a sibling <out>.private/ (mode 0700, the file 0600), unless
// --salt-file names one.
// Exit codes: 0 clean, 1 a check failed (nothing written) or an input file it cannot read, 2 usage error or refusal.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { LEGACY_METAFIELD_TYPES } from "../../../src/importer/records-metafield-types.ts";
import { outsideGit } from "./paths.ts";
import { SCHEMA_KEY_SET } from "./schema-keys.ts";

type J = Record<string, unknown>;

/** Recorded in MANIFEST.json. The oracle requires fixtures to have passed the current anonymizer's checks. */
export const ANONYMIZER_VERSION = "8";
/** Text in a script written without spaces (Chinese, Japanese, Korean, Thai), 2 characters or more: a name there can be two characters long. */
const NO_SPACE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{2,}$/u;

export type Kind = "email" | "phone" | "name" | "address" | "code" | "gift" | "url" | "text" | "slug";
const PREFIX: Record<Kind, string> = { email: "email", phone: "PHONE", name: "NAME", address: "ADDR", code: "CODE", gift: "GIFT", url: "URL", text: "TEXT", slug: "h" };

const norm = (kind: Kind, value: string) => (kind === "phone" ? value.replace(/\D/g, "") : value.trim().toLowerCase());

/** Every token shape Tokens emits, as a whole string. */
const TOKEN = /^(?:email_[0-9a-f]{16}@example\.invalid|\+1555\d{10}|CODE_[0-9A-F]{16}|[A-Z]{2,7}_[0-9a-f]{16}|\/URL_[0-9a-f]{16}|https:\/\/anon\.invalid\/URL_[0-9a-f]{16}|h-[0-9a-f]{16})$/;

export class Tokens {
  readonly emitted = new Set<string>();
  /** Every email, phone and name that was tokenized (trimmed, 3 characters or more): the scan fails when one sits, whole, in a kept id, date, amount
   * or order-name field; the catalog review flags a kept catalog string equal to one. Tags, notes and codes are not collected: "custom" or "SALE"
   * as a tag says nothing about a person and equals Shopify's own namespace or enum. */
  readonly collected = new Set<string>();
  readonly phoneDigits = new Set<string>();
  /** Two-character names ("Li"): too short for the leak scan, but the catalog review matches them as whole words. */
  readonly shortNames = new Set<string>();
  private salt: Buffer;
  constructor(salt: Buffer) { this.salt = salt; }
  private hex(kind: string, value: string, size: number) { return createHmac("sha256", this.salt).update(`${kind}\u0000${value}`).digest("hex").slice(0, size); }
  token(kind: Kind, value: string): string {
    const normalized = norm(kind, value);
    const h = this.hex(kind, normalized, 16);
    // 555 numbers are reserved for fiction; +1555 and ten digits is 14 digits, inside E.164's 15 (src/customer/profile-input.ts:8).
    const out = kind === "email" ? `email_${h}@example.invalid` : kind === "phone" ? `+1555${(BigInt(`0x${h}`) % 10_000_000_000n).toString().padStart(10, "0")}`
      : kind === "code" ? `CODE_${h.toUpperCase()}` : kind === "slug" ? `h-${h}` : `${PREFIX[kind]}_${h}`;
    this.emitted.add(out);
    if ((kind === "email" || kind === "phone" || kind === "name") && value.trim().length >= 3) this.collected.add(value.trim());
    if (kind === "phone") {
      this.phoneDigits.add(normalized);
      this.phoneDigits.add(normalized.slice(-10));
    }
    if (kind === "name" && value.trim().length === 2) this.shortNames.add(value.trim().toLowerCase());
    return out;
  }
  /** Four hex characters for a gift card's last characters (the importer requires exactly four, src/importer/bulk.ts:410). */
  four(value: string): string { const out = this.hex("gift4", value.trim().slice(-4).toLowerCase(), 4); this.emitted.add(out); return out; }
}

// ---- context -------------------------------------------------------------------------------------

const keyOf = (key: string) => key.replace(/_/g, "").toLowerCase();
const gidType = (v: unknown) => (typeof v === "string" ? /^gid:\/\/shopify\/([A-Za-z]+|Model3d)\//.exec(v)?.[1] : undefined);
export const typeOfNode = (n: J): string | undefined => (typeof n.__typename === "string" ? n.__typename : gidType(n.id) ?? gidType(n.admin_graphql_api_id));
/** Every kind of line item reads as LineItem, a MailingAddress as Address. */
const contextOfType = (type: string | undefined) => (type === undefined ? undefined : type === "MailingAddress" ? "Address" : /LineItem$/.test(type) ? "LineItem" : type);

/** The context a nested object without a type of its own gets from its key. Only what keepReason needs: line items, catalog references, metafields. */
const CONTEXT_OF_KEY: Record<string, string> = {
  lastorder: "Order", lineitems: "LineItem", lineitem: "LineItem", exchangelineitems: "LineItem", returnlineitems: "Data", metafields: "Metafield",
  products: "CatalogRef", product: "CatalogRef", variant: "CatalogRef", productvariant: "CatalogRef", productvariants: "CatalogRef", collections: "CatalogRef", collection: "CatalogRef",
};
const PASS_THROUGH = new Set(["nodes", "edges", "node"]);

/** Where a leaf sits. depth 0 is a key of the record itself; `record` is the top-level record's type; `owner` a metafield's owner type. */
export type Ctx = { kind: string; record: string; owner?: string; depth: number; parentKey: string; opaque?: boolean; metaType?: string; metaName?: string; rule?: { column: string; relation: string } };

/** Containers whose contents are never kept, whatever their key or shape: personalization data, payment receipts. Anything kept inside one fails the run. */
const OPAQUE_KEYS = new Set(["customattributes", "properties", "noteattributes", "attributes", "receipt", "receiptjson", "paymentdetails", "gatewaydetails"]);
/** Personalization data: the containers whose values the catalog review compares catalog strings against. */
const PERSONALIZATION_PATH = /(^|\.)(customAttributes|custom_attributes|properties|note_attributes|noteAttributes|attributes)(\[\]|\.)/;
const OPAQUE_PATH = /(^|\.)(customAttributes|custom_attributes|properties|note_attributes|noteAttributes|attributes|receipt|receiptJson|receipt_json|paymentDetails|payment_details|gatewayDetails|gateway_details)(\[\]|\.|$)/;

function childCtx(obj: J, key: string, parent: Ctx): Ctx {
  const own = contextOfType(typeOfNode(obj));
  const through = PASS_THROUGH.has(key);
  const kind = own ?? (through ? parent.kind : CONTEXT_OF_KEY[keyOf(key)] ?? (parent.kind === "Metafield" ? "Metafield" : "Data"));
  const owner = kind === "Metafield" && parent.kind !== "Metafield" ? parent.kind : parent.owner;
  return { kind, record: parent.record, owner, depth: parent.depth + 1, parentKey: through ? parent.parentKey : key, opaque: parent.opaque || OPAQUE_KEYS.has(keyOf(key)) };
}

const REMOVE = Symbol("remove");
type Leaf = (value: unknown, key: string, ctx: Ctx, path: string, at: string) => unknown;
/** What an object key that is not a Shopify field name becomes (the anonymizer tokenizes it; a reader keeps it). */
type RenameKey = (key: string) => string;
/** A field path without indices, the record type first: Order.lineItems[].customAttributes[].value. A key that is not a Shopify field name reads
 * "?", so no report ever holds one. */
const pathOf = (path: string, key: string) => `${path}.${isSchemaKey(key) ? key : "?"}`;
/** A key the anonymizer keeps: a Shopify field name (schema-keys.ts), or a key it already tokenized. */
export const isSchemaKey = (key: string) => SCHEMA_KEY_SET.has(keyOf(key));
/** Containers replaced whole by one token: a receipt is the payment provider's free-form record. */
const WHOLE_OPAQUE = new Set(["receipt", "receiptjson"]);

function mapValue(value: unknown, key: string, ctx: Ctx, path: string, at: string, leaf: Leaf, rename: RenameKey): unknown {
  if (value && typeof value === "object" && WHOLE_OPAQUE.has(keyOf(key))) return leaf(JSON.stringify(value), key, ctx, path, at);
  if (Array.isArray(value)) return value.map((v, i) => mapValue(v, key, ctx, `${path}[]`, `${at}[${i}]`, leaf, rename)).filter((v) => v !== REMOVE);
  if (value && typeof value === "object") return mapObject(value as J, childCtx(value as J, key, ctx), path, at, leaf, rename);
  return leaf(value, key, ctx, path, at);
}

function mapObject(obj: J, parent: Ctx, path: string, at: string, leaf: Leaf, rename: RenameKey): J {
  const out: J = {};
  const isMetafield = parent.kind === "Metafield";
  const type = obj.type;
  const typed = typeof type === "string" && (isMetafield || (parent.record === "Metaobject" && keyOf(parent.parentKey) === "fields"));
  let ctx: Ctx = typed ? { ...parent, metaType: isMetafield ? (LEGACY_METAFIELD_TYPES.get(type) ?? type) : type } : parent;
  // A smart collection rule: its condition is judged by its column and relation.
  if (typeof obj.column === "string" && typeof obj.relation === "string" && "condition" in obj) ctx = { ...ctx, rule: { column: obj.column.toUpperCase(), relation: obj.relation.toUpperCase() } };
  // "namespace.key" of a metafield whose namespace and key are both kept: how the catalog review names a kept value.
  if (parent.kind === "Metafield" && typeof obj.namespace === "string" && typeof obj.key === "string" && keepReason("namespace", obj.namespace, ctx, NO_CATALOG) && keepReason("key", obj.key, ctx, NO_CATALOG)) ctx = { ...ctx, metaName: `${obj.namespace}.${obj.key}` };
  for (const [k, v] of Object.entries(obj)) {
    // Under a key that is not a Shopify field name everything is opaque: tokenized, never kept.
    const known = isSchemaKey(k);
    const here = known ? ctx : { ...ctx, opaque: true };
    const next = mapValue(v, k, here, pathOf(path, k), `${at}.${known ? k : "?"}`, leaf, rename);
    if (next !== REMOVE) out[known ? k : rename(k)] = next;
  }
  return out;
}

/** A record's type as reports name it: a known Shopify type, "Record" for a REST record without one, else "?" (an unknown __typename is data). */
export const typeLabel = (n: J): string => { const t = typeOfNode(n); return t === undefined ? "Record" : TYPE_NAMES.has(t) ? t : "?"; };

/**
 * How many entries of an anonymize-report.json are not what this anonymizer writes: the report travels with the fixtures, so it may hold only
 * numbers, booleans, known labels, known type names and coverage paths made of Shopify field names. Any other string or key anywhere (a catalog
 * string, a name, a path on the person's disk) counts.
 */
const REPORT_KEYS = ["schema", "anonymizerVersion", "renumber", "salt", "files", "records", "coverage", "coverageComplete", "catalogReview", "businessFacts", "leakScan"];
const REVIEW_KEYS = new Set(["distinct", "equalToAName", "flagged", "metafields", "metafieldKeys", "metafieldNamespaces", "conditions"]);
export function reportScan(report: unknown): number {
  const typeOk = (t: string) => t === "?" || t === "Record" || TYPE_NAMES.has(t);
  // A count is a whole number from 0 to 999,999,999 (a 10-digit phone is not one); a review count at most 1,000,000.
  const count = (x: unknown, max = 999_999_999) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= max;
  const counts = (v: unknown, keys?: (k: string) => boolean, max?: number) =>
    !v || typeof v !== "object" || Array.isArray(v) ? 1 : Object.entries(v).filter(([k, x]) => (keys && !keys(k)) || !count(x, max)).length;
  if (!report || typeof report !== "object" || Array.isArray(report)) return 1;
  // Every key the anonymizer writes must be there: a report with its schema or its review deleted is not this anonymizer's.
  let bad = REPORT_KEYS.filter((k) => !(k in report)).length;
  for (const [key, v] of Object.entries(report)) {
    switch (key) {
      case "schema": bad += v === 2 ? 0 : 1; break;
      case "files": bad += count(v) ? 0 : 1; break;
      case "renumber": case "coverageComplete": bad += typeof v === "boolean" ? 0 : 1; break;
      case "anonymizerVersion": bad += v === ANONYMIZER_VERSION ? 0 : 1; break;
      case "salt": bad += v === "outside the output" || v === "--salt-file" ? 0 : 1; break;
      case "records": bad += counts(v, typeOk); break;
      case "catalogReview": bad += counts(v, (k) => REVIEW_KEYS.has(k), 1_000_000) + (v && typeof v === "object" ? [...REVIEW_KEYS].filter((k) => !(k in v)).length : 0); break;
      case "businessFacts": bad += counts(v, (k) => k === "compared" || k === "changed"); break;
      case "leakScan": bad += v && typeof v === "object" && (v as J).clean === true && JSON.stringify((v as J).leaks) === "{}" && Object.keys(v).length === 2 ? 0 : 1; break;
      case "coverage":
        if (!v || typeof v !== "object") { bad++; break; }
        for (const [path, status] of Object.entries(v)) {
          const [type, ...keys] = path.split(".").map((x) => x.replace(/(\[\])+$/, ""));
          if (!typeOk(type) || keys.some((k) => k !== "?" && !isSchemaKey(k))) bad++;
          bad += counts(status, (k) => k === "kept" || k === "tokenized" || k === "dropped") ? 1 : 0;
        }
        break;
      default: bad++;
    }
  }
  return bad;
}

/** Calls `leaf` for every leaf of one top-level record and rebuilds the record from what it returns (REMOVE drops the key). */
function mapRecord(record: J, index: number, ownerOf: (id: string) => string | undefined, leaf: Leaf, rename: RenameKey = (k) => k): J {
  const type = typeOfNode(record) ?? "Record";
  const owner = typeof record.__parentId === "string" ? ownerOf(record.__parentId) : undefined;
  // A record of an unknown type is tokenized whole: nothing says what its ids, dates or amounts are.
  return mapObject(record, { kind: contextOfType(type) ?? type, record: type, owner, depth: 0, parentKey: "", opaque: typeLabel(record) === "?" }, typeLabel(record), String(index), leaf, rename);
}

// ---- the keep-list -------------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/** The only keys a date is kept under (normalized: no underscores, lower case): what Shopify's records and the importer's readers date things by. */
const DATE_KEYS = new Set([
  "createdat", "updatedat", "processedat", "cancelledat", "closedat", "happenedat", "consentupdatedat", "marketingupdatedat", "startsat", "endsat",
  "publishedat", "sendnotificationat", "expireson", "expiresat", "deliveredat", "completedat", "estimateddeliveryat", "inTransitat".toLowerCase(),
  "fulfilledat", "refundedat", "paidat", "occurredat",
]);
const GID = /^gid:\/\/shopify\/(?:[A-Za-z]+|Model3d)\/\d+$/;
/** A customer's address as Shopify writes its id on an order or a customer: a gid with one fixed suffix, and nothing else after the number. */
const ADDRESS_GID = /^gid:\/\/shopify\/MailingAddress\/\d+\?model_name=CustomerAddress$/;
/** An inventory level as Shopify writes its id: a gid with the numeric inventory_item_id parameter, and nothing else. */
const INVENTORY_LEVEL_GID = /^gid:\/\/shopify\/InventoryLevel\/\d+\?inventory_item_id=\d+$/;
/** The only keys an id is kept under (normalized). A gid or a run of digits anywhere else is tokenized (a phone under userId is not an id). */
const ID_KEYS = new Set(["id", "parentid", "admingraphqlapiid", "legacyresourceid", "ownerid", "checkoutid", "orderid", "productid", "variantid",
  "customerid", "locationid", "lineitemid", "refundid", "fulfillmentid", "inventoryitemid", "resourceid", "appid"]);
const DECIMAL = /^-?\d{1,15}\.\d{1,6}$/;
/** The only keys an amount (a decimal string, or digits) is kept under: money, rates and weights the importer and the oracle read. */
const AMOUNT_KEYS = new Set(["amount", "price", "compareatprice", "rate", "ratepercentage", "percentage", "weight", "totalprice", "subtotalprice",
  "totaltax", "totaldiscounts", "totallineitemsprice", "currenttotalprice", "currentsubtotalprice", "currenttotaltax", "currenttotaldiscounts",
  "totaloutstanding", "totalspent", "originalunitprice", "maximumshippingprice", "totalamount", "greaterthanorequaltosubtotal"]);
/** The only keys a count (digits, or a JSON number) is kept under. */
const COUNT_KEYS = new Set(["quantity", "currentquantity", "fulfillablequantity", "refundablequantity", "inventoryquantity", "position", "numberoforders",
  "orderscount", "ordercount", "usagelimit", "usesperorderlimit", "intervalcount", "grams", "greaterthanorequaltoquantity", "aftercycle", "width", "height"]);
/**
 * The values kept under each enum key (normalized key): Shopify's closed sets, upper case. A value is kept only when it is one of them, written
 * all upper case (GraphQL) or all lower case (REST, where "-" may stand for "_"). Any other value under the key is tokenized: a name under
 * status, kind, type, state or gateway is not an enum.
 */
const v = (s: string) => new Set(s.split(" "));
const FINANCIAL = v("PENDING AUTHORIZED PARTIALLY_PAID PAID PARTIALLY_REFUNDED REFUNDED VOIDED EXPIRED");
const FULFILLMENT = v("UNFULFILLED PARTIALLY_FULFILLED FULFILLED RESTOCKED PENDING_FULFILLMENT OPEN IN_PROGRESS ON_HOLD SCHEDULED REQUEST_DECLINED PARTIAL");
const CONSENT = v("SUBSCRIBED NOT_SUBSCRIBED UNSUBSCRIBED PENDING REDACTED");
const SMS_CONSENT = new Set([...CONSENT, "NEVER_SUBSCRIBED"]);
const EMAIL_CONSENT = new Set([...CONSENT, "INVALID"]);
const OPT_IN = v("SINGLE_OPT_IN CONFIRMED_OPT_IN UNKNOWN");
const ENUM_VALUES: Record<string, ReadonlySet<string>> = {
  displayfinancialstatus: FINANCIAL, financialstatus: FINANCIAL, displayfulfillmentstatus: FULFILLMENT, fulfillmentstatus: FULFILLMENT,
  kind: v("SALE AUTHORIZATION CAPTURE REFUND VOID CHANGE EMV_AUTHORIZATION SUGGESTED_REFUND"),
  status: v("ACTIVE ARCHIVED DRAFT UNLISTED SUCCESS FAILURE PENDING ERROR AWAITING_RESPONSE UNKNOWN CANCELLED CANCELED OPEN CLOSED DECLINED REQUESTED EXPIRED SCHEDULED IN_PROGRESS ON_HOLD INCOMPLETE COMPLETED INVOICE_SENT"),
  inventorypolicy: v("DENY CONTINUE"), marketingstate: EMAIL_CONSENT, marketingoptinlevel: OPT_IN, optinlevel: OPT_IN,
  state: new Set([...v("ENABLED DISABLED INVITED DECLINED"), ...EMAIL_CONSENT]),
  // Shopify's own payment gateways; a third-party gateway is tokenized (the same token every time, so the oracle still groups by it).
  gateway: v("SHOPIFY_PAYMENTS MANUAL GIFT_CARD PAYPAL SHOP_CASH SHOP_PAY SHOPIFY_INSTALLMENTS BOGUS CASH EXCHANGE_CREDIT STORE_CREDIT"),
  restocktype: v("RETURN CANCEL NO_RESTOCK LEGACY_RESTOCK"),
  returnreason: v("COLOR DEFECTIVE NOT_AS_DESCRIBED OTHER SIZE_TOO_LARGE SIZE_TOO_SMALL STYLE UNKNOWN UNWANTED WRONG_ITEM"),
  sourcename: v("WEB POS SHOPIFY_DRAFT_ORDER IPHONE ANDROID SUBSCRIPTION_CONTRACT CHECKOUT_NEXT"), source: v("SHOPIFY"),
  adjustmenttype: v("PERCENTAGE FIXED_AMOUNT PRICE"), storefront: v("PUBLIC_READ NONE"), allocationmethod: v("ACROSS EACH ONE"),
  targettype: v("LINE_ITEM SHIPPING_LINE"), targetselection: v("ALL ENTITLED EXPLICIT"),
  type: v("SINGLE_LINE_TEXT_FIELD MULTI_LINE_TEXT_FIELD RICH_TEXT_FIELD NUMBER_INTEGER NUMBER_DECIMAL BOOLEAN DATE DATE_TIME JSON URL COLOR RATING MONEY WEIGHT VOLUME DIMENSION PRODUCT_REFERENCE VARIANT_REFERENCE COLLECTION_REFERENCE FILE_REFERENCE PAGE_REFERENCE METAOBJECT_REFERENCE CUSTOMER_REFERENCE COMPANY_REFERENCE ARTICLE_REFERENCE ORDER_REFERENCE MIXED_REFERENCE PRODUCT_TAXONOMY_VALUE_REFERENCE LINK ID PERCENTAGE FIXED_AMOUNT SHIPPING HTTP FRONTPAGE COLLECTION COLLECTIONS PRODUCT PRODUCTS PAGE BLOG ARTICLE ARTICLES CATALOG SEARCH SHOP_POLICY CUSTOMER_ACCOUNT_PAGE METAOBJECT"),
  sortorder: v("MANUAL BEST_SELLING ALPHA_ASC ALPHA_DESC PRICE_ASC PRICE_DESC CREATED CREATED_DESC MOST_RELEVANT RELEVANCE ID_ASC ID_DESC"),
  discountclasses: v("ORDER PRODUCT SHIPPING"), discountclass: v("ORDER PRODUCT SHIPPING"), interval: v("DAY WEEK MONTH YEAR"),
  column: v("TAG TITLE TYPE VENDOR VARIANT_PRICE VARIANT_COMPARE_AT_PRICE VARIANT_WEIGHT VARIANT_INVENTORY VARIANT_TITLE IS_PRICE_REDUCED PRODUCT_TAXONOMY_NODE_ID PRODUCT_CATEGORY_ID PRODUCT_CATEGORY_ID_WITH_DESCENDANTS PRODUCT_METAFIELD_DEFINITION VARIANT_METAFIELD_DEFINITION"),
  relation: v("EQUALS NOT_EQUALS GREATER_THAN LESS_THAN STARTS_WITH ENDS_WITH CONTAINS NOT_CONTAINS IS_SET IS_NOT_SET"),
  target: v("LINE_ITEM SHIPPING_LINE"), ownerresource: v("CUSTOMER ORDER PRODUCT VARIANT PRODUCT_VARIANT COLLECTION SHOP DRAFT_ORDER"),
  cancelreason: v("CUSTOMER DECLINED FRAUD INVENTORY OTHER STAFF"), unit: v("GRAMS KILOGRAMS OUNCES POUNDS G KG OZ LB"), weightunit: v("GRAMS KILOGRAMS OUNCES POUNDS G KG OZ LB"),
};
/** __typename values kept: the Shopify types the importer, the oracle and the synthetic export know. Any other type name is tokenized. */
const TYPE_NAMES = v("Product ProductVariant ProductOption Collection Customer CustomerEmailAddress CustomerPhoneNumber Order LineItem Refund RefundLineItem RefundShippingLine Return ReturnLineItem ExchangeLineItem Fulfillment FulfillmentLineItem ShippingLine OrderTransaction Metafield DiscountCodeNode DiscountCodeBasic DiscountCodeBxgy DiscountCodeFreeShipping DiscountCodeApp DiscountAutomaticNode DiscountAutomaticBasic DiscountAutomaticBxgy DiscountAutomaticFreeShipping DiscountAutomaticApp DiscountRedeemCode DiscountBuyerSelectionAll DiscountCustomers DiscountCustomerSegments DiscountProducts DiscountCollections DiscountPercentage DiscountAmount DiscountOnQuantity DiscountMinimumQuantity DiscountMinimumSubtotal GiftCard DraftOrder Shop MailingAddress OrderEditAgreement SalesAgreement OrderAgreement RefundAgreement ReturnAgreement CardPaymentDetails Location SellingPlan SellingPlanGroup TaxLine DiscountAllocation MoneyBag MoneyV2 Attribute Page Blog Article MediaImage Image DiscountNode DiscountCountryAll DiscountCountries DiscountCustomerAll DiscountApplication AutomaticDiscountApplication DiscountCodeApplication ManualDiscountApplication ScriptDiscountApplication PricingPercentageValue ProductImage InventoryItem InventoryLevel UrlRedirect Metaobject MetaobjectDefinition SubscriptionContract Menu SellingPlanRecurringBillingPolicy SellingPlanRecurringDeliveryPolicy SellingPlanFixedPricingPolicy SellingPlanRecurringPricingPolicy ExternalVideo Video Model3d");
/** Shopify's built-in manual payment methods, kept exactly as Shopify writes them. */
const MANUAL_GATEWAYS = new Set(["Cash on Delivery (COD)", "Bank Deposit", "Money Order"]);
/** InventoryLevel quantity names (quantities[].name). */
const QUANTITY_NAMES = new Set(["available", "on_hand", "committed", "incoming", "reserved", "damaged", "safety_stock", "quality_control"]);
const TAXONOMY_GID = /^gid:\/\/shopify\/TaxonomyCategory\/[a-z0-9-]{1,40}$/;

/** Whether a __typename is kept. */
export const isTypeName = (t: string) => TYPE_NAMES.has(t);
/** Every enum value on any key's list. */
export const enumValuesOf = () => new Set([...SMS_CONSENT, ...Object.values(ENUM_VALUES).flatMap((x) => [...x])]);

function enumKept(k: string, value: string, set: ReadonlySet<string> | undefined = ENUM_VALUES[k]): boolean {
  // ASCII only: "paıd" upper-cases to PAID, but it is not Shopify's value.
  if (!set || /[^\x20-\x7e]/.test(value) || !(value === value.toUpperCase() || value === value.toLowerCase())) return false;
  const canon = value.toUpperCase().replace(/-/g, "_");
  return set.has(k === "type" && canon.startsWith("LIST.") ? canon.slice(5) : canon);
}
const CODE_KEYS: Record<string, RegExp> = {
  currencycode: /^[A-Z]{3}$/, currency: /^[A-Z]{3}$/, presentmentcurrencycode: /^[A-Z]{3}$/,
  countrycode: /^[A-Z]{2}$/, countrycodev2: /^[A-Z]{2}$/, provincecode: /^[A-Z0-9]{1,3}$/,
  locale: /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/, customerlocale: /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/, acceptlanguage: /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/,
};
/** The IANA time zones this Node knows: a shop's ianaTimezone is kept only when it is one. */
const TIME_ZONES = new Set([...Intl.supportedValuesOf("timeZone"), "UTC", "Etc/UTC"]);
const CATALOG_TYPES = new Set(["Product", "ProductVariant", "Collection"]);
const CATALOG_KEYS = new Set(["title", "handle", "vendor", "producttype", "sku", "barcode", "name", "varianttitle", "displayname", "producttitle"]);
const OPTION_PARENTS = new Set(["selectedoptions", "options", "optionvalues"]);
const ORDER_TYPES = new Set(["Order", "DraftOrder"]);
const ORDER_NAME = /^#?[A-Za-z]{0,3}\d{1,12}$/;
const META_KEYS = new Set(["namespace", "key"]);
// https://shopify.dev/docs/apps/build/metafields/list-of-data-types
const METAFIELD_TYPES = v(
  "antenna_gain area article_reference battery_charge_capacity battery_energy_capacity boolean capacitance " +
  "collection_reference color company_reference concentration customer_reference data_storage_capacity " +
  "data_transfer_rate date date_time dimension display_density distance duration electric_current " +
  "electrical_resistance energy file_reference frequency id illuminance inductance json language link " +
  "luminous_flux mass_flow_rate metaobject_reference mixed_reference money multi_line_text_field " +
  "number_decimal number_integer order_reference page_reference power pressure product_reference " +
  "product_taxonomy_value_reference rating resolution rich_text_field rotational_speed single_line_text_field " +
  "sound_level speed temperature thermal_power url variant_reference voltage volume volumetric_flow_rate " +
  "weight"
);
const LIST_METAFIELD_BASES = v(
  "antenna_gain area article_reference battery_charge_capacity battery_energy_capacity capacitance " +
  "collection_reference color company_reference concentration customer_reference data_storage_capacity " +
  "data_transfer_rate date date_time dimension display_density distance duration electric_current " +
  "electrical_resistance energy file_reference frequency illuminance inductance link luminous_flux " +
  "mass_flow_rate metaobject_reference mixed_reference number_decimal number_integer order_reference " +
  "page_reference power pressure product_reference product_taxonomy_value_reference rating resolution " +
  "rotational_speed single_line_text_field sound_level speed temperature thermal_power url variant_reference " +
  "voltage volume volumetric_flow_rate weight"
);
for (const base of LIST_METAFIELD_BASES) METAFIELD_TYPES.add(`list.${base}`);
/** Smart collection rule columns whose condition is a number, and the relations whose condition is a part of a text. */
const NUMERIC_COLUMNS = new Set(["VARIANT_PRICE", "VARIANT_COMPARE_AT_PRICE", "VARIANT_WEIGHT", "VARIANT_INVENTORY"]);
const TEXT_COLUMNS = new Set(["TITLE", "VENDOR", "TYPE", "VARIANT_TITLE"]);
const METAFIELD_COLUMNS = new Set(["PRODUCT_METAFIELD_DEFINITION", "VARIANT_METAFIELD_DEFINITION"]);
const PART_RELATIONS = new Set(["CONTAINS", "NOT_CONTAINS", "STARTS_WITH", "ENDS_WITH"]);
/** Records whose `type` is the merchant's own name for a kind of entry: tokenized to a slug the engine accepts. */
const SLUG_TYPE_RECORDS = new Set(["Metaobject", "MetaobjectDefinition"]);
const NO_CATALOG: ReadonlySet<string> = new Set();
/** The only metafield keys kept on an owner that is not a product, variant or collection: a key can name a person's detail ("lavinia_birthday"). */
/** The only metafield namespaces kept on an owner that is not a product, variant or collection: Shopify's own. Any other (an app's
 * "app--<id>--...", a merchant's "ottoline_family") is tokenized, the same token every time. */
const OWNER_META_NAMESPACES = new Set(["custom", "shopify", "global", "shopify--discovery--product_recommendation", "shopify--discovery--product_search_boost"]);
const OWNER_META_KEYS = new Set(["tier", "segment", "loyalty_points", "points", "vip", "wholesale", "preferred_language", "language", "source"]);
const SAFE_META_VALUE = /^(-?\d{1,15}(\.\d{1,6})?|true|false|#[0-9a-fA-F]{6})$/;

const REMOVED_KEYS = new Set(["dateofbirth", "birthday", "birthdate", "dob", "latitude", "longitude"]);

/**
 * Why a string may travel unchanged, or undefined when it must be tokenized. `catalog` holds the export's own catalog values (learnCatalog): a line
 * item's title is kept only when that exact title is in it.
 */
export function keepReason(key: string, value: string, ctx: Ctx, catalog: ReadonlySet<string>): string | undefined {
  if (value === "") return "empty";
  const k = keyOf(key);
  if (ctx.opaque || OPAQUE_KEYS.has(k)) return undefined;
  if (ID_KEYS.has(k) && (GID.test(value) || ADDRESS_GID.test(value) || INVENTORY_LEVEL_GID.test(value) || /^\d{1,20}$/.test(value))) return "id";
  if (DATE_KEYS.has(k) && ISO_DATE.test(value)) return "date";
  if (AMOUNT_KEYS.has(k) && (DECIMAL.test(value) || /^-?\d{1,15}$/.test(value))) return "amount";
  if (countKept(k, value, ctx)) return "amount";
  if (k === "state" && keyOf(ctx.parentKey) === "smsmarketingconsent") return enumKept(k, value, SMS_CONSENT) ? "enum" : undefined;
  if (k === "type" && ctx.kind === "Metafield") return (METAFIELD_TYPES.has(value) || LEGACY_METAFIELD_TYPES.has(value)) ? "enum" : undefined;
  if (enumKept(k, value)) return "enum";
  if (k === "gateway" && MANUAL_GATEWAYS.has(value)) return "enum";
  if (k === "sourcename" && /^\d{1,20}$/.test(value)) return "id"; // an app's numeric id
  if (k === "name" && keyOf(ctx.parentKey) === "quantities" && QUANTITY_NAMES.has(value)) return "enum";
  if (k === "value" && keyOf(ctx.parentKey) === "weight" && (DECIMAL.test(value) || /^\d{1,12}$/.test(value))) return "amount";
  if (CATALOG_TYPES.has(ctx.record) && keyOf(ctx.parentKey) === "category" && ((k === "id" && TAXONOMY_GID.test(value)) || k === "fullname" || k === "name")) return "catalog";
  if (k === "condition" && TAXONOMY_GID.test(value)) return "id";
  if (k === "typename" && TYPE_NAMES.has(value)) return "enum";
  if (CODE_KEYS[k]?.test(value)) return "code";
  if (k === "ianatimezone" && TIME_ZONES.has(value)) return "code";
  if (CATALOG_TYPES.has(ctx.record) && ctx.depth === 0 && CATALOG_KEYS.has(k)) return "catalog";
  if (CATALOG_TYPES.has(ctx.record) && ctx.depth === 1 && OPTION_PARENTS.has(keyOf(ctx.parentKey)) && (k === "name" || k === "value" || k === "values")) return "catalog";
  // A line item, or a reference to a product, variant or collection nested in another record: kept only when that exact value is in the catalog.
  if ((ctx.kind === "LineItem" || ctx.kind === "CatalogRef" || (ctx.depth > 0 && CATALOG_TYPES.has(ctx.kind))) && CATALOG_KEYS.has(k) && catalog.has(value)) return "catalog";
  if (k === "condition" && ctx.rule) {
    const { column, relation } = ctx.rule;
    // A title, vendor or type equal to a kept catalog value. A TAG or metafield-definition condition is never kept this way: tags and text
    // metafield values are tokenized, so the condition is tokenized the same way and still names the same tag or value.
    // (case-insensitive, as the engine compares with lower())
    if (TEXT_COLUMNS.has(column) && (catalog.has(value) || [...catalog].some((c) => c.toLowerCase() === value.toLowerCase()))) return "catalog";
    // A plain price, weight or stock number (no leading zero, at most 7 digits before the point): a phone or a date is not one.
    if ((NUMERIC_COLUMNS.has(column) || METAFIELD_COLUMNS.has(column)) && /^-?(0|[1-9]\d{0,6})(\.\d{1,6})?$/.test(value)) return "amount";
    if (METAFIELD_COLUMNS.has(column) && (value === "true" || value === "false")) return "enum";
    if (column === "IS_PRICE_REDUCED" && (value === "true" || value === "false")) return "enum";
    // A part of a kept catalog title, vendor or type ("Stor" in "Story Mug"): kept, and listed in the catalog review.
    if (PART_RELATIONS.has(relation) && TEXT_COLUMNS.has(column) && value.trim().length >= 2 && [...catalog].some((c) => c.toLowerCase().includes(value.toLowerCase()))) return "catalog";
  }
  if (k === "name" && keyOf(ctx.parentKey) === "type" && (ctx.record === "MetaobjectDefinition" || ctx.record === "Metaobject") && METAFIELD_TYPES.has(value)) return "enum"; // a field definition's type
  if (ORDER_TYPES.has(ctx.kind) && k === "name" && ORDER_NAME.test(value)) return "order-name"; // the order's own record, or a reference to it
  if (ctx.kind === "Metafield" && k === "key" && !CATALOG_TYPES.has(ctx.owner ?? "") && !OWNER_META_KEYS.has(value)) return undefined;
  if (ctx.kind === "Metafield" && k === "namespace" && !CATALOG_TYPES.has(ctx.owner ?? "") && !OWNER_META_NAMESPACES.has(value)) return undefined;
  if (ctx.kind === "Metafield" && META_KEYS.has(k) && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return "metafield";
  if (k === "value" && ctx.metaType !== undefined) return metafieldOutput(value, ctx.metaType, ctx.kind === "Metafield" && CATALOG_TYPES.has(ctx.owner ?? ""));
  if (ctx.kind === "Metafield" && k === "value" && CATALOG_TYPES.has(ctx.owner ?? "") && SAFE_META_VALUE.test(value)) return "metafield";
  return undefined;
}

// ---- metafield values, by type --------------------------------------------------------------------

/** What a metafield value of a type that carries no business number becomes: valid for its type, and saying nothing. */
const META_PLACEHOLDER: Record<string, string> = {
  date: "2000-01-01", date_time: "2000-01-01T00:00:00Z", number_integer: "0", number_decimal: "0", boolean: "false", color: "#000000",
  money: '{"amount":"0.00","currency_code":"XXX"}', weight: '{"value":0,"unit":"g"}', dimension: '{"value":0,"unit":"cm"}', volume: '{"value":0,"unit":"ml"}',
  rating: '{"value":0,"scale_min":0,"scale_max":1}',
};
const OBJECT_BASES = new Set(["money", "weight", "dimension", "volume", "rating", "link"]);
const SAFE_SCALAR: Record<string, (v: string) => boolean> = {
  number_integer: (v) => /^-?\d{1,15}$/.test(v), number_decimal: (v) => /^-?\d{1,15}(\.\d{1,6})?$/.test(v), boolean: (v) => v === "true" || v === "false",
  color: (v) => /^#[0-9a-fA-F]{6}$/.test(v),
};
/** A catalog object value made only of numbers, a currency code and a unit: kept on a product, variant or collection. */
const safeObject = (base: string, o: unknown): boolean => {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const e = Object.entries(o as J);
  if (base === "money") return e.length === 2 && typeof (o as J).amount === "string" && DECIMAL.test((o as J).amount as string) && /^[A-Z]{3}$/.test(String((o as J).currency_code));
  if (base === "rating") return e.every(([k, v]) => ["value", "scale_min", "scale_max"].includes(k) && typeof v === "number");
  if (["weight", "dimension", "volume"].includes(base)) return e.length === 2 && typeof (o as J).value === "number" && /^[A-Za-z_]{1,20}$/.test(String((o as J).unit));
  return false;
};
const tokenText = (v: string) => TOKEN.test(v) && !v.startsWith("/");
const anonUrl = (v: string) => /^https:\/\/anon\.invalid\/URL_[0-9a-f]{16}$/.test(v);
const isBase = (base: string, v: unknown, catalog: boolean): "metafield" | "metafield-placeholder" | undefined => {
  if (OBJECT_BASES.has(base) && typeof v === "object") {
    if (catalog && safeObject(base, v)) return "metafield";
    if (base === "link") { const o = v as J; return Object.keys(o).length === 2 && typeof o.text === "string" && tokenText(o.text) && typeof o.url === "string" && anonUrl(o.url) ? "metafield-placeholder" : undefined; }
    return JSON.stringify(v) === META_PLACEHOLDER[base] ? "metafield-placeholder" : undefined;
  }
  // A JSON number in a catalog list (list.number_integer as [1,2]) stays a number.
  if (typeof v === "number") return catalog && ((base === "number_integer" && Number.isInteger(v)) || base === "number_decimal") ? "metafield" : undefined;
  if (typeof v !== "string") return undefined;
  if (OBJECT_BASES.has(base)) { try { return isBase(base, JSON.parse(v), catalog); } catch { return undefined; } }
  if (SAFE_SCALAR[base]) return catalog && SAFE_SCALAR[base](v) ? "metafield" : v === META_PLACEHOLDER[base] ? "metafield-placeholder" : undefined;
  if (base === "date" || base === "date_time") return v === META_PLACEHOLDER[base] ? "metafield-placeholder" : undefined;
  if (base === "url") return anonUrl(v) ? "metafield-placeholder" : undefined;
  if (base === "json") return v === JSON.stringify({ anon: v.slice(9, -2) }) && tokenText(v.slice(9, -2)) ? "metafield-placeholder" : undefined;
  if (base === "rich_text_field") { const m = /^\{"type":"root","children":\[\{"type":"paragraph","children":\[\{"type":"text","value":"([^"]+)"\}\]\}\]\}$/.exec(v); return m && tokenText(m[1]) ? "metafield-placeholder" : undefined; }
  // A reference is kept on a product, variant or collection. Elsewhere it is tokenized: the importer reads metafields only on products (bulk.ts).
  if (/_reference$/.test(base)) return catalog && GID.test(v) ? "metafield" : tokenText(v) ? "metafield-placeholder" : undefined;
  return tokenText(v) ? "metafield-placeholder" : undefined; // text and any type this file does not know
};
/**
 * Why a metafield value of `type` may stand in the output: "metafield" for a catalog owner's number, boolean, colour, money, measurement or rating,
 * or a reference gid; "metafield-placeholder" for what the anonymizer writes in place of anything else (a token, a token URL, {"anon":token}, a fixed date).
 */
function metafieldOutput(value: string, type: string, catalog: boolean): string | undefined {
  const list = /^list\.(.+)$/.exec(type);
  if (!list) return isBase(type, value, catalog);
  let items: unknown;
  try { items = JSON.parse(value); } catch { return undefined; }
  if (!Array.isArray(items)) return undefined;
  const reasons = items.map((x) => isBase(list[1], x, catalog));
  return reasons.every((r) => r === "metafield") ? "metafield" : reasons.every((r) => r !== undefined) ? "metafield-placeholder" : undefined;
}
/** A metafield value rewritten for its type: valid for the engine (src/content/values.ts normalizeValue), keeping only what metafieldOutput allows. */
function metafieldValue(value: string, type: string, catalog: boolean, tok: (kind: Kind, v: string) => string): string {
  const one = (base: string, v: unknown): unknown => {
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (isBase(base, v, catalog) === "metafield") return v;
    if (base === "link") return { text: tok("text", text), url: `https://anon.invalid/${tok("url", text)}` };
    if (OBJECT_BASES.has(base)) return JSON.parse(META_PLACEHOLDER[base]);
    if (META_PLACEHOLDER[base]) return META_PLACEHOLDER[base];
    if (base === "url") return `https://anon.invalid/${tok("url", text)}`;
    if (base === "json") return JSON.stringify({ anon: tok("text", text) });
    if (base === "rich_text_field") return JSON.stringify({ type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: tok("text", text) }] }] });
    return tok("text", text);
  };
  const list = /^list\.(.+)$/.exec(type);
  if (!list) { const out = one(type, OBJECT_BASES.has(type) ? (() => { try { return JSON.parse(value); } catch { return value; } })() : value); return typeof out === "string" ? out : JSON.stringify(out); }
  let items: unknown;
  try { items = JSON.parse(value); } catch { items = []; }
  return JSON.stringify(Array.isArray(items) ? items.map((x) => one(list[1], x)) : []);
}

/** A count is kept only up to 7 digits (a phone number is not a count); a customer has no position. A variant's inventoryQuantity may be
 * negative (oversold) or 1,000,000 and more (a common "unlimited stock" value): it is kept up to 9 digits, still short of a 10-digit phone. */
const STOCK_KINDS = new Set(["Product", "ProductVariant", "InventoryItem", "InventoryLevel", "CatalogRef"]);
function countKept(k: string, value: string, ctx: Ctx): boolean {
  // A stock count only on a product, a variant (nested ones without __typename included) or an inventory record; only it may be negative.
  // and a stock level's quantities[].quantity (on_hand, available, committed ...), which Shopify sends negative when oversold.
  const stock = STOCK_KINDS.has(ctx.kind) || STOCK_KINDS.has(ctx.record);
  if (stock && (k === "inventoryquantity" || (k === "quantity" && keyOf(ctx.parentKey) === "quantities"))) return /^-?\d{1,9}$/.test(value);
  if (!COUNT_KEYS.has(k) || !/^\d{1,7}$/.test(value)) return false;
  return !(k === "position" && ctx.depth === 0 && ctx.kind === "Customer");
}
/** Whether a JSON number may travel: only under an id, amount or count key, or as an order's own number; every other number is tokenized. */
const keptNumber = (k: string, ctx: Ctx, v: number) => !ctx.opaque && (ID_KEYS.has(k) || AMOUNT_KEYS.has(k) || countKept(k, String(v), ctx) || (k === "value" && keyOf(ctx.parentKey) === "weight") || ((k === "number" || k === "ordernumber") && ctx.depth === 0 && ORDER_TYPES.has(ctx.kind)));
const personalNumber = (k: string, ctx: Ctx, v: number) => !keptNumber(k, ctx, v);

/** The catalog values a line item or collection may repeat: product, variant and collection titles, handles, SKUs, vendors, options. */
export function learnCatalog(records: J[]): Set<string> {
  const catalog = new Set<string>(["Default Title"]);
  const productTitle = new Map<string, string>();
  for (const n of records) {
    const type = typeOfNode(n);
    if (!type || !CATALOG_TYPES.has(type)) continue;
    for (const [k, v] of Object.entries(n)) if (CATALOG_KEYS.has(keyOf(k)) && typeof v === "string" && v) catalog.add(v);
    if (type === "Product" && typeof n.title === "string" && typeof n.id === "string") productTitle.set(n.id, n.title);
    const category = n.category as J | undefined;
    if (category && typeof category === "object") for (const key of ["fullName", "name"]) if (typeof category[key] === "string") catalog.add(category[key] as string);
    for (const key of ["selectedOptions", "options"]) for (const o of Array.isArray(n[key]) ? (n[key] as J[]) : []) {
      if (typeof o.name === "string") catalog.add(o.name);
      if (typeof o.value === "string") catalog.add(o.value);
      for (const v of Array.isArray(o.values) ? o.values : []) if (typeof v === "string") catalog.add(v);
    }
  }
  for (const n of records) {
    if (typeOfNode(n) !== "ProductVariant" || typeof n.title !== "string") continue;
    const product = productTitle.get(String(n.__parentId ?? (n.product as J | undefined)?.id ?? ""));
    if (product) catalog.add(`${product} - ${n.title}`);
  }
  return catalog;
}

const ownersOf = (records: J[]) => {
  const owner = new Map<string, string>();
  for (const n of records) { const t = typeOfNode(n); if (typeof n.id === "string" && t) owner.set(n.id, t); }
  return (id: string) => owner.get(id);
};

// ---- the anonymizer ------------------------------------------------------------------------------

/** `leak` names field paths whose values are written back raw: it exists only so the tests can prove the scan catches a leaky anonymizer. */
export type Options = { salt: Buffer; renumber?: boolean; leak?: readonly string[] };
export type Status = { kept: number; tokenized: number; dropped: number };
export type Coverage = Record<string, Status>;

const NAME_KEYS = new Set(["firstname", "lastname", "name", "displayname", "fullname", "contactname", "preferredname"]);
const ADDRESS_KEYS = new Set(["address1", "address2", "city", "zip", "province", "country", "formatted", "formattedarea", "street"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

export class Anonymizer {
  readonly tokens: Tokens;
  readonly coverage: Coverage = {};
  readonly records: Record<string, number> = {};
  private renumber: boolean;
  private leak: Set<string>;
  private numbers = new Map<string, number>();
  private catalog = new Set<string>();
  private ownerOf: (id: string) => string | undefined = () => undefined;
  constructor(opts: Options) {
    this.tokens = new Tokens(opts.salt);
    this.renumber = !!opts.renumber;
    this.leak = new Set(opts.leak ?? []);
  }

  learn(records: J[]) {
    this.catalog = learnCatalog(records);
    this.ownerOf = ownersOf(records);
    if (this.renumber) {
      const orders = records.filter((n) => typeOfNode(n) === "Order").map(orderNumberOf).filter((x): x is number => x !== undefined);
      [...new Set(orders)].sort((a, b) => a - b).forEach((n, i) => this.numbers.set(String(n), i + 1));
    }
  }

  /** Every kept catalog string with how often it was kept: for a person to scan (a personalization app can put a child's name in a variant). */
  readonly catalogKept = new Map<string, number>();
  /** Values from personalization data and notes (lower case, 3 characters or more): a kept catalog string equal to or containing one is flagged. */
  readonly remembered = new Set<string>();
  /** Kept metafield values ("namespace.key = value") and kept metafield keys ("Owner namespace.key"), with counts, for the catalog review. */
  readonly metafieldsKept = new Map<string, number>();
  readonly metafieldKeysKept = new Map<string, number>();
  readonly metafieldNamespacesKept = new Map<string, number>();
  /** Kept smart collection conditions ("COLUMN RELATION condition"), numbers included, for the catalog review. */
  readonly conditionsKept = new Map<string, number>();
  private remember(value: string) {
    const v = value.trim();
    if (v.length >= 3 || NO_SPACE.test(v)) this.remembered.add(v.toLowerCase());
    // and every capitalised word of free text ("Wrap it for Ottilie please" -> wrap, ottilie)
    for (const w of v.match(/\p{Lu}[\p{L}'-]{2,}/gu) ?? []) this.remembered.add(w.toLowerCase());
  }
  /** False once a top-level Metafield of a non-catalog owner had its value kept. */
  catalogMetafieldValuesOnly = true;
  private mark(path: string, status: keyof Status) { (this.coverage[path] ??= { kept: 0, tokenized: 0, dropped: 0 })[status]++; }

  private tokenFor(k: string, value: string, ctx: Ctx): string {
    const t = this.tokens;
    if (k === "lastcharacters") return t.four(value);
    if (k === "maskedcode") return `•••• ${t.four(value)}`;
    // Links first (a query can hold an "@"): a path stays a path, an absolute URL stays an absolute URL, so a redirect or menu link stays valid.
    if (/^\//.test(value.trim()) && k !== "email") return `/${t.token("url", value)}`;
    if (/^https?:\/\//i.test(value.trim())) return `https://anon.invalid/${t.token("url", value)}`;
    // A handle, a blog reference and a metaobject type: a lowercase slug the engine's handle and type rules accept.
    if (k === "handle" || (k === "type" && SLUG_TYPE_RECORDS.has(ctx.record))) return t.token("slug", value);
    if (EMAIL.test(value.trim()) || k === "email" || k === "emailaddress") return t.token("email", value);
    if ((k === "phone" || k === "phonenumber") && (value.match(/\d/g) ?? []).length >= 7) return t.token("phone", value);
    if (k === "code" || k === "discountcodes") return t.token(ctx.kind === "GiftCard" ? "gift" : "code", value);
    if (/^https?:/.test(value.trim())) return t.token("url", value);
    if (NAME_KEYS.has(k)) return t.token("name", value);
    if (ADDRESS_KEYS.has(k)) return t.token("address", value);
    return t.token("text", value);
  }

  private renumbered(value: unknown): unknown {
    const digits = typeof value === "number" ? String(value) : typeof value === "string" ? /\d+/.exec(value)?.[0] : undefined;
    const seq = digits && this.numbers.get(digits);
    if (!seq) return value;
    return typeof value === "number" ? seq : String(value).replace(/\d+/, String(seq));
  }

  private leaf: Leaf = (value, key, ctx, path) => {
    const k = keyOf(key);
    if (REMOVED_KEYS.has(k)) { this.mark(path, "dropped"); return REMOVE; }
    if (ctx.opaque || OPAQUE_KEYS.has(k)) {
      // Inside personalization data or a receipt nothing is kept: a string, number or boolean becomes a token, an empty value is dropped.
      if (value === null || value === "" || value === undefined) { this.mark(path, "dropped"); return REMOVE; }
      if (typeof value === "string" && PERSONALIZATION_PATH.test(path)) this.remember(value);
      this.mark(path, "tokenized");
      return this.leak.has(path) ? value : this.tokenFor(k, String(value), ctx);
    }
    const orderLevel = ctx.depth === 0 && ORDER_TYPES.has(ctx.kind);
    if (typeof value === "string" && (k === "note" || k === "customernote" || k === "returnreasonnote")) this.remember(value);
    if (ctx.kind === "Metafield" && k === "namespace" && typeof value === "string" && keepReason(key, value, ctx, this.catalog)) { const n = `${ctx.owner ?? "?"} ${value}`; this.metafieldNamespacesKept.set(n, (this.metafieldNamespacesKept.get(n) ?? 0) + 1); }
    if (ctx.kind === "Metafield" && k === "key" && typeof value === "string" && keepReason(key, value, ctx, this.catalog)) this.metafieldKeysKept.set(`${ctx.owner ?? "?"} ${ctx.metaName ?? "?"}`, (this.metafieldKeysKept.get(`${ctx.owner ?? "?"} ${ctx.metaName ?? "?"}`) ?? 0) + 1);
    if (typeof value === "string") {
      const reason = keepReason(key, value, ctx, this.catalog);
      if (reason && reason !== "metafield-placeholder") {
        this.mark(path, "kept");
        if (reason === "catalog") this.catalogKept.set(value, (this.catalogKept.get(value) ?? 0) + 1);
        if (k === "condition" && ctx.rule) { const c = `${ctx.rule.column} ${ctx.rule.relation} ${value}`; this.conditionsKept.set(c, (this.conditionsKept.get(c) ?? 0) + 1); }
        if (reason === "metafield" && k === "value") { const name = `${ctx.metaName ?? "?"} = ${value}`; this.metafieldsKept.set(name, (this.metafieldsKept.get(name) ?? 0) + 1); }
        if (ctx.kind === "Metafield" && k === "value" && !CATALOG_TYPES.has(ctx.owner ?? "")) this.catalogMetafieldValuesOnly = false;
        return this.renumber && reason === "order-name" ? this.renumbered(value) : value;
      }
      this.mark(path, "tokenized");
      // A personal record's text (a customer, an order, a draft order, a metafield of one): a catalog string containing it is flagged for review.
      if (!CATALOG_TYPES.has(ctx.record) && !(ctx.kind === "Metafield" && CATALOG_TYPES.has(ctx.owner ?? "")) && !/^(https?:|\/)/.test(value.trim())) this.remember(value);
      if (this.leak.has(path)) return value;
      if (k === "value" && ctx.metaType !== undefined) return metafieldValue(value, ctx.metaType, ctx.kind === "Metafield" && CATALOG_TYPES.has(ctx.owner ?? ""), (kind, v) => this.tokens.token(kind, v));
      return this.tokenFor(k, value, ctx);
    }
    if (typeof value === "number" && personalNumber(k, ctx, value)) {
      this.mark(path, "tokenized");
      return this.leak.has(path) ? value : this.tokenFor(k, String(value), ctx);
    }
    this.mark(path, "kept");
    return this.renumber && orderLevel && typeof value === "number" && ["number", "ordernumber"].includes(k) ? this.renumbered(value) : value;
  };

  /** One top-level record (a JSONL line, or an element of a JSON file). */
  record(record: J, index = 0): J {
    const type = typeLabel(record);
    this.records[type] = (this.records[type] ?? 0) + 1;
    return mapRecord(record, index, this.ownerOf, this.leaf, (k) => `KEY_${this.tokens.token("text", `key\u0000${k}`).slice(5)}`);
  }
}

/** Whether every kept value at a top-level Metafield path belongs to a catalog owner (the path alone cannot say whose metafield it is). */
function metafieldOwnersCatalog(path: string, a: Anonymizer): boolean { return path === "Metafield.value" && a.catalogMetafieldValuesOnly; }

export function orderNumberOf(n: J): number | undefined {
  if (typeof n.number === "number") return n.number;
  const digits = /\d+/.exec(String(n.name ?? ""));
  return digits ? Number(digits[0]) : undefined;
}

/** Leaf paths of `records` (without indices), every one that must get a status. */
export function inputPaths(records: J[]): Set<string> {
  const paths = new Set<string>();
  const ownerOf = ownersOf(records);
  records.forEach((r, i) => mapRecord(r, i, ownerOf, (v, _k, _c, path) => { paths.add(path); return v; }));
  return paths;
}

// ---- the leak scan -------------------------------------------------------------------------------

export type Leak = Record<string, number>;

const tokenShaped = (key: string, value: string) => {
  const k = keyOf(key);
  return TOKEN.test(value) || (k === "lastcharacters" && /^[0-9a-f]{4}$/.test(value)) || (k === "maskedcode" && /^•••• [0-9a-f]{4}$/.test(value));
};

/**
 * Scans an ANONYMIZED export on its own terms: every string must be a token or pass the keep-list (with the catalog learned from the output itself);
 * a JSON number under a personal key, or a key that should have been dropped, is a leak too. With `tokens`, a value the anonymizer tokenized that
 * still sits, whole, in a kept id, date or amount is a leak. Kept metafield integers are also checked against tokenized phone digits.
 * Returns a count for each affected field path.
 */
export function leakScan(records: J[], tokens?: Tokens): Leak {
  const found: Leak = {};
  const catalog = learnCatalog(records);
  const hit = (path: string) => { found[path] = (found[path] ?? 0) + 1; };
  // An object key must be a Shopify field name or a KEY_ token; the path names where, never the key.
  const keys = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x) => keys(x, `${path}[]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (!isSchemaKey(k) && !/^KEY_[0-9a-f]{16}$/.test(k)) hit(`${path}.<key>`); keys(x, pathOf(path, k)); }
  };
  records.forEach((r) => keys(r, typeLabel(r)));
  records.forEach((r, i) => mapRecord(r, i, ownersOf(records), (value, key, ctx, path) => {
    const k = keyOf(key);
    if (REMOVED_KEYS.has(k)) hit(path);
    else if (typeof value === "number" && personalNumber(k, ctx, value)) hit(path);
    else if (typeof value === "boolean" && (ctx.opaque || OPAQUE_KEYS.has(k))) hit(path);
    else if (typeof value === "string" && !tokenShaped(key, value)) {
      const reason = keepReason(key, value, ctx, catalog);
      const matchesPhone = reason === "metafield" && k === "value" && /^-?\d{7,15}$/.test(value) && tokens?.phoneDigits.has(norm("phone", value));
      // A collected email, phone or name is a leak only in a field whose shape a name could not have by accident (never an enum, namespace or code).
      // (An order name is judged by its field, not by what was remembered: a customer's lastOrder.name is the order's own name.)
      if (!reason || (tokens && ["id", "date", "amount"].includes(reason) && tokens.collected.has(value.trim())) || matchesPhone) hit(path);
    }
    return value;
  }));
  return found;
}

// ---- what must not change ------------------------------------------------------------------------

/**
 * Every keep-list value of `records`, in document order, as "path=value": numbers and booleans (except personal numbers) and every string the
 * keep-list keeps, catalog titles, option values and vendor included. With `renumber`, order names and numbers are left out (they change on purpose).
 */
export function businessFacts(records: J[], opts: { renumber?: boolean } = {}): string[] {
  const out: string[] = [];
  const catalog = learnCatalog(records);
  records.forEach((r, i) => mapRecord(r, i, ownersOf(records), (value, key, ctx, _path, at) => {
    const k = keyOf(key);
    if (REMOVED_KEYS.has(k) || ctx.opaque || OPAQUE_KEYS.has(k)) return value;
    const orderLevel = ctx.depth === 0 && ORDER_TYPES.has(ctx.kind);
    if (opts.renumber && ORDER_TYPES.has(ctx.kind) && (k === "name" || (orderLevel && (k === "number" || k === "ordernumber")))) return value;
    const reason = typeof value === "string" ? keepReason(key, value, ctx, catalog) : undefined;
    if (typeof value === "number" ? !personalNumber(k, ctx, value) : typeof value === "boolean" || (reason !== undefined && reason !== "metafield-placeholder")) out.push(`${at}=${String(value)}`);
    return value;
  }));
  return out;
}

// ---- files ---------------------------------------------------------------------------------------

export type ExportFile = { name: string; format: "jsonl" | "json"; records: J[]; shape?: "array" | "object" };
const OWN_FILES = new Set(["salt.key", "MANIFEST.json", "anonymize-report.json"]);
/** A file named like a salt: never read, never accepted as fixtures, listed or not. */
export const saltLike = (name: string) => /(^|\.)salt\.key$|\.private$/i.test(name);
/** macOS Finder's folder settings, the only file skipped without failing the run (it holds no export data). */
const FINDER_FILE = ".DS_Store";

/** The files of an export directory the importer could read: *.jsonl (one record per line) and *.json (an array of records, or one object). */
export function readExport(dir: string): { files: ExportFile[]; unsupported: string[] } {
  const files: ExportFile[] = [];
  const unsupported: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (!statSync(path).isFile() || OWN_FILES.has(name) || saltLike(name) || name === FINDER_FILE) continue;
    const text = readFileSync(path, "utf8");
    // A parse error message can quote the text it choked on: report the file and line only.
    const parse = (s: string, where: string) => { try { return JSON.parse(s) as unknown; } catch { throw new Error(`${where} is not JSON`); } };
    if (name.endsWith(".jsonl")) {
      files.push({ name, format: "jsonl", records: text.split(/\r?\n/).filter((l) => l.trim()).map((l, i) => parse(l, `${name} line ${i + 1}`) as J) });
    } else if (name.endsWith(".json")) {
      const parsed = parse(text, name);
      files.push(Array.isArray(parsed) ? { name, format: "json", records: parsed as J[], shape: "array" } : { name, format: "json", records: [parsed as J], shape: "object" });
    } else {
      unsupported.push(name);
    }
  }
  return { files, unsupported };
}

export const serialize = (f: ExportFile) => (f.format === "jsonl" ? f.records.map((r) => JSON.stringify(r)).join("\n") + "\n" : JSON.stringify(f.shape === "object" ? f.records[0] : f.records, null, 2) + "\n");

/** distinct: kept catalog strings with counts; equalToAName: those equal to a tokenized name, email or phone; flagged: those equal to or containing
 * (case-insensitively, on word boundaries) a tokenized name or a value from personalization data or a note; metafields and metafieldKeys: kept. */
export type CatalogReview = { distinct: Record<string, number>; equalToAName: string[]; flagged: string[]; metafields: Record<string, number>; metafieldKeys: Record<string, number>; metafieldNamespaces: Record<string, number>; conditions: Record<string, number> };
export type Result = { files: ExportFile[]; anonymizer: Anonymizer; coverage: Coverage; gaps: string[]; forbiddenKept: string[]; leaks: Leak; factsCompared: number; factsChanged: number; catalogReview: CatalogReview };

/** Anonymizes a whole export in memory and runs every check on the result. Nothing here writes a file. */
export function anonymizeExport(files: ExportFile[], opts: Options): Result {
  const a = new Anonymizer(opts);
  const input = files.flatMap((f) => f.records);
  a.learn(input);
  let index = 0;
  const out = files.map((f) => ({ ...f, records: f.records.map((r) => a.record(r, index++)) }));
  const output = out.flatMap((f) => f.records);
  const gaps = [...inputPaths(input)].filter((p) => !a.coverage[p]).sort();
  const before = businessFacts(input, { renumber: opts.renumber }), after = businessFacts(output, { renumber: opts.renumber });
  // By path, not by position: one fact added or dropped must not shift every later one.
  const byPath = (facts: string[]) => new Map(facts.map((f) => [f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1)]));
  const was = byPath(before), now = byPath(after);
  const factsChanged = [...was].filter(([p, v]) => now.get(p) !== v).length + [...now.keys()].filter((p) => !was.has(p)).length;
  // Nothing may be kept inside personalization data, a receipt, or a metafield value that is not the catalog's.
  const forbiddenKept = Object.entries(a.coverage).filter(([p, s]) => s.kept > 0 && (OPAQUE_PATH.test(p) || (/(^Metafield|\.metafields(\[\])?)\.value$/.test(p) && !/^(Product|ProductVariant|Collection)\./.test(p) && !metafieldOwnersCatalog(p, a)))).map(([p]) => p).sort();
  const people = new Set([...a.tokens.collected].map((x) => x.toLowerCase()));
  const kept = [...a.catalogKept.keys()].sort();
  const personal = [...new Set([...people, ...a.remembered, ...a.tokens.shortNames])].filter((x) => x.length >= 2);
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matchers = personal.map((x) => new RegExp(`(^|[^\\p{L}\\d])${esc(x)}([^\\p{L}\\d]|$)`, "u"));
  // Scripts written without spaces (Chinese, Japanese, Korean, Thai): a name of 2+ characters matches anywhere inside a catalog string.
  const whole = [...new Set([...people, ...a.remembered, ...a.tokens.shortNames])].filter((x) => (/\p{L}{3}/u.test(x) && x.length >= 4 && a.remembered.has(x)) || NO_SPACE.test(x));
  const sorted = (m: Map<string, number>) => Object.fromEntries([...m.entries()].sort(([x], [y]) => x.localeCompare(y)));
  const catalogReview: CatalogReview = {
    distinct: Object.fromEntries(kept.map((k) => [k, a.catalogKept.get(k)!])), equalToAName: kept.filter((k) => people.has(k.trim().toLowerCase())),
    flagged: kept.filter((k) => matchers.some((m) => m.test(k.toLowerCase())) || whole.some((x) => k.toLowerCase().includes(x))), metafields: sorted(a.metafieldsKept), metafieldKeys: sorted(a.metafieldKeysKept), metafieldNamespaces: sorted(a.metafieldNamespacesKept), conditions: sorted(a.conditionsKept),
  };
  return { files: out, anonymizer: a, coverage: a.coverage, gaps, forbiddenKept, leaks: leakScan(output, a.tokens), factsCompared: before.length, factsChanged, catalogReview };
}

/** The catalog review as the report keeps it: counts only. The lists pair catalog strings with customer data; only --catalog-review prints them. */
const reviewCounts = (c: CatalogReview) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Array.isArray(v) ? v.length : Object.keys(v).length]));

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

export const ANON_USAGE = "Usage: pnpm verify anonymize --in <raw-dir> --out <anon-dir> [--salt-file <file>] [--renumber] [--catalog-review]";

export function anonymizeMain(argv: string[]): number {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: { in: { type: "string" }, out: { type: "string" }, "salt-file": { type: "string" }, renumber: { type: "boolean" }, "catalog-review": { type: "boolean" }, help: { type: "boolean", short: "h" } } }));
  } catch (error) { console.error(`${(error as Error).message}\n${ANON_USAGE}`); return 2; }
  if (values.help) { console.log(ANON_USAGE); return 0; }
  if (!values.in || !values.out) { console.error(`--in and --out are required\n${ANON_USAGE}`); return 2; }
  const input = resolve(values.in);
  if (!existsSync(input) || !statSync(input).isDirectory()) { console.error(`--in ${input} is not a directory`); return 2; }
  const check = outsideGit(values.out);
  if (!check.ok) { console.error(check.reason); return 2; }
  const out = check.path;
  if (/\.private$/.test(out)) { console.error(`refusing to write fixtures to ${out}: a .private directory is where the salt lives`); return 2; }
  if (existsSync(join(out, "salt.key"))) { console.error(`refusing to write to ${out}: it holds a salt.key, and the salt must never travel with the anonymized files`); return 2; }
  if (existsSync(out) && readdirSync(out).length) { console.error(`refusing to write to ${out}: the directory is not empty (each run gets a new directory)`); return 2; }

  // The salt lives outside the output: next to the raw input by default, or where --salt-file says (which must not be inside the output).
  let salt: Buffer, saltPath: string | undefined;
  if (values["salt-file"]) {
    const file = resolve(values["salt-file"]);
    if (file === out || file.startsWith(`${out}/`)) { console.error(`--salt-file ${file} is inside --out ${out}: the salt must never travel with the anonymized files`); return 2; }
    if (!existsSync(file) || !statSync(file).isFile()) { console.error(`--salt-file ${file} does not exist or is not a file`); return 2; }
    salt = readFileSync(file);
    if (salt.length !== 32) { console.error(`--salt-file ${file} must hold exactly 32 bytes`); return 2; }
  } else {
    // A sibling <out>.private/ directory (mode 0700): the gate refuses it as fixtures, and it is not inside the directory that travels.
    saltPath = join(`${out}.private`, "salt.key");
    const at = outsideGit(saltPath);
    if (!at.ok) { console.error(at.reason); return 2; }
    if (existsSync(saltPath)) { console.error(`refusing to overwrite ${saltPath}; pass it as --salt-file to reuse it`); return 2; }
    salt = randomBytes(32);
  }

  if (existsSync(join(input, FINDER_FILE))) console.log(`[anonymize] ignoring ${FINDER_FILE} (macOS Finder settings, no export data)`);
  let read;
  try { read = readExport(input); } catch (error) { console.error(`cannot read ${input}: ${(error as Error).message}`); return 1; }
  const r = anonymizeExport(read.files, { salt, renumber: values.renumber });
  const total = (s: keyof Status) => Object.values(r.coverage).reduce((a, x) => a + x[s], 0);
  console.log(`[anonymize] ${read.files.length} file(s), ${Object.values(r.anonymizer.records).reduce((a, b) => a + b, 0)} record(s): ${total("kept")} kept, ${total("tokenized")} tokenized, ${total("dropped")} dropped`);
  if (values["catalog-review"]) {
    // For the person running it, on their own machine: the catalog strings that would be kept as they are. Nothing is written, not even the salt.
    console.log(`[anonymize] --catalog-review: ${Object.keys(r.catalogReview.distinct).length} distinct catalog strings would be kept (count, value); nothing was written`);
    const named = new Set(r.catalogReview.equalToAName), flagged = new Set(r.catalogReview.flagged);
    for (const [value, n] of Object.entries(r.catalogReview.distinct)) console.log(`  ${String(n).padStart(5)}  ${value}${named.has(value) ? "   <- equal to a tokenized name" : flagged.has(value) ? "   <- contains a customer's value (name, property, note)" : ""}`);
    console.log(`[anonymize] kept metafield values (namespace.key = value) and keys (owner namespace.key):`);
    for (const [value, n] of [...Object.entries(r.catalogReview.metafields), ...Object.entries(r.catalogReview.metafieldKeys), ...Object.entries(r.catalogReview.metafieldNamespaces)]) {
      const flag = / = -?\d{8,}$/.test(value) ? "   <- review long integer" : "";
      console.log(`  ${String(n).padStart(5)}  ${value}${flag}`);
    }
    console.log(`[anonymize] kept smart collection conditions (column relation condition):`);
    for (const [value, n] of Object.entries(r.catalogReview.conditions)) console.log(`  ${String(n).padStart(5)}  ${value}`);
    return 0;
  }
  const failures: string[] = [];
  if (read.unsupported.length) failures.push(`not read (only .json and .jsonl are): ${read.unsupported.join(", ")}`);
  if (r.gaps.length) failures.push(`input paths with no status: ${r.gaps.join(", ")}`);
  if (r.forbiddenKept.length) failures.push(`values kept inside personalization data, a receipt or a personal metafield: ${r.forbiddenKept.join(", ")}`);
  if (r.factsChanged) failures.push(`${r.factsChanged} of ${r.factsCompared} keep-list values changed`);
  const leaks = Object.entries(r.leaks).sort();
  if (leaks.length) failures.push(`leak scan found possible personal data at these field paths (counts only):\n${leaks.map(([p, n]) => `    ${p}: ${n}`).join("\n")}`);
  if (failures.length) {
    // Nothing has been written: a failed run leaves no output that could be mistaken for fixtures.
    console.error(`[anonymize] FAILED; nothing was written to ${out}:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    return 1;
  }

  const report = JSON.stringify({
    schema: 2, anonymizerVersion: ANONYMIZER_VERSION, renumber: !!values.renumber, salt: saltPath ? "outside the output" : "--salt-file", files: r.files.length,
    records: r.anonymizer.records, coverage: r.coverage, coverageComplete: true, catalogReview: reviewCounts(r.catalogReview), businessFacts: { compared: r.factsCompared, changed: 0 }, leakScan: { clean: true, leaks: {} },
  }, null, 2) + "\n";
  if (reportScan(JSON.parse(report))) { console.error(`[anonymize] FAILED; nothing was written to ${out}: the report would hold something other than counts, known labels and Shopify field names`); return 1; }
  const again = outsideGit(out); // checked again right before the first write
  if (!again.ok || again.path !== out) { console.error(again.ok ? `${out} changed while anonymizing` : again.reason); return 2; }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  if (saltPath) { mkdirSync(dirname(saltPath), { recursive: true, mode: 0o700 }); writeFileSync(saltPath, salt, { mode: 0o600, flag: "wx" }); }
  const files = r.files.map((f) => { const text = serialize(f); writeFileSync(join(out, f.name), text, { mode: 0o600, flag: "wx" }); return { name: f.name, sha256: sha256(text), records: f.records.length }; });
  writeFileSync(join(out, "anonymize-report.json"), report, { mode: 0o600, flag: "wx" });
  writeFileSync(join(out, "MANIFEST.json"), JSON.stringify({ schema: 2, anonymizerVersion: ANONYMIZER_VERSION, report: { name: "anonymize-report.json", sha256: sha256(report) }, files }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(`[anonymize] coverage complete, ${r.factsCompared} keep-list values unchanged, leak scan: clean -> ${out}${saltPath ? ` (salt: ${saltPath})` : ""}`);
  return 0;
}

// ---- the oracle's gate ---------------------------------------------------------------------------

/**
 * Whether `dir` is a complete, clean output of this anonymizer, judged on what is in it, not only on what MANIFEST.json says:
 *   - every directory entry is a regular file (no symlink, no subdirectory, no .git) listed in MANIFEST.json, or MANIFEST.json itself;
 *   - MANIFEST.json is of this version, and every listed file and the report match their sha256;
 *   - the report says clean (leak scan, coverage, facts);
 *   - the independent leak scan, run here on the data files, finds nothing (a raw file swapped in with a recomputed manifest fails here).
 * The reason names files, paths and counts, never content.
 */
export function verifyFixtures(dir: string): { ok: true } | { ok: false; reason: string } {
  const no = (why: string) => ({ ok: false as const, reason: `refusing fixtures at ${dir}: ${why}; run pnpm verify anonymize into a new directory (docs/verification-oracle.md)` });
  if (/\.private$/.test(dir.replace(/\/+$/, ""))) return no("it is a .private directory (where the salt lives), not fixtures");
  const manifestPath = join(dir, "MANIFEST.json");
  if (!existsSync(manifestPath)) return no("no MANIFEST.json (not an output of pnpm verify anonymize, or a failed one)");
  let manifest: { anonymizerVersion?: string; report?: { name: string; sha256: string }; files?: { name: string; sha256: string }[] };
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); } catch { return no("MANIFEST.json is not JSON"); }
  if (manifest.anonymizerVersion !== ANONYMIZER_VERSION) return no(`MANIFEST.json is from anonymizer version ${String(manifest.anonymizerVersion)}, this is version ${ANONYMIZER_VERSION}`);
  if (!manifest.report || !Array.isArray(manifest.files)) return no("MANIFEST.json lists no report or files");
  const listed = new Set([...manifest.files.map((f) => f.name), manifest.report.name, "MANIFEST.json"]);
  for (const name of readdirSync(dir)) {
    // The anonymizer never writes one, and its content cannot be checked: delete it (Finder recreates it when the folder is opened).
    if (name === FINDER_FILE) return no(`${name} is in the fixtures; the anonymizer never writes one: delete it (Finder recreates it)`);
    if (saltLike(name)) return no(`${name} is named like a salt; the salt must never travel with the fixtures, listed in MANIFEST.json or not`);
    const st = lstatSync(join(dir, name));
    if (st.isSymbolicLink()) return no(`${name} is a symlink`);
    if (st.isDirectory()) return no(`${name} is a directory; fixtures are flat`);
    if (!listed.has(name)) return no(`${name} is not listed in MANIFEST.json`);
    if (!st.isFile()) return no(`${name} is not a regular file`);
  }
  for (const f of [manifest.report, ...manifest.files]) {
    if (f.name !== basename(f.name)) return no("MANIFEST.json names a file outside the directory");
    const path = join(dir, f.name);
    if (!existsSync(path)) return no(`${f.name} is listed in MANIFEST.json but missing`);
    if (sha256(readFileSync(path)) !== f.sha256) return no(`${f.name} does not match its sha256 in MANIFEST.json`);
  }
  let report: { anonymizerVersion?: string; coverageComplete?: boolean; leakScan?: { clean?: boolean }; businessFacts?: { changed?: number } };
  try { report = JSON.parse(readFileSync(join(dir, manifest.report.name), "utf8")); } catch { return no("anonymize-report.json is not JSON"); }
  if (reportScan(report)) return no("anonymize-report.json holds something other than counts, known labels and Shopify field names");
  if (report.anonymizerVersion !== ANONYMIZER_VERSION || report.leakScan?.clean !== true || report.coverageComplete !== true || report.businessFacts?.changed !== 0) return no("anonymize-report.json does not say clean");
  let records: J[];
  try {
    const data = readExport(dir);
    if (data.unsupported.length) return no(`${data.unsupported.join(", ")} cannot be read`);
    records = data.files.flatMap((f) => f.records);
  } catch (error) { return no((error as Error).message); }
  const leaks = Object.entries(leakScan(records)).sort();
  if (leaks.length) return no(`the leak scan finds values that are neither tokens nor on the keep-list at ${leaks.length} field path(s): ${leaks.slice(0, 20).map(([p, n]) => `${p} (${n})`).join(", ")}`);
  return { ok: true };
}

if (import.meta.main) process.exit(anonymizeMain(process.argv.slice(2)));
