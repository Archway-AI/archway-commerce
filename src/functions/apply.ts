// Runs a shop's enabled Shopify Functions against a cart's priced snapshot, with full fault isolation:
// delivery customizations (hide, rename, move delivery options), line and delivery discount functions (merged through Shopify's
// combination rules) and, at checkout, payment customizations. Every run, failed or not, becomes a row of base.cm__function_runs.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { emailHash } from "../customer/privacy.ts";
import { priceCart } from "../cart/pricing.ts";
import type { CartPricing, PriceContext, PriceDiscount, PriceLine } from "../cart/pricing.ts";
import type { CartRow, Line, PricingVariant } from "../cart/store.ts";
import { CHECKOUT_PAYMENT_METHODS } from "../checkout/payment-methods.ts";
import type { CheckoutPaymentMethod, PaymentPlacement } from "../checkout/payment-methods.ts";
import type { Db } from "../db/client.ts";
import { customers, functionRuns, redactedEmails } from "../db/schema.ts";
import type { FunctionDiscountClass, FunctionTarget } from "../db/schema.ts";
import { gid } from "../format.ts";
import { LOCAL_RATE_PREFIX } from "../fulfillment/local-delivery.ts";
import { logger } from "../ops/log.ts";
import type { VerifiedCustomer } from "../pricing/load.ts";
import type { PlanRow } from "../subscriptions/plans.ts";
import { executeFunction } from "./host.ts";
import { buildFunctionInput } from "./input.ts";
import type { BuyerJourneyStep, FunctionDeliveryGroup, FunctionInputContext, FunctionInputLine } from "./input.ts";
import { FUNCTION_RUN_RETENTION_MS, limitsForCart } from "./limits.ts";
import type { ExecutionLimits } from "./limits.ts";
import { priceCartWithFunctions } from "./merge.ts";
import type { ExecutedFunctionOutput, MergeLine } from "./merge.ts";
import {
  applyCustomizations,
  resolveCartTransforms,
  validateCartTransformOutput,
  validateCartValidationOutput,
  validateDeliveryCustomizationOutput,
  validateDeliveryDiscountOutput,
  validateDiscountFunctionOutput,
  validatePaymentCustomizationOutput,
  validatePaymentMethodsTransformOutput,
} from "./output.ts";
import type { CartTransformOperation, CartValidationError, CustomizationOperation } from "./output.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET, LINES_DISCOUNT_TARGET, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "./targets.ts";

export type { BuyerJourneyStep, CartTransformOperation, CartValidationError };

/** An enabled function inside its schedule window, as src/pricing/load.ts reads it. Any target. */
export type EnabledDiscountFunction = {
  id: string;
  handle: string;
  title: string;
  target: FunctionTarget;
  exportName: string;
  inputQuery: string;
  wasmBytes: Buffer;
  discountClasses: FunctionDiscountClass[];
  combinesWith: { product: boolean; order: boolean; shipping: boolean };
  configuration: unknown | null;
  cartTransform?: FunctionInputContext["cartTransform"];
  paymentCustomization?: FunctionInputContext["paymentCustomization"];
  validation?: FunctionInputContext["validation"];
};

export type PendingFunctionRun = {
  orgId: string;
  paymentCustomizationId?: string;
  validationId?: string;
  functionId: string;
  target: string;
  status: "success" | "failure";
  errorCode: string | null;
  errorMessage: string | null;
  fuelUsed: bigint;
  fuelLimit: bigint;
  memoryBytes: bigint;
  durationMs: number;
  inputJson: unknown | null;
  outputJson: unknown | null;
  logs: string;
  cartId: string | null;
  /** Who the run was for, so a payload written after their erasure is dropped. */
  buyerEmail?: string | null;
  buyerCustomerId?: string | null;
};

type FunctionCart = Pick<CartRow, "id" | "token" | "currency" | "buyerEmail" | "attributes" | "discountCodes"> &
  Partial<Pick<CartRow, "buyerPhone" | "deliveryAddress" | "billingAddress" | "cartMetafields">>;
type FunctionPlan = { plan: Pick<PlanRow, "legacyId" | "name" | "description" | "category"> };

export type ApplyDiscountFunctionsParams = {
  orgId: string;
  cart: FunctionCart;
  entries: readonly { line: Line; variant: PricingVariant; plan?: FunctionPlan | null }[];
  priceLines: readonly PriceLine[];
  basePricing: CartPricing;
  discounts: readonly PriceDiscount[];
  priceContext: PriceContext;
  presentmentCurrencyRate: string;
  verifiedCustomer?: VerifiedCustomer | null;
  functions: readonly EnabledDiscountFunction[];
  /** The shop's IANA time zone (`shops.iana_timezone`); defaults to UTC. */
  shopTimeZone?: string | null;
  shopDomain?: string | null;
  /** Execution limits over the cart's own (tests only: a short timeout). */
  exec?: Partial<ExecutionLimits>;
};

export type ApplyDiscountFunctionsResult = {
  pricing: CartPricing;
  runs: PendingFunctionRun[];
};

const cartLineGid = (token: string, id: string) => `gid://shopify/CartLine/${id}?cart=${token}`;
export const deliveryGroupGid = (token: string) => `gid://shopify/CartDeliveryGroup/${token}`;

const stripNullBytes = (value: string) => value.replaceAll("\0", "");

function safeParseJson(raw: string): unknown | null {
  try {
    // JSONB rejects NUL and unpaired surrogates. Do not let a malformed response sink the whole batch.
    return JSON.parse(raw, (key, value: unknown) => {
      if (key.includes("\0") || !key.isWellFormed()
        || (typeof value === "string" && (value.includes("\0") || !value.isWellFormed()))) throw new Error("Invalid JSONB string");
      return value;
    }) as unknown;
  } catch {
    return null;
  }
}

type Validated<T> = { ok: true; result: T; raw: Record<string, unknown> } | { ok: false; errorCode: string; message: string };

type RunScope = { orgId: string; cartId: string; lineCount: number; exec?: Partial<ExecutionLimits> };

/**
 * Builds `fn`'s input, runs its Wasm, and validates its stdout. Every outcome is one run row; a failure (bad query, trap, limit,
 * timeout, invalid output) gives `result: null`, so the caller goes on as if the function were not installed.
 */
async function runFunction<T>(
  fn: EnabledDiscountFunction,
  ctx: FunctionInputContext,
  scope: RunScope,
  validate: (stdout: string) => Validated<T>,
): Promise<{ run: PendingFunctionRun; result: T | null }> {
  const limits = limitsForCart(scope.lineCount, scope.exec);
  const row = (fields: Partial<PendingFunctionRun> & Pick<PendingFunctionRun, "status">): PendingFunctionRun => ({
    orgId: scope.orgId, functionId: fn.id, target: fn.target, errorCode: null, errorMessage: null, fuelUsed: 0n,
    fuelLimit: BigInt(limits.instructionLimit), memoryBytes: 0n, durationMs: 0, inputJson: null, outputJson: null, logs: "", cartId: scope.cartId,
    ...(fn.paymentCustomization ? { paymentCustomizationId: fn.paymentCustomization.id } : {}),
    ...(fn.validation ? { validationId: fn.validation.id } : {}),
    ...fields,
  });
  const built = buildFunctionInput(fn.inputQuery, ctx, fn.target);
  if (!built.ok) {
    return { run: row({ status: "failure", errorCode: "INPUT_QUERY_ERROR", errorMessage: stripNullBytes(built.message) }), result: null };
  }
  let exec;
  try {
    exec = await executeFunction(fn.wasmBytes, built.json, { ...scope.exec, exportName: fn.exportName, lineCount: scope.lineCount, shopId: scope.orgId });
  } catch (error) {
    const message = stripNullBytes(error instanceof Error ? error.message : String(error));
    return { run: row({ status: "failure", errorCode: "RUNTIME_TRAP", errorMessage: message, inputJson: built.data }), result: null };
  }
  const metrics = {
    fuelUsed: BigInt(Math.max(0, Math.trunc(exec.instructions))),
    fuelLimit: BigInt(Math.max(1, Math.trunc(exec.fuelLimit))),
    memoryBytes: BigInt(Math.max(0, Math.trunc(exec.memoryBytes))),
    durationMs: Math.max(0, Math.trunc(exec.durationMs)),
    logs: stripNullBytes(exec.stderr),
    inputJson: built.data,
  };
  if (exec.status !== "success") {
    return { run: row({ status: "failure", errorCode: exec.errorCode, errorMessage: stripNullBytes(exec.message), ...metrics }), result: null };
  }
  const validated = validate(exec.output);
  if (!validated.ok) {
    const failed = row({ status: "failure", errorCode: validated.errorCode, errorMessage: stripNullBytes(validated.message), outputJson: safeParseJson(exec.output), ...metrics });
    return { run: failed, result: null };
  }
  return { run: row({ status: "success", outputJson: validated.raw, ...metrics }), result: validated.result };
}

/** What every target's input shares: the cart's lines, cost, buyer and delivery group, priced as `pricing` prices them. */
function cartInput(params: Omit<ApplyDiscountFunctionsParams, "functions" | "discounts" | "priceLines" | "basePricing">, pricing: CartPricing) {
  const { cart, entries, verifiedCustomer } = params;
  const lines: FunctionInputLine[] = entries.map((entry, i) => {
    const priced = pricing.lines[i];
    const plan = entry.plan?.plan;
    return {
      id: cartLineGid(cart.token, entry.line.id),
      quantity: entry.line.quantity,
      attributes: entry.line.attributes,
      unitMinor: priced.unitMinor,
      compareAtMinor: priced.compareAtMinor,
      subtotalMinor: priced.subtotalMinor,
      lineLevelTotalMinor: priced.lineLevelTotalMinor,
      currency: cart.currency,
      sellingPlanAllocation: plan ? {
        sellingPlan: {
          id: gid("SellingPlan", plan.legacyId), name: plan.name, description: plan.description,
          recurringDeliveries: plan.category === "SUBSCRIPTION",
        },
      } : null,
      variant: {
        id: gid("ProductVariant", entry.variant.legacyId),
        title: entry.variant.title,
        sku: entry.variant.sku,
        requiresShipping: entry.variant.requiresShipping,
        weight: entry.variant.weightGrams,
        weightUnit: "GRAMS",
        product: {
          id: entry.variant.product.id,
          title: entry.variant.product.title,
          handle: entry.variant.product.handle,
          vendor: entry.variant.product.vendor,
          productType: entry.variant.product.productType,
          isGiftCard: entry.variant.isGiftCard,
          collectionIds: [...entry.variant.collectionIds, ...(entry.variant.collectionGids ?? [])],
          tags: entry.variant.product.tags ?? [],
        },
      },
    };
  });
  const buyerIdentity: FunctionInputContext["buyerIdentity"] = {
    email: verifiedCustomer?.email ?? cart.buyerEmail ?? null,
    phone: verifiedCustomer?.phone ?? cart.buyerPhone ?? null,
    isAuthenticated: Boolean(verifiedCustomer),
    customer: verifiedCustomer
      ? {
          id: gid("Customer", verifiedCustomer.legacyId),
          email: verifiedCustomer.email,
          firstName: verifiedCustomer.firstName,
          lastName: verifiedCustomer.lastName,
          tags: verifiedCustomer.tags,
          numberOfOrders: verifiedCustomer.numberOfOrders,
        }
      : null,
  };
  const ship = pricing.engine.shipping;
  const address = cart.deliveryAddress ?? null;
  const deliveryGroups: FunctionDeliveryGroup[] = ship.required ? [{
    id: deliveryGroupGid(cart.token),
    address: address && {
      address1: address.address1 ?? null, address2: address.address2 ?? null, city: address.city ?? null, provinceCode: address.provinceCode ?? null,
      countryCode: address.countryCode, zip: address.zip ?? null, company: address.company ?? null, phone: address.phone ?? null,
      firstName: address.firstName ?? null, lastName: address.lastName ?? null,
    },
    options: ship.options.map((o) => ({
      handle: o.id, title: o.title, costMinor: o.amountMinor,
      methodType: o.kind === "pickup" ? "PICK_UP" : o.id.startsWith(LOCAL_RATE_PREFIX) ? "LOCAL" : "SHIPPING",
    })),
    selectedHandle: ship.selectedId,
  }] : [];
  const context = (fn: EnabledDiscountFunction): FunctionInputContext => ({
    currency: cart.currency,
    presentmentCurrencyRate: params.presentmentCurrencyRate,
    subtotalMinor: pricing.subtotalMinor,
    lines,
    deliveryGroups: ship.options.length || fn.target === VALIDATION_TARGET ? deliveryGroups : [],
    billingAddress: cart.billingAddress,
    attributes: cart.attributes,
    buyerIdentity,
    enteredDiscountCodes: pricing.discountCodes.flatMap((c) => (c.applicable ? [{ code: c.code, rejectable: true }] : [])),
    shopTimeZone: params.shopTimeZone || "UTC",
    cartTransform: fn.cartTransform,
    paymentCustomization: fn.paymentCustomization,
    validation: fn.validation,
    discount: { discountClasses: fn.discountClasses, configuration: fn.configuration },
    now: params.priceContext.now ?? new Date(),
  });
  // Internal erasure markers are independent of the fields an app may receive in its guest input.
  const withBuyer = (runs: PendingFunctionRun[]) => {
    for (const run of runs) {
      run.buyerEmail = buyerIdentity.email;
      run.buyerCustomerId = verifiedCustomer?.id ?? null;
    }
    return runs;
  };
  return { context, withBuyer };
}

/** Transforms run in activation order against the same pre-discount costs. Apply winners only after all apps have returned. */
export async function applyCartTransforms(
  params: ApplyDiscountFunctionsParams,
): Promise<{ operations: CartTransformOperation[]; runs: PendingFunctionRun[]; blocked: boolean }> {
  const transforms = params.functions.filter((fn) => fn.target === CART_TRANSFORM_TARGET && fn.cartTransform);
  if (!transforms.length) return { operations: [], runs: [], blocked: false };
  const { orgId, cart, entries } = params;
  const scope: RunScope = { orgId, cartId: cart.id, lineCount: entries.length, exec: params.exec };
  const input = cartInput(params, params.basePricing);
  const lines = new Map<string, Line>();
  for (const { line } of entries) {
    lines.set(cartLineGid(cart.token, line.id), line);
    lines.set(gid("CartLine", line.id), line);
  }
  const operations: CartTransformOperation[] = [];
  const runs: PendingFunctionRun[] = [];
  let blocked = false;
  for (const fn of transforms) {
    const { blockOnFailure } = fn.cartTransform!;
    const { run, result } = await runFunction(fn, input.context(fn), scope, (out) => validateCartTransformOutput(out, {
      functionId: fn.id, blockOnFailure, lines, currency: cart.currency, shopDomain: params.shopDomain,
    }));
    runs.push(run);
    if (result) operations.push(...result);
    else if (blockOnFailure) blocked = true;
  }
  return { operations: resolveCartTransforms(operations), runs: input.withBuyer(runs), blocked };
}

type Shipping = NonNullable<PriceContext["shipping"]>;

/** The shop's shipping without the rates named in `hidden`. A function can only take rates away, never add or reprice one. */
function withoutRates(shipping: Shipping, hidden: ReadonlySet<string>): Shipping {
  return {
    ...shipping,
    ...(shipping.zones ? { zones: shipping.zones.map((z) => ({ ...z, rates: z.rates.filter((r) => !hidden.has(r.id)) })) } : {}),
    ...(shipping.pickup ? { pickup: shipping.pickup.filter((r) => !hidden.has(r.id)) } : {}),
  };
}

/** Renames and moves the priced delivery options, and drops any hidden one that is not the selected one. Never changes a price. */
function customizeOptions(pricing: CartPricing, ops: readonly CustomizationOperation[]): CartPricing {
  if (ops.length === 0) return pricing;
  const ship = pricing.engine.shipping;
  const kept = ops.filter((op) => !(op.kind === "hide" && op.ref === ship.selectedId));
  const options = applyCustomizations(ship.options, kept, (o) => o.id, (o, title) => ({ ...o, title }));
  return { ...pricing, engine: { ...pricing.engine, shipping: { ...ship, options } } };
}

/**
 * Runs the shop's delivery customizations, then its line and delivery discount functions, and prices the cart with every valid
 * output through Shopify's combination rules. A function that fails is recorded and skipped: cart reads, cart writes and checkout
 * never fail because of one.
 */
export async function applyDiscountFunctions(
  params: ApplyDiscountFunctionsParams,
): Promise<ApplyDiscountFunctionsResult> {
  const { orgId, cart, entries, priceLines, discounts, functions } = params;
  const pricingFunctions = functions.filter((fn) => fn.target !== VALIDATION_TARGET && fn.target !== PAYMENT_CUSTOMIZATION_TARGET
    && fn.target !== PAYMENT_METHODS_TRANSFORM_TARGET && fn.target !== CART_TRANSFORM_TARGET);
  if (pricingFunctions.length === 0) {
    return { pricing: params.basePricing, runs: [] };
  }
  const now = params.priceContext.now ?? new Date();
  const scope: RunScope = { orgId, cartId: cart.id, lineCount: entries.length, exec: params.exec };
  const runs: PendingFunctionRun[] = [];
  let basePricing = params.basePricing;
  let priceContext: PriceContext = { ...params.priceContext, now };
  let input = cartInput(params, basePricing);

  // 1. Delivery customizations see the shop's options. A hide takes the rate out before anything is priced, so the default option and
  //    the totals are those of the options left; one that would leave no option at all is ignored, so a function cannot stop checkout.
  const deliveryOps: CustomizationOperation[] = [];
  const customizations = pricingFunctions.filter((fn) => fn.target === DELIVERY_CUSTOMIZATION_TARGET);
  if (customizations.length && basePricing.engine.shipping.options.length) {
    for (const fn of customizations) {
      const { run, result } = await runFunction(fn, input.context(fn), scope, validateDeliveryCustomizationOutput);
      runs.push(run);
      if (result) deliveryOps.push(...result);
    }
    const offered = basePricing.engine.shipping.options.map((o) => o.id);
    const hidden = new Set(deliveryOps.flatMap((op) => (op.kind === "hide" && offered.includes(op.ref) ? [op.ref] : [])));
    if (hidden.size && priceContext.shipping && offered.some((id) => !hidden.has(id))) {
      priceContext = { ...priceContext, shipping: withoutRates(priceContext.shipping, hidden) };
      basePricing = priceCart(priceLines, discounts, cart.currency, priceContext);
      input = cartInput(params, basePricing);
    } else if (hidden.size) {
      for (let i = deliveryOps.length - 1; i >= 0; i--) if (deliveryOps[i].kind === "hide") deliveryOps.splice(i, 1);
    }
  }

  // 2. Discount functions, each against the cart as the customizations left it.
  const executedOutputs: ExecutedFunctionOutput[] = [];
  for (const fn of pricingFunctions) {
    if (fn.target === LINES_DISCOUNT_TARGET) {
      const { run, result } = await runFunction(fn, input.context(fn), scope, (out) => validateDiscountFunctionOutput(out, fn.discountClasses));
      runs.push(run);
      if (result) executedOutputs.push({ fn, output: result });
    } else if (fn.target === DELIVERY_DISCOUNT_TARGET) {
      // Nothing ships, so there is no delivery option to discount: Shopify does not run the function.
      if (!basePricing.engine.shipping.options.length) continue;
      const { run, result } = await runFunction(fn, input.context(fn), scope, validateDeliveryDiscountOutput);
      runs.push(run);
      if (result) executedOutputs.push({ fn, delivery: result, groupId: deliveryGroupGid(cart.token) });
    }
  }

  let pricing = basePricing;
  if (executedOutputs.length) {
    const mergeLines: MergeLine[] = priceLines.map((line, i) => ({ ...line, gid: cartLineGid(cart.token, entries[i].line.id) }));
    // A discount app must see the same rated profiles as the cart. Sending every
    // raw zone back to the engine can reopen an uncovered shipping destination.
    const { resolvedShipping, deliveryGroups } = basePricing;
    const rated = resolvedShipping === undefined ? priceContext : { ...priceContext, shipping: resolvedShipping };
    pricing = priceCartWithFunctions(mergeLines, discounts, cart.currency, rated, executedOutputs);
    if (resolvedShipping !== undefined) pricing.resolvedShipping = resolvedShipping;
    if (deliveryGroups) pricing.deliveryGroups = deliveryGroups;
  }
  // 3. Renames and moves apply to the options the shopper is shown, after pricing.
  return { pricing: customizeOptions(pricing, deliveryOps), runs: input.withBuyer(runs) };
}

export type ApplyPaymentCustomizationsParams = Omit<ApplyDiscountFunctionsParams, "basePricing" | "priceLines" | "discounts"> & {
  /** The checkout's pricing: `cart.cost.totalAmount` is its total. */
  pricing: CartPricing;
  methods?: readonly CheckoutPaymentMethod[];
  appMethods?: readonly CheckoutPaymentMethod[];
  checkoutTotalMinor?: bigint;
};

/**
 * Runs the shop's payment customizations against the checkout and returns its payment methods hidden, renamed and moved as they say,
 * or null when the shop has none. Methods are only ever taken away or reordered, never added; a set of hides that would leave no method
 * is ignored, so a broken function cannot leave the buyer with no way to pay.
 */
export async function applyPaymentCustomizations(
  params: ApplyPaymentCustomizationsParams,
): Promise<{ methods: CheckoutPaymentMethod[] | null; runs: PendingFunctionRun[] }> {
  const customizations = params.functions.filter((fn) => fn.target === PAYMENT_CUSTOMIZATION_TARGET
    || (fn.target === PAYMENT_METHODS_TRANSFORM_TARGET && fn.paymentCustomization));
  if (!customizations.length) return { methods: null, runs: [] };
  const legacy = params.methods ?? CHECKOUT_PAYMENT_METHODS;
  const methods = params.appMethods ?? legacy;
  const offered = new Set(methods.map((m) => m.id));
  const input = cartInput(params, params.pricing);
  const scope: RunScope = { orgId: params.orgId, cartId: params.cart.id, lineCount: params.entries.length, exec: params.exec };
  const runs: PendingFunctionRun[] = [];
  const ops: CustomizationOperation[] = [];
  for (const fn of customizations) {
    const current = fn.target === PAYMENT_METHODS_TRANSFORM_TARGET;
    const { engine, lineLevelSubtotalMinor, subtotalMinor } = params.pricing;
    const ctx: FunctionInputContext = {
      ...input.context(fn),
      subtotalMinor: current ? lineLevelSubtotalMinor : subtotalMinor,
      totalMinor: current ? (params.checkoutTotalMinor ?? engine.totalMinor) : engine.totalMinor,
      taxMinor: engine.tax.pending ? null : engine.taxMinor,
      paymentMethods: current ? methods : legacy,
    };
    const { run, result } = await runFunction(fn, ctx, scope, current
      ? (stdout) => validatePaymentMethodsTransformOutput(stdout, offered)
      : validatePaymentCustomizationOutput);
    runs.push(run);
    if (result) ops.push(...result);
  }
  // A method survives until every placement it actually supports is hidden.
  const visible = methods.flatMap((method): CheckoutPaymentMethod[] => {
    let placements = method.placements;
    for (const op of ops) {
      if (op.kind !== "hide" || op.ref !== method.id) continue;
      const hidden = op.placements;
      if (!hidden) return [];
      const supported: readonly PaymentPlacement[] = placements ?? ["PAYMENT_METHOD"];
      const remaining = supported.filter((p) => !hidden.includes(p));
      if (!remaining.length) return [];
      if (remaining.length !== supported.length) placements = remaining;
    }
    return [placements === method.placements ? method : { ...method, placements }];
  });
  const customized = applyCustomizations(visible.length ? visible : methods, ops.filter((op) => op.kind !== "hide"),
    (m) => m.id, (m, name) => ({ ...m, name }));
  return { methods: customized, runs: input.withBuyer(runs) };
}

export type ApplyCartValidationsParams = Omit<ApplyPaymentCustomizationsParams, "methods" | "appMethods"> & {
  step: BuyerJourneyStep;
  language?: string | null;
  country?: string | null;
};

/** A successful run may reject the cart. A failed run only blocks when the registration opted in. */
export async function applyCartValidations(
  params: ApplyCartValidationsParams,
): Promise<{ errors: CartValidationError[]; runs: PendingFunctionRun[] }> {
  const { orgId, cart, entries, pricing, functions, step } = params;
  const validations = functions.filter((fn) => fn.target === VALIDATION_TARGET && fn.validation);
  if (!validations.length) return { errors: [], runs: [] };

  const input = cartInput(params, pricing);
  const scope: RunScope = { orgId, cartId: cart.id, lineCount: entries.length, exec: params.exec };
  const errors: CartValidationError[] = [];
  const runs: PendingFunctionRun[] = [];
  for (const fn of validations) {
    const ctx = input.context(fn);
    const { run, result } = await runFunction(fn, {
      ...ctx,
      step,
      language: params.language,
      country: params.country,
      cartMetafields: cart.cartMetafields,
      buyerIdentity: {
        ...ctx.buyerIdentity,
        email: cart.buyerEmail ?? ctx.buyerIdentity.email,
        phone: cart.buyerPhone ?? ctx.buyerIdentity.phone,
      },
      subtotalMinor: pricing.lineLevelSubtotalMinor,
      totalMinor: params.checkoutTotalMinor ?? pricing.engine.totalMinor,
      taxMinor: pricing.engine.tax.pending ? null : pricing.engine.taxMinor,
    }, scope, validateCartValidationOutput);
    runs.push(run);
    if (result !== null) errors.push(...result);
    else if (fn.validation?.blockOnFailure) {
      // Runtime diagnostics belong to the run history, never the buyer's error.
      errors.push({ target: "$.cart", message: "We couldn't validate your cart. Please try again." });
    }
  }
  return { errors, runs: input.withBuyer(runs) };
}

/** Batch-inserts function run logs outside any read-only or rolled-back transaction. */
export async function recordFunctionRuns(
  db: Db,
  runs: readonly PendingFunctionRun[],
  options: { metadataOnly?: boolean } = {},
): Promise<void> {
  if (runs.length === 0) return;
  try {
    // Input, output and logs can hold anything the query selected, so they are never kept for a buyer who has been erased.
    const erased = new Map<string, boolean>();
    const isErased = async (run: PendingFunctionRun) => {
      const key = `${run.orgId}|${run.buyerCustomerId ?? ""}|${run.buyerEmail ?? ""}`;
      const known = erased.get(key);
      if (known !== undefined) return known;
      let gone = false;
      if (run.buyerCustomerId) {
        const [c] = await db.select({ redactedAt: customers.redactedAt }).from(customers)
          .where(and(eq(customers.orgId, run.orgId), eq(customers.id, run.buyerCustomerId)));
        gone = Boolean(c?.redactedAt);
      }
      if (!gone && run.buyerEmail) {
        const [r] = await db.select({ h: redactedEmails.emailSha256 }).from(redactedEmails)
          .where(and(eq(redactedEmails.orgId, run.orgId), eq(redactedEmails.emailSha256, emailHash(run.buyerEmail))));
        gone = Boolean(r);
      }
      erased.set(key, gone);
      return gone;
    };
    const gone: boolean[] = [];
    // A rejected proposal or rolled-back preview has no durable link to the proposed buyer.
    // Retain execution metrics without payloads an eventual erasure could no longer locate.
    for (const run of runs) gone.push(options.metadataOnly || await isErased(run));
    await db.insert(functionRuns).values(
      runs.map((run, i) => gone[i] ? { ...run, errorMessage: null, inputJson: null, outputJson: null, logs: "" } : run).map((run) => ({
        id: randomUUIDv7(),
        orgId: run.orgId,
        functionId: run.functionId,
        paymentCustomizationId: run.paymentCustomizationId ?? null,
        validationId: run.validationId ?? null,
        target: run.target,
        status: run.status,
        errorCode: run.errorCode,
        errorMessage: run.errorMessage,
        fuelUsed: run.fuelUsed,
        fuelLimit: run.fuelLimit,
        memoryBytes: run.memoryBytes,
        durationMs: run.durationMs,
        inputJson: run.inputJson,
        outputJson: run.outputJson,
        logs: run.logs,
        cartId: run.cartId,
      })),
    );
    // Shopify keeps runs for 30 days. Each write drops up to 500 expired runs of each function it wrote, along cm__function_runs_fn_ix.
    const cutoff = new Date(Date.now() - FUNCTION_RUN_RETENTION_MS);
    for (const key of new Set(runs.map((run) => `${run.orgId}|${run.functionId}`))) {
      const [orgId, functionId] = key.split("|");
      await db.execute(sql`delete from base.cm__function_runs where (org_id, id) in (
        select org_id, id from base.cm__function_runs where org_id = ${orgId} and function_id = ${functionId} and created_at < ${cutoff} limit 500)`);
    }
  } catch (error) {
    logger.warn("functions.run_log_failed", { count: runs.length, error });
  }
}
