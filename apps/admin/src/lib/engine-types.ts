export type OrderTotals = {
  subtotalMinor: string;
  discountMinor: string;
  shippingMinor: string;
  taxMinor: string;
  tipMinor?: string;
  totalMinor: string;
  capturedMinor: string;
  refundedMinor: string;
};

export type OrderHold = {
  reason: string | null;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  note: string | null;
};

export type OrderSummary = {
  id: string;
  number: number;
  created: string;
  email: string;
  currency: string;
  totals: OrderTotals;
  financialStatus: string;
  fulfillmentStatus: string;
  status: string;
  attentionReason: string | null;
  hold: OrderHold | null;
  riskLevel?: "LOW" | "MEDIUM" | "HIGH" | null;
  lineCount: number;
  /** Not on every engine build; the Orders list shows a dash when absent. */
  channel?: string | null;
  tags?: string[];
  shippingMethodTitle?: string | null;
  /** The list adds the quantity total and the customer's name (null when the customer has none). */
  itemCount?: number;
  customerName?: string | null;
};

export type OrderListResponse = {
  orders: OrderSummary[];
  pageInfo: { hasNextPage: boolean; nextCursor: string | null };
};

export type OrderPeriodSummaryResponse = {
  ordersCount: number;
  itemsOrdered: number;
  fulfilledCount: number;
  /** Absent on older engine builds that predate openUnfulfilledCount. */
  openUnfulfilledCount?: number;
  returnsCount: number;
  daily: { day: string; orders: number; items: number; fulfilled: number }[];
};

/** An order's address, in Shopify's MailingAddress shape (the engine's src/orders/address.ts). Null where the source did not give a value. */
export type MailingAddress = {
  name: string | null; firstName: string | null; lastName: string | null; company: string | null;
  address1: string | null; address2: string | null; city: string | null;
  province: string | null; provinceCode: string | null; zip: string | null;
  country: string | null; countryCode: string | null; phone: string | null;
};

export type CaptureMethod = "automatic" | "manual" | "manual_on_fulfill";

/** One shipment's shipping charge (a split-shipping order has one per shipment). */
export type OrderShippingLine = {
  id: string; groupKey: string; title: string; rateId: string | null; kind: string; priceMinor: string; taxMinor: string; currency: string;
  locationId: string | null; profileId: string | null;
};

export type OrderDetailResponse = {
  order: OrderSummary & {
    captureMethod?: CaptureMethod;
    authorizedMinor?: string;
    authorizationExpiresAt?: string | null;
    legacyId: string;
    placedAt: string;
    updatedAt: string;
    phone: string | null;
    stripeAmountTotalMinor: string;
    shippingAddress: MailingAddress | null;
    billingAddress: MailingAddress | null;
    shippingMethod: string | { title?: string; name?: string; [key: string]: unknown } | null;
    note: string | null;
    attributes: { key: string; value: string }[];
    currentTotalMinor?: string;
    currentShippingMinor?: string;
    /** The order's tax now: as charged plus what each edit did to it. Absent on an older engine. */
    currentTaxMinor?: string;
    storeCreditMinor?: string;
    amountOwedMinor?: string;
    /** What an edit that lowered the total left for the shop to refund (src/orders/edit-balance.ts). */
    amountRefundableByEditMinor?: string;
    /** Placed with no Stripe payment: the money is taken another way and recorded with Mark as paid. */
    manualPayment?: boolean;
    stripe: { checkoutSessionId: string | null; paymentIntentId: string | null; chargeId: string | null };
    version: number;
    source?: "shopify" | null;
  };
  lines: {
    id: string;
    productId: string | null;
    variantId: string | null;
    productTitle: string;
    variantTitle: string;
    imageUrl?: string | null;
    sku: string | null;
    quantity: number;
    /** Units shipped, refunded, and eligible for CANCEL/RETURN restock (the engine's order detail). */
    fulfilledQuantity?: number;
    refundedQuantity?: number;
    refundableQuantity?: number;
    cancellableQuantity?: number;
    returnableQuantity?: number;
    unitPriceMinor: string;
    discountMinor: string;
    editDiscountMinor?: string;
    taxMinor: string;
    requiresShipping: boolean;
    addedByEdit?: string | null;
    addedByReturn?: string | null;
    attributes: { key: string; value: string }[];
  }[];
  /** Absent on an engine from before split shipping: read it as none. */
  shippingLines?: OrderShippingLine[];
  discounts: {
    id: string;
    code: string | null;
    kind: string;
    percentOff: string | null;
    amountMinor: string;
  }[];
  paymentTransactions: {
    id: string;
    provider?: string;
    kind: string;
    status: string;
    amountMinor: string;
    currency: string;
    providerCurrency: string | null;
    stripeObjectId: string | null;
    providerEventId: string | null;
    created: string;
  }[];
  refunds: {
    id: string;
    amountMinor: string;
    shippingMinor: string;
    taxMinor: string;
    reason: string | null;
    stripeRefundId: string | null;
    providerRefundId?: string | null;
    giftTransactionId?: string | null;
    status: string;
    created: string;
    refundLineItems?: {
      lineItemId: string;
      quantity: number;
      amountMinor: string;
      subtotalMinor: string;
      taxMinor: string;
      restock: boolean;
      restockType: "CANCEL" | "RETURN" | "NO_RESTOCK";
      locationId: string | null;
    }[];
  }[];
  refundPlans?: {
    requestId: string;
    refundIds: string[];
    legs: {
      refundId: string;
      provider: string;
      status: string;
      amountMinor: string;
    }[];
    replacementGiftCardId: string | null;
    createdAt: string;
  }[];
  edits?: OrderEditView[];
  /** The engine's fence (src/orders/fence.ts): the plain refusal for item refunds and returns, and for edits, or null when they are open. */
  fence?: { unitRefunds: string | null; edits: string | null };
  risk?: OrderRisk | null;
  /** The shipments made for the order, with their lines, tracking and location. */
  fulfillments?: import("./order-fulfillments.ts").FulfillmentLike[];
  /** Where the order ships from: one per location it has shipped from, or the default location's before anything ships. */
  fulfillmentOrders?: { id: string | null; locationId: string | null; status: string }[];
  customer: {
    id: string;
    legacyId: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    phone: string | null;
    acceptsMarketing: boolean;
    created: string;
  } | null;
  returns?: ReturnView[];
  timeline?: { at: string; kind: string; title: string; detail: string }[];
};

/** One-click post-purchase offer attempt on an order (GET /orders/:id/post-purchase-offers). */
export type PostPurchaseOfferStatus = "pending" | "charged" | "requires_action" | "failed" | "expired";
export type PostPurchaseOfferView = {
  id: string;
  orderId: string;
  checkoutId: string | null;
  blockId: string;
  variantId: string;
  quantity: number;
  idempotencyKey: string;
  unitMinor: string;
  taxMinor: string;
  totalMinor: string;
  currency: string;
  status: PostPurchaseOfferStatus;
  provider: string;
  providerPaymentId: string | null;
  orderLineId: string | null;
  editId: string | null;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
};

/** One instalment still to take on an order placed with a deposit (GET /orders/:idOrNumber/payment-schedules). */
export type PaymentScheduleView = {
  id: string;
  paymentTermsType: string;
  amountMinor: string;
  currency: string;
  dueAt: string | null;
  status: "pending" | "overdue" | "paid" | "cancelled";
  attemptCount: number;
  /** Why the last attempt failed, as the provider said it. */
  lastError: string | null;
  paymentUrl: string | null;
  paidAt: string | null;
  createdAt: string;
};

export type PaymentSchedulesResponse = { currency: string; remainingBalanceMinor: string; schedules: PaymentScheduleView[] };

/** POST /orders/:idOrNumber/collect-balance. `requires_action` means the customer has to finish the payment at `paymentUrl`. */
export type CollectBalanceResponse = {
  outcome: "paid" | "processing" | "requires_action" | "declined";
  schedule: PaymentScheduleView;
  order: { id: string; number: number; financialStatus: string };
  paymentUrl: string | null;
};

export type ApprovalItem = {
  id: string;
  action: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed" | "expired" | "outcome_unknown" | "closed";
  level: number;
  reason: string;
  movesMoney: boolean;
  executor: string;
  approval: string | null;
  requester: {
    id: string;
    kind: "person" | "agent";
    display: string;
    onBehalfOf?: string;
  };
  approverId: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  params: Record<string, unknown>;
  outcome: { ok: true } | { ok: false; error: string } | { unknown: true; reason: string } | null;
  createdAt: string;
  expiresAt: string;
};

export type ApprovalsListResponse = {
  approvals: ApprovalItem[];
};

export type ApprovalDetailResponse = {
  approval: ApprovalItem;
};

export type DiscountView = {
  id: string;
  version: number;
  method: "code" | "automatic";
  code: string | null;
  title: string | null;
  kind: "percentage" | "fixed_amount" | "free_shipping" | "buy_x_get_y";
  class: "product" | "order" | "shipping";
  combinesWith: { product: boolean; order: boolean; shipping: boolean };
  percentOff: string | null;
  amountOffMinor: string | null;
  currency: string | null;
  minSubtotalMinor: string;
  minQuantity: number;
  appliesTo: string;
  productIds: string[];
  collectionIds: string[];
  customerIds: string[];
  oncePerCustomer: boolean;
  buyQuantity?: number | null;
  getQuantity?: number | null;
  getAppliesTo?: string;
  getProductIds?: string[];
  getCollectionIds?: string[];
  maxShippingMinor?: string | null;
  /** Free shipping only: the countries it covers; empty is every country. */
  countries?: string[];
  startsAt: string | null;
  endsAt: string | null;
  usageLimit: number | null;
  usedCount: number;
  active: boolean;
};

export type ContentListItem = {
  id: string;
  kind: string;
  handle: string;
  title: string;
  status: "published" | "draft";
  version: number;
  updatedAt?: string;
};

export type MenuRecord = {
  id: string;
  handle: string;
  title: string;
  version: number;
  itemCount: number;
};

export type RedirectRecord = {
  id: string;
  path: string;
  target: string;
  version: number;
};

export type SubscriptionContractView = {
  id: string;
  legacyId: number;
  gid: string;
  status: string;
  customerId: string;
  currency: string;
  stripeSubscriptionId: string;
  originOrderId: string | null;
  nextBillingAt: string | null;
  version: number;
  billing: { interval: string; intervalCount: number };
  delivery: { interval: string; intervalCount: number };
  lines: { variantId: string; productTitle: string; quantity: number; unitMinor: string; sellingPlanId: string | null }[];
  skippedDates: string[];
  lastPaymentStatus: string | null;
  lastBillingError: string | null;
  cyclesBilled: number;
  createdAt: string;
  cancelledAt: string | null;
  pausedAt: string | null;
};

/** Every plan carries these, whatever its category. */
type SellingPlanBase = {
  id: string;
  legacyId?: number;
  gid?: string;
  name: string;
  description: string | null;
  options: string[];
  position?: number;
  adjustment: { type: string; value: number };
  trialDays?: number;
  version: number;
};

/** A deposit at checkout, then the rest of the price on a date or a number of days after it. Percentages are basis points (10000 is the whole price). */
export type DeferredBilling = {
  checkoutCharge: { type: "PERCENTAGE" | "PRICE"; value: number };
  remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE" | "EXACT_TIME" | "TIME_AFTER_CHECKOUT";
  remainingBalanceChargeExactTime: string | null;
  remainingBalanceChargeAfterDays: number | null;
};

export type DeferredDelivery = { fulfillmentTrigger: "ASAP" | "EXACT_TIME" | "UNKNOWN"; fulfillmentExactTime: string | null };

/** A pre-order or try-before-you-buy plan: no interval, a checkout charge and the two triggers instead. */
export type DeferredPlanView = SellingPlanBase & {
  category: "PRE_ORDER" | "TRY_BEFORE_YOU_BUY";
  billing: DeferredBilling;
  delivery: DeferredDelivery;
};

/** A plan that bills on an interval. `category` is absent on an older engine, which only had these. */
export type SubscriptionPlanView = SellingPlanBase & {
  category?: "SUBSCRIPTION";
  billing: { interval: string; intervalCount: number };
  delivery: { interval: string; intervalCount: number };
};

export type SellingPlanView = SubscriptionPlanView | DeferredPlanView;

export type SellingPlanGroupView = {
  id: string;
  legacyId?: number;
  gid?: string;
  version: number;
  name: string;
  appName: string | null;
  options: string[];
  productIds?: string[];
  variantIds?: string[];
  plans: SellingPlanView[];
};

export type MetricValue = {
  metric: string;
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  lowSample: boolean;
  state: "ok" | "zero-denominator" | "low-sample" | "count";
};

export type MetricsResponse = {
  from: string;
  to: string;
  available: string[];
  metrics: MetricValue[];
};

export type ShippingRateView = {
  id: string;
  version: number;
  zoneId: string | null;
  name: string;
  kind: "flat" | "weight" | "price" | "pickup";
  amountMinor: string;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  minSubtotalMinor: string | null;
  maxSubtotalMinor: string | null;
  freeOverMinor: string | null;
  position: number;
  active: boolean;
};

export type ShippingZoneView = {
  id: string;
  version: number;
  name: string;
  position: number;
  countries: string[];
  regions: string[];
  active: boolean;
  profileId?: string | null;
  rates: ShippingRateView[];
};

export type ShippingListResponse = {
  fallbackFlatMinor: string;
  zones: ShippingZoneView[];
  pickup: ShippingRateView[];
};

export type TaxModeResponse = {
  activeTaxProvider?: "avalara" | "anrok";
  taxMode: "none" | "stripe_tax";
};

export type OriginAddress = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string;
};

export type TaxRegistrationRecord = {
  id: string;
  country: string;
  state: string | null;
  type: string | null;
  status: string;
  activeFrom: number;
  expiresAt: number | null;
  livemode: boolean;
};

export type TaxRegistrationsListResponse = {
  configured: boolean;
  registrations: TaxRegistrationRecord[];
  hasMore: boolean;
};

export type TaxOriginResponse =
  | { configured: false; origin: null }
  | {
      configured: true;
      status: string;
      missingFields: string[];
      origin: OriginAddress | null;
      defaultTaxBehavior: string | null;
      defaultTaxCode: string | null;
      provider: string | null;
      livemode: boolean;
    };

export type UsNexusStateView = {
  stateCode: string;
  stateName: string;
  salesMinor: string;
  orderCount: number;
  salesThresholdMinor: number | null;
  orderThreshold: number | null;
  pctOfThreshold: number;
  status: "exceeded" | "approaching" | "below" | "no_sales_tax";
  noSalesTax: boolean;
};

export type UsNexusResponse = {
  windowDays: number;
  summary: { exceeded: number; approaching: number; activeSalesStates: number; monitored: number };
  states: UsNexusStateView[];
};

export type TaxOverrideRecord = {
  id: string;
  kind: "collection" | "shipping";
  countryCode: string;
  regionCode: string | null;
  collectionId: string | null;
  collectionTitle: string | null;
  rateBp: number;
  label: string;
  active: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type TaxOverridesResponse = {
  overrides: TaxOverrideRecord[];
};

export type TaxStripeStatusResponse =
  | { configured: false }
  | {
      configured: true;
      livemode: boolean;
      settings: {
        status: string;
        missingFields: string[];
        headOffice: { country: string | null; state: string | null } | null;
        defaultTaxBehavior: string | null;
        defaultTaxCode: string | null;
        provider: string | null;
      };
      registrations: {
        id: string;
        country: string;
        state: string | null;
        type: string | null;
        status: string;
        activeFrom: number;
        expiresAt: number | null;
      }[];
      registrationsTruncated: boolean;
    };

export type FilterSettingsResponse = {
  filters: { key: string; label: string; position: number; enabled: boolean }[];
  /** A hash of the list as shown. Sent back as `expectedDigest` so a write over a list that changed since is refused with a 409. Absent on an engine that does not send it. */
  digest?: string;
};

export type ReturnLineItemView = {
  id: string;
  quantity: number;
  returnReason: string;
  customerNote: string | null;
  restockingFee: { percentage: number; amountMinor: string } | null;
  processedQuantity: number;
  unprocessedQuantity: number;
  restockedQuantity: number;
  lineItem: {
    id: string;
    title: string;
    variantTitle: string;
    sku: string | null;
    quantity: number;
    unitPriceMinor?: string;
  } | null;
};

export type ReturnExchangeLineView = {
  id: string;
  variantId: string;
  productId: string;
  title: string;
  variantTitle: string;
  sku: string | null;
  quantity: number;
  unitPriceMinor: string;
  discountMinor: string;
  discountDescription: string | null;
  lineTotalMinor: string;
  currency: string;
  locationId: string | null;
  stockReservedAt: string | null;
  orderLineId: string | null;
  fulfillmentOrderId: string | null;
  fulfillmentOrderStatus: string | null;
};

export type ReturnSettlementView = {
  id: string;
  direction: "charge" | "refund";
  method: "saved_payment_method" | "payment_link" | "refund";
  status: "pending" | "succeeded" | "failed";
  amountMinor: string;
  currency: string;
  stripePaymentIntentId: string | null;
  stripeCheckoutSessionId: string | null;
  paymentUrl: string | null;
  govRequestId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ReturnView = {
  id: string;
  legacyResourceId: string;
  name: string;
  status: "REQUESTED" | "OPEN" | "DECLINED" | "CLOSED" | "CANCELED";
  source: "admin" | "customer_portal";
  order: { id: string; legacyResourceId: string; name: string; number: number; email?: string; currency?: string };
  returnLineItems: ReturnLineItemView[];
  exchangeLineItems: ReturnExchangeLineView[];
  isExchange: boolean;
  fees: { returnShippingFeeMinor: string; restockingFeeMinor: string; currency: string };
  financialSummary: {
    returnValueMinor: string;
    restockingFeeMinor: string;
    returnShippingFeeMinor: string;
    exchangeTotalMinor: string;
    netDifferenceMinor: string;
    chargedMinor: string;
    pendingChargeMinor: string;
    balanceDueMinor: string;
    currency: string;
  };
  settlements: ReturnSettlementView[];
  totalQuantity: number;
  note: string | null;
  requestedBy: string;
  decline: { reason: string; note: string | null } | null;
  requestedAt: string;
  requestApprovedAt: string | null;
  declinedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  refund?: {
    receivedValueMinor: string;
    restockingFeeMinor: string;
    returnShippingFeeMinor: string;
    exchangeTotalMinor: string;
    netReceivedValueMinor: string;
    requestedMinor: string;
    refundableMinor: string;
    currency: string;
    requests: { requestId: string; status: string; amountMinor: string; createdAt: string }[];
  };
};

/** One row of GET /returns: the engine's presented return. */
export type ReturnSummary = ReturnView;

export type ReturnListResponse = {
  returns: ReturnView[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null; nextCursor?: string | null };
};

export type ReturnPolicyView = {
  returnWindowDays: number;
  finalSaleTags: string[];
  restockingFeePercent: number;
  freeReturnShipping: boolean;
  returnShippingFeeMinor: string;
  effectiveReturnShippingFeeMinor: string;
  allowExchanges: boolean;
  updatedAt: string | null;
  version: number;
};

export type ReturnPolicyResponse = {
  returnPolicy: ReturnPolicyView;
};

// Admin reads added by the engine's adm-api work (m1/v1). The list keys, pageInfo and first/after paging come from
// the coordinator's addendum. Field names inside each record are modelled, not read from a live engine, so every
// field the screens use beyond id is optional and the screens render a dash when it is absent.
export type PageInfo = { hasNextPage: boolean; nextCursor: string | null };

export type ProductSummary = {
  id: string;
  title: string;
  handle: string;
  status: "active" | "draft" | "archived" | "unlisted" | string;
  vendor?: string | null;
  productType?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  categoryFullName?: string | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
  tags?: string[];
  imageUrl?: string | null;
  /** GET /products lists each product with its variants (price in minor units, as text). */
  variants?: { id: string; legacyId?: string; title?: string; sku?: string | null; priceMinor?: string | number; currency?: string; version?: number; onHand?: number | null; committed?: number | null; reserved?: number | null; available?: number | null }[];
  version: number;
};
export type ProductListResponse = { products: ProductSummary[]; pageInfo: PageInfo };

/** Fixed bundle component variant (GET /bundles and GET /bundles/:productId). */
export type BundleComponentView = {
  productVariantId: string;
  productVariantLegacyId: number;
  productId: string;
  title: string;
  sku: string | null;
  quantity: number;
};

export type BundleVariantView = {
  id: string;
  legacyId: number;
  title: string;
  priceMinor: number;
  requiresComponents: true;
  availableQuantity: number;
  components: BundleComponentView[];
};

export type BundleView = {
  product: {
    id: string;
    legacyId: number;
    handle: string;
    title: string;
    status: string;
    version: number;
  };
  variants: BundleVariantView[];
};

export type BundleListResponse = { bundles: BundleView[] };

/** GET /keys (owners only): the directory of keys. A key's secret is never in it. */
export type KeyRecord = {
  id: string;
  principalId: string;
  kind: "person" | "agent";
  role: "owner" | "staff" | "agent";
  display: string;
  onBehalfOf: string | null;
  scopes: string[];
  /** db/0868: `scoped` limits a staff key to its resource scopes; `legacy_all` (and an engine that predates it) reaches what the role opens. */
  permissionMode?: "legacy_all" | "scoped";
  status: "active" | "revoked" | "expired";
  keyPrefix: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};
export type KeyListResponse = { keys: KeyRecord[]; pageInfo: PageInfo };

export type InventoryRecord = {
  variantId: string;
  productId?: string;
  productTitle?: string;
  variantTitle?: string;
  sku?: string | null;
  tracked?: boolean;
  onHand?: number;
  committed?: number;
  reserved?: number;
  version?: number;
  available: number;
  location?: string | null;
};
export type InventoryListResponse = { inventory: InventoryRecord[]; pageInfo: PageInfo };

export type CustomerSummary = {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  note?: string | null;
  acceptsMarketing?: boolean;
  ordersCount?: number;
  totalSpentMinor?: string;
  currency?: string;
  city?: string | null;
  province?: string | null;
  country?: string | null;
  tags?: string[];
  created?: string;
  version?: number;
};
export type CustomerListResponse = { customers: CustomerSummary[]; pageInfo: PageInfo };

export type GiftCardSummary = {
  id: string;
  lastCharacters?: string;
  /** Shopify's Money shape: a decimal amount and its currency. */
  balance?: { amount: string; currencyCode: string };
  initialValue?: { amount: string; currencyCode: string };
  enabled?: boolean;
  expired?: boolean;
  expiresOn?: string | null;
  customerEmail?: string | null;
  createdAt?: string;
  version?: number;
};
export type GiftCardListResponse = { giftCards: GiftCardSummary[]; pageInfo: PageInfo };

/** GET /payments-check: the open findings in plain words (src/reconcile/routes.ts). */
export type PaymentsCheckFinding = {
  id: string;
  /** The kind of difference, e.g. "refund_not_in_commerce". */
  kind: string;
  orderId: string | null;
  orderNumber: number | null;
  /** The Stripe object the difference is about (a session, charge, refund, dispute or tax transaction id). */
  stripeId: string | null;
  currency: string | null;
  commerceAmount: string | null;
  stripeAmount: string | null;
  /** The sentence the merchant reads. */
  message: string;
  firstSeenAt: string;
  lastSeenAt: string;
};
export type PaymentsCheckResponse = {
  findings: PaymentsCheckFinding[];
  pageInfo: PageInfo;
  openCount: number;
  /** `finishedAt`: when the latest finished check ended (null: none has). `latestStatus`: the state of the latest check of any kind. */
  lastCheck: { finishedAt: string | null; latestStatus: "running" | "complete" | "failed" | null; latestStartedAt: string | null };
};


/** GET /articles rows (Shopify's Article fields; the body is left out of a list). */
export type ArticleSummary = {
  id: string;
  title: string;
  handle: string;
  blog?: { id: string; handle: string; title: string };
  author?: { name: string };
  summary?: string;
  isPublished?: boolean;
  publishedAt?: string | null;
  version?: number;
};
/** GET /articles/:id: a row with its body. */
export type ArticleDetail = ArticleSummary & { body: string; seo?: { title: string | null; description: string | null } };
export type ArticleListResponse = { articles: ArticleSummary[]; pageInfo: PageInfo };

export type VariantLocationLevel = {
  locationId: string;
  locationName: string;
  isDefault: boolean;
  onHand: number;
  available: number;
  committed: number;
  reserved: number;
  unavailable: number;
};

/** GET /products/:id (unwrapped). Modelled like the list shapes above: only id and title are relied on. */
export type VariantDetail = {
  id: string;
  legacyId?: string;
  title?: string;
  selectedOptions?: { name: string; value: string }[];
  sku?: string | null;
  priceMinor?: string | number;
  currency?: string;
  compareAtMinor?: string | number | null;
  costMinor?: string | number | null;
  onHand?: number | null;
  /** Of the stock on hand, what orders have committed and what checkouts hold. `available` is on hand less both; all are null when stock is not tracked. */
  committed?: number | null;
  reserved?: number | null;
  available?: number | null;
  inventoryLevels?: VariantLocationLevel[];
  barcode?: string | null;
  taxable?: boolean;
  inventoryTracked?: boolean;
  requiresShipping?: boolean;
  location?: string | null;
  /** Shopify's ProductVariantInventoryPolicy, lower-case: `continue` sells when out of stock. */
  inventoryPolicy?: "deny" | "continue";
  weightGrams?: number | null;
  mediaId?: string | null;
  version?: number;
};
export type ProductMediaKind = "image" | "video" | "external_video" | "model_3d";
export type ProductMediaItem = {
  id?: string | undefined;
  url: string;
  alt?: string | null | undefined;
  position?: number | undefined;
  /** Left out: an image. */
  kind?: ProductMediaKind | undefined;
  mimeType?: string | null | undefined;
  /** The still picture of a video or 3D model. */
  previewUrl?: string | null | undefined;
};
export type ProductOptionDetail = {
  id: string;
  name: string;
  position: number;
  values: { id: string; name: string; position: number }[];
};
export type ProductDetail = Omit<ProductSummary, "variants"> & {
  description?: string | null;
  descriptionHtml?: string | null;
  categoryId?: string | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
  isGiftCard?: boolean;
  taxCode?: string | null;
  media?: ProductMediaItem[];
  options?: ProductOptionDetail[];
  collections?: { id: string; title: string }[];
  variants?: VariantDetail[];
};

/** GET /shop: Shopify's Shop fields (src/shop/details.ts). ianaTimezone is null until the merchant sets it. */
export type ShopSettingsView = {
  name: string;
  email: string | null;
  ianaTimezone: string | null;
  currencyCode: string;
  countryCode: string;
  address?: { countryCode?: string | null } | null;
  brand: { slogan: string | null; shortDescription: string | null };
  version: number;
};

/** GET /customers/:id (unwrapped); modelled, so every field past id is optional. */
export type CustomerDetail = CustomerSummary & {
  phone?: string | null;
  note?: string | null;
  addresses?: { id?: string; name?: string; address1?: string; address2?: string; city?: string; province?: string; zip?: string; country?: string; default?: boolean }[];
};

/** GET /draft-orders rows (the engine's draftView). Money is minor units as text. */
export type DraftOrderRow = {
  id: string;
  name: string;
  number: number;
  status: string;
  email: string | null;
  currency: string;
  lines: { title: string; variantTitle: string; quantity: number }[];
  totals: { subtotalMinor: string; discountMinor: string; shippingMinor: string; taxMinor: string; totalMinor: string };
  /** Whether the draft is tax exempt (its own flag or its customer's). Absent on an older engine. */
  taxExempt?: boolean;
  /** Where the draft's tax stands; only the single-draft read (GET /draft-orders/:id) has it. */
  tax?: { status: "none" | "manual" | "exempt" | "calculated" | "pending"; pendingReason?: "no_address" | "calculation_unavailable" };
  shippingTitle?: string | null;
  shippingAddress?: Record<string, unknown> | null;
  tags?: string[];
  orderId: string | null;
  created: string;
  version: number;
};
export type DraftOrderResponse = { draftOrder: DraftOrderRow };
export type DraftOrderListResponse = { draftOrders: DraftOrderRow[] };

/** GET /draft-orders/:id: the draft with what the list leaves out. Lines carry the engine's DraftLine: prices are minor units as text. */
export type DraftOrderDetail = Omit<DraftOrderRow, "lines"> & {
  legacyId: string;
  customerId: string | null;
  lines: { variantId?: string | null; title: string; variantTitle: string; sku?: string | null; quantity: number; unitPriceMinor: string; requiresShipping?: boolean }[];
  shippingTitle: string | null;
  shippingAddress: MailingAddress | null;
  billingAddress: MailingAddress | null;
  note: string | null;
  tags: string[];
  completedAt: string | null;
  paymentUrl: string | null;
  updatedAt: string;
};

/** An order risk assessment (Shopify's OrderRiskAssessment). `signal` is the name of the check behind a fact. */
export type OrderRisk = {
  id: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH";
  provider: string;
  createdAt: string;
  assessmentState?: "complete" | "pending" | "pending_provider" | "not_applicable";
  facts: { description: string; sentiment: "NEGATIVE" | "NEUTRAL" | "POSITIVE"; signal: string }[];
};

/** One order edit as the order detail lists it. `balanceMinor`: positive was owed, negative could be refunded; null for an edit made before staged edits. */
export type OrderEditView = {
  id: string;
  by: string;
  note: string | null;
  created: string;
  priceDifferenceMinor: string;
  shippingDifferenceMinor?: string;
  balanceMinor: string | null;
  notifyCustomer: boolean;
  paymentUrl: string | null;
  paidMinor: string;
  paidAt: string | null;
  paidBy: string | null;
  changes: { op: string; title: string; fromQuantity: number; toQuantity: number }[];
  shippingChanges?: { op: string; shippingLineId: string; title: string; fromPriceMinor: string | null; toPriceMinor: string | null }[];
};

export type CalculatedShippingLine = {
  id: string;
  title: string;
  priceMinor: string;
  originalPriceMinor: string | null;
  stagedStatus: "existing" | "added" | "updated" | "removed";
};

/** The calculated order of an edit in progress: staged lines and the totals the pricing engine worked out. Money is minor units as strings. */
export type CalculatedOrder = {
  id: string;
  orderId: string;
  orderNumber: number;
  status: "open" | "committed" | "discarded";
  currency: string;
  by: string;
  lines: {
    id: string;
    orderLineId: string | null;
    kind: "existing" | "variant" | "custom";
    title: string;
    variantTitle: string;
    sku: string | null;
    quantity: number;
    fromQuantity: number;
    unitPriceMinor: string;
    discountMinor: string;
    totalMinor: string;
    discount: { id: string; description: string; kind: "percent" | "fixed"; percentValue?: number; amountMinor?: string } | null;
  }[];
  shippingLines?: CalculatedShippingLine[];
  totals: {
    subtotalMinor: string;
    discountMinor: string;
    shippingMinor: string;
    previousShippingMinor?: string;
    shippingDifferenceMinor?: string;
    taxMinor: string;
    totalMinor: string;
    previousTotalMinor: string;
    differenceMinor: string;
    paidMinor: string;
    balanceMinor: string;
    /** The order's tax before this edit, and what the staged lines change in it (already inside differenceMinor). */
    previousTaxMinor?: string;
    taxDifferenceMinor?: string;
  };
  /** Whether the tax of the staged lines is known: `pending` until Stripe Tax has answered for them (the commit waits). Absent on an older engine. */
  tax?: { status: "none" | "calculated" | "pending"; error: string | null };
  balance: { kind: "owed" | "refundable" | "settled"; amountMinor: string };
};

export type NotificationVariableDoc = {
  name: string;
  description: string;
};

export type NotificationOpsNotice = {
  id: string;
  errorMessage: string;
  outboxId: string | null;
  createdAt: string;
};

export type NotificationVersion = {
  id: string;
  version: number;
  action: "update" | "revert";
  enabled: boolean;
  subject: string | null;
  body: string | null;
  copy?: NotificationCopy;
  changedBy: string | null;
  createdAt: string;
};

/** Structured email copy: plain text the default email shows in place of its own wording; null keeps the default. */
export type NotificationCopyField = "heading" | "introText" | "ctaLabel" | "footerText";
export type NotificationCopy = Record<NotificationCopyField, string | null>;

export type NotificationView = {
  handle: string;
  title: string;
  description: string;
  category: "customer" | "staff";
  group: string;
  topic: string | null;
  canDisable: boolean;
  enabled: boolean;
  customized: boolean;
  subject: string;
  /** The body that is sent: the default while custom bodies are off. */
  body: string;
  /** Whether the shop may change the body; false while custom bodies are off. */
  bodyEditable: boolean;
  /** A body saved before custom bodies were turned off: kept, not sent. */
  customBodyKept: boolean;
  defaultSubject: string;
  defaultBody: string;
  /** Optional: an older engine does not send them, and the editor then shows no copy fields. */
  copy?: NotificationCopy;
  copyFields?: NotificationCopyField[];
  defaultCopy?: Partial<Record<NotificationCopyField, string>>;
  /** Pieces whose default shows values plain text cannot hold (such as an amount): they keep the default wording. */
  lockedCopyFields?: NotificationCopyField[];
  variables: NotificationVariableDoc[];
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  recentOpsNotice: NotificationOpsNotice | null;
};

export type NotificationsListResponse = {
  notifications: NotificationView[];
  staffTestAddress: string | null;
};

export type NotificationDetailResponse = {
  notification: NotificationView;
  versions: NotificationVersion[];
  opsNotices: NotificationOpsNotice[];
  staffTestAddress: string | null;
};

export type NotificationPreviewResponse =
  | { ok: true; subject: string; html: string; text: string }
  | { ok: false; error: string; code: string; fallback: { subject: string; html: string; text: string } };

export type NotificationTestEmailResponse = {
  sent: boolean;
  to: string;
  subject: string;
};
// Finance (docs/finance.md): Shopify's ShopifyPayments shapes, read from the shop's own Stripe account.

/** Shopify's MoneyV2: a decimal string in the currency's major unit. */
export type MoneyV2 = { amount: string; currencyCode: string };

export type PayoutStatus = "SCHEDULED" | "IN_TRANSIT" | "PAID" | "FAILED" | "CANCELED";

export type PayoutSummary = {
  chargesGross: MoneyV2;
  chargesFee: MoneyV2;
  refundsGross: MoneyV2;
  refundsFee: MoneyV2;
  adjustmentsGross: MoneyV2;
  adjustmentsFee: MoneyV2;
};

export type FinancePayout = {
  id: string;
  stripePayoutId: string;
  issuedAt: string;
  arrivalDate: string;
  status: PayoutStatus;
  transactionType: "DEPOSIT" | "WITHDRAWAL";
  net: MoneyV2;
  summary: PayoutSummary;
};

export type BalanceTransactionType =
  | "CHARGE"
  | "REFUND"
  | "DISPUTE_WITHDRAWAL"
  | "DISPUTE_REVERSAL"
  | "ADJUSTMENT"
  | "STRIPE_FEE"
  | "TRANSFER"
  | "TRANSFER_FAILURE"
  | "TRANSFER_CANCEL"
  | "REFUND_FAILURE";

export type OrderRef = { id: string; orderId: string; name: string };

export type FinanceTransaction = {
  id: string;
  stripeBalanceTransactionId: string;
  type: BalanceTransactionType;
  transactionDate: string;
  availableOn: string;
  status: "available" | "pending";
  test: boolean;
  amount: MoneyV2;
  fee: MoneyV2;
  net: MoneyV2;
  sourceId: string | null;
  sourceType: string | null;
  associatedOrder: OrderRef | null;
  /** `arrivalDate` is the payout's own (the engine adds it beside id and status). */
  associatedPayout: { id: string; status: PayoutStatus; arrivalDate?: string | null } | null;
};

export type DisputeStatus = "NEEDS_RESPONSE" | "UNDER_REVIEW" | "CHARGE_REFUNDED" | "ACCEPTED" | "WON" | "LOST";

export type FinanceDispute = {
  id: string;
  stripeDisputeId: string | null;
  paymentProvider?: string;
  providerDisputeId?: string | null;
  providerDashboardUrl?: string | null;
  canSubmitEvidence?: boolean;
  evidenceSubmissionCount?: number;
  suggestedFulfillment?: {
    shippingCarrier: string | null;
    shippingTrackingNumber: string | null;
    suggestedShippingDate: string;
  } | null;
  fraudGuarantee?: {
    provider: "signifyd" | "nofraud";
    guaranteeStatus: "pending" | "approved" | "declined" | "submitted" | "won" | "lost";
    claimId: string | null;
  } | null;
  amount: MoneyV2;
  type: "CHARGEBACK" | "INQUIRY";
  status: DisputeStatus;
  reasonDetails: { reason: string; networkReasonCode: string | null };
  evidenceDueBy: string | null;
  evidenceSentOn: string | null;
  finalizedOn: string | null;
  initiatedAt: string;
  order: OrderRef | null;
  stripeDashboardUrl: string | null;
};

/** Every finance read can answer from the cache when Stripe fails: `stale` says so, and `lastError` says why. */
export type FinanceSummaryTotals = {
  currencyCode: string;
  charges: MoneyV2;
  refunds: MoneyV2;
  fees: MoneyV2;
  disputes: MoneyV2;
  net: MoneyV2;
};

export type FinanceSummaryResponse = {
  configured: boolean;
  stale: boolean;
  syncedAt: string | null;
  lastError: string | null;
  balance: MoneyV2[];
  pendingBalance: MoneyV2[];
  nextPayout: FinancePayout | null;
  recentPayouts: FinancePayout[];
  totals: FinanceSummaryTotals[];
  disputes: { open: number; total: number };
};

export type FinancePayoutListResponse = { payouts: FinancePayout[]; nextCursor: string | null; stale: boolean; syncedAt: string | null; configured?: boolean };
export type FinancePayoutDetailResponse = { payout: FinancePayout; transactions: FinanceTransaction[] };
export type FinanceTransactionListResponse = { transactions: FinanceTransaction[]; nextCursor: string | null; stale: boolean; syncedAt: string | null; configured?: boolean };
export type FinanceDisputeListResponse = { disputes: FinanceDispute[]; nextCursor: string | null; configured?: boolean };
export type FinanceDisputeDetailResponse = { dispute: FinanceDispute };
export type MetricDelta = {
  current: number | null;
  previous: number | null;
  diff: number | null;
  pct_change: number | null;
};

export type OverviewMetrics = {
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
  shipping: number;
  taxes: number;
  /** Only when the range or its comparison holds a retained return fee. */
  return_fees?: number;
  total_sales: number;
  orders: number;
  average_order_value: number | null;
  returning_customer_rate: number | null;
  units_sold: number;
  sessions: number;
};

export type ChannelType = "storefront" | "agent" | "draft" | "subscription" | "import" | "custom";

export type SalesByChannelRow = {
  channel: string;
  channel_type: ChannelType;
  orders: number;
  units_sold: number;
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
  shipping: number;
  taxes: number;
  total_sales: number;
  share: number;
};

export type ProductSalesRow = {
  product_id?: string | null;
  variant_id?: string | null;
  product_title: string;
  variant_title?: string | null;
  sku?: string | null;
  orders: number;
  quantity_ordered: number;
  quantity_returned: number;
  net_quantity: number;
  units_sold: number;
  gross_sales: number;
  discounts: number;
  returns: number;
  net_sales: number;
};

export type AnalyticsOverviewResponse = {
  report: "overview";
  money: "minor_units";
  currency: string | null;
  timezone: string;
  interval: "day" | "week" | "month" | "total";
  period: { from: string | null; to: string | null };
  comparison_period: { mode: string; from: string; to: string } | null;
  metrics: OverviewMetrics;
  comparison_metrics: OverviewMetrics | null;
  deltas: { [K in keyof OverviewMetrics]: MetricDelta };
  cards: {
    total_sales_over_time: {
      total_sales: number;
      comparison_total_sales: number | null;
      delta: MetricDelta;
      series: { date: string; total_sales: number; net_sales: number; gross_sales: number }[];
      comparison_series: { date: string; total_sales: number; net_sales: number; gross_sales: number }[];
    };
    sales_breakdown: {
      rows: {
        metric: "gross_sales" | "discounts" | "returns" | "net_sales" | "shipping" | "taxes" | "return_fees" | "total_sales";
        label: string;
        amount: number;
        comparison: number | null;
        delta: MetricDelta;
      }[];
    };
    orders_over_time: {
      orders: number;
      units_sold: number;
      comparison_orders: number | null;
      comparison_units_sold: number | null;
      delta: MetricDelta;
      units_delta: MetricDelta;
      series: { date: string; orders: number; units_sold: number }[];
      comparison_series: { date: string; orders: number; units_sold: number }[];
    };
    average_order_value: {
      average_order_value: number | null;
      comparison_average_order_value: number | null;
      delta: MetricDelta;
      series: { date: string; orders: number; total_sales: number; average_order_value: number | null }[];
      comparison_series: { date: string; orders: number; total_sales: number; average_order_value: number | null }[];
    };
    top_products: {
      sort_by: "units_sold";
      rows: ProductSalesRow[];
    };
    sales_by_channel: {
      rows: SalesByChannelRow[];
    };
    returning_customer_rate: {
      returning_customer_rate: number | null;
      comparison_returning_customer_rate: number | null;
      delta: MetricDelta;
      customers: number;
      returning_customers: number;
      first_time_customers: number;
      series: { date: string; customers: number; returning_customers: number; first_time_customers: number; returning_customer_rate: number | null }[];
      comparison_series: { date: string; customers: number; returning_customers: number; first_time_customers: number; returning_customer_rate: number | null }[];
    };
    sessions: {
      sessions: number;
      comparison_sessions: number | null;
      delta: MetricDelta;
      series: { date: string; sessions: number }[];
      comparison_series: { date: string; sessions: number }[];
    };
  };
  reconciliation: {
    order_ledger_charged: number;
    order_ledger_refunded: number;
    order_ledger_total: number;
    total_sales: number;
    reconciles: boolean;
  };
};

export type ReportDefinitionView = {
  slug: string;
  name: string;
  category: "Sales" | "Orders" | "Inventory" | "Customers" | "Behavior";
  description: string;
  featured: boolean;
  supportsDateRange: boolean;
  supportsInterval: boolean;
  supportsLocationFilter: boolean;
  endpoint: string;
  csvEndpoint: string;
  columns: string[];
};

export type ReportCatalogResponse = {
  currency: string | null;
  timezone: string;
  reports: ReportDefinitionView[];
};

export type SalesOverTimeReportResponse = {
  report: "sales_over_time";
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  interval: string;
  timezone: string;
  columns: string[];
  rows: {
    date: string;
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  }[];
  totals: {
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  };
};

export type SalesByProductReportResponse = {
  report: "sales_by_product" | "sales_by_variant";
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  rows: ProductSalesRow[];
  totals: {
    quantity_ordered: number;
    quantity_returned: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
  };
  reconciliation: {
    gross_sales: number;
    discounts: number;
    returns: number;
    /** Only when the range holds a retained return fee: its part of the returns, which no product row holds. */
    return_fees_in_returns?: number;
    unattributed_returns: number;
  };
};

export type SalesByDiscountReportResponse = {
  report: "sales_by_discount";
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  rows: {
    discount_id: string | null;
    code: string;
    title: string;
    kind: string;
    method: string;
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  }[];
  totals: {
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  };
};

export type SalesByChannelReportResponse = {
  report: "sales_by_channel";
  money: "minor_units";
  currency: string | null;
  rows: SalesByChannelRow[];
  totals: {
    orders: number;
    units_sold: number;
    gross_sales: number;
    discounts: number;
    returns: number;
    net_sales: number;
    shipping: number;
    taxes: number;
    total_sales: number;
  };
};

export type OrdersOverTimeReportResponse = {
  report: "orders_over_time";
  from: string | null;
  to: string | null;
  rows: {
    date: string;
    orders: number;
    active_orders: number;
    cancelled_orders: number;
    paid_orders: number;
    units_ordered: number;
    units_sold: number;
  }[];
  totals: {
    orders: number;
    active_orders: number;
    cancelled_orders: number;
    paid_orders: number;
    units_ordered: number;
    units_sold: number;
  };
};

export type AverageOrderValueReportResponse = {
  report: "average_order_value";
  money: "minor_units";
  currency: string | null;
  rows: { date: string; orders: number; total_sales: number; average_order_value: number | null }[];
  totals: { orders: number; total_sales: number; average_order_value: number | null };
};

export type ReturningCustomerRateReportResponse = {
  report: "returning_customer_rate";
  rows: { date: string; customers: number; returning_customers: number; returning_customer_rate: number | null }[];
  totals: { customers: number; returning_customers: number; returning_customer_rate: number | null };
};

export type SessionsReportResponse = {
  report: "sessions";
  rows: { date: string; sessions: number }[];
  totals: { sessions: number };
};

export type InventoryValueReportResponse = {
  report: "inventory";
  money: "minor_units";
  currency: string | null;
  value_basis: string;
  rows: {
    variant_id: string;
    product_title: string;
    variant_title: string;
    sku: string | null;
    location_id: string;
    location: string;
    price: number;
    on_hand: number;
    committed: number;
    reserved: number;
    available: number;
    incoming: number;
    inventory_value: number;
  }[];
  totals: {
    on_hand: number;
    committed: number;
    reserved: number;
    available: number;
    incoming: number;
    inventory_value: number;
  };
};

export type LowStockReportResponse = {
  report: "low_stock";
  rows: {
    variant_id: string;
    product_id: string;
    product_title: string;
    variant_title: string;
    sku: string | null;
    location_id: string;
    location: string;
    available: number;
    threshold: number;
    incoming: number;
  }[];
};

export type LocationsListResponse = {
  locations: { id: string; name: string; active: boolean; isDefault?: boolean }[];
};

// ---- Apps (src/apps/routes.ts, src/apps/store.ts appView) --------------------------------------------------------

export type AppKind = "custom" | "oauth";

export type AppTokenView = {
  id: string;
  kind: string;
  label: string;
  createdAt: string;
  expiresAt: string | null;
  user: string | null;
};

export type AppInstallationView = {
  id: string;
  installationId: string;
  grantedScopes: string[];
  installedBy: string | null;
  installedAt: string;
  tokens: AppTokenView[];
};

export type AppSourceView = {
  kind: "github" | "url";
  spec: string | null;
  repo: string | null;
  ref: string | null;
  pinnedSha: string | null;
  manifestSha256: string | null;
  artifactSha256?: string | null;
  version: string | null;
  syncedAt: string | null;
};

export type AppOwnedResourcesView = {
  functions: number;
  pixels: number;
  checkoutBlocks: number;
  metafieldDefinitions: number;
};

export type AppView = {
  id: string;
  appId: string;
  kind: AppKind;
  title: string;
  handle: string;
  clientId: string;
  appUrl: string | null;
  developerName: string | null;
  source?: AppSourceView | null;
  ownedResources?: AppOwnedResourcesView;
  functionSettings?: {
    id: string;
    title: string;
    apiType: string;
    description: string | null;
    createUrl: string | null;
    owners: { id: string; title: string; detailsUrl: string }[];
  }[];
  redirectUrls: string[];
  requestedScopes: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  installation: AppInstallationView | null;
};

export type AppUpgradeDiffView = {
  fromVersion: string;
  toVersion: string;
  fromSha: string | null;
  toSha: string | null;
  requiresReconsent: boolean;
  addedScopes: string[];
  removedScopes: string[];
  addedOutboundHosts: string[];
  addedWebhooks: string[];
  addedOrChangedWasm: string[];
  addedOrChangedPixels: string[];
  addedCheckoutBlocks: string[];
  addedMetafields: string[];
  addedHosts: string[];
};

export type AppSourceInspectResponse = {
  source: {
    kind: "github" | "url";
    spec: string;
    repo: string | null;
    ref: string | null;
  };
  pinnedSha: string | null;
  manifestSha256: string;
  artifactSha256?: string;
  manifest: {
    schema: string;
    slug: string;
    name: string;
    version: string;
    description: string;
    developer: { name: string; url?: string };
    homepage?: string;
    console?: { group: string; storeScope: string; studioUrl: string; allowedRoles: string[] };
    extends: {
      commerce?: {
        required: boolean;
        oauth?: { appUrl: string; redirectUrls: string[]; scopes: string[] };
        webhooks?: { topic: string; path: string }[];
        functions?: { handle: string; title: string; target: string; sha256: string }[];
        checkoutBlocks?: string[];
        pixels?: { handle: string; title: string; source: string; sha256: string }[];
        metafields?: { ownerType: string; key: string; type: string; name: string }[];
      };
      [host: string]: unknown;
    };
  };
  warnings: string[];
  plan: {
    installable: boolean;
    slug: string;
    version: string;
    pinnedSha: string | null;
    piiAccess: boolean;
    outboundHosts: string[];
    resources: string[];
    skippedHosts: string[];
    blockers: string[];
  };
  existingApp: AppView | null;
  upgradeDiff: AppUpgradeDiffView | null;
  diffHash: string | null;
  artifactSummary: {
    functions: number;
    checkoutBlocks: number;
    pixels: number;
    metafields: number;
    webhooks: number;
    scopes: number;
  };
};

export type AppsListResponse = { apps: AppView[] };
export type AppResponse = { app: AppView };
export type AppSecretResponse = { clientId: string; clientSecret: string };

/** What an access scope is supported as: `api` is checked by a field of the Admin GraphQL API, `webhooks` only opens webhook topics, `recorded` is stored and not read. */
export type ScopeSupport = "api" | "webhooks" | "recorded";
export type ScopeFamily = "admin" | "storefront" | "customer";

export type ScopeView = {
  handle: string;
  kind: ScopeFamily;
  support: ScopeSupport;
  implies: string[];
  note: string;
  removed?: string;
};

export type ScopesResponse = { scopes: ScopeView[] };

/** The body a write answers with when it runs: the app, plus what is shown once. */
export type AppWriteResponse = {
  app: AppView;
  clientSecret?: string;
  accessToken?: string;
  created?: boolean;
};

export type StorefrontTokenStatusResponse = {
  configured: boolean;
  endpointUrl: string | null;
  apiVersion: string;
};

export type StorefrontTokenRotateResponse = {
  token?: string;
  endpointUrl: string | null;
  apiVersion: string;
};

export type AbandonedCheckoutRecoveryStatus = "not_recovered" | "recovered";
export type AbandonedCheckoutEmailStatus = "not_sent" | "scheduled" | "sent" | "failed";
export type AbandonedCheckoutRecoveredVia = "payment_recovery" | "reminder" | "subsequent_order";

export type AbandonedCheckoutOrderRef = {
  id: string;
  number: number;
  financialStatus: string;
  status: string;
  createdAt: string;
};

export type AbandonedCheckoutSummary = {
  id: string;
  cartId: string;
  checkoutNumber: string;
  createdAt: string;
  lastActivityAt: string;
  expiresAt: string;
  checkoutStatus: "open" | "expired" | "completed";
  recoveryStatus: AbandonedCheckoutRecoveryStatus;
  emailStatus: AbandonedCheckoutEmailStatus;
  emailQueuedAt: string | null;
  emailDeliveredAt: string | null;
  emailLastError: string | null;
  buyerEmail: string | null;
  customerId: string | null;
  customerName: string | null;
  customerRedacted: boolean;
  currency: string;
  subtotalMinor: string;
  totalMinor: string;
  itemCount: number;
  hasStripeSession: boolean;
  recoveredOrder: AbandonedCheckoutOrderRef | null;
  recoveredVia: AbandonedCheckoutRecoveredVia | null;
  archived?: boolean;
  archivedAt?: string | null;
  blocked?: boolean;
  blockedReason?: string | null;
  staffNote?: string | null;
};

export type AbandonedCheckoutLineView = {
  productId: string | null;
  variantId: string;
  productTitle: string;
  variantTitle: string | null;
  sku: string | null;
  quantity: number;
  unitMinor: string;
  discountMinor: string;
};

export type AbandonedCheckoutDetail = AbandonedCheckoutSummary & {
  buyerPhone: string | null;
  buyerCountry: string | null;
  note: string | null;
  discountCodes: string[];
  discountMinor: string;
  shippingMinor: string | null;
  taxMinor: string | null;
  stripeSessionId: string | null;
  deliveryAddress: Record<string, unknown> | null;
  lines: AbandonedCheckoutLineView[];
  canRecoverPayment: boolean;
  recoveryAttempts: number;
};

export type AbandonedCheckoutListResponse = {
  abandonedCheckouts: AbandonedCheckoutSummary[];
  counts: { all: number; notRecovered: number; recovered: number; blocked?: number; archived?: number };
  pageInfo: { hasNextPage: boolean; nextCursor: string | null };
};

export type AbandonedCheckoutDetailResponse = {
  abandonedCheckout: AbandonedCheckoutDetail;
};

export type StripeConnectSummary = {
  enabled: boolean;
  authMode: "byok" | "connect_standard" | null;
  testEnabled: boolean;
  liveEnabled: boolean;
  live: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  capabilitiesSyncedAt: string | null;
  lastDisconnectedAt: string | null;
  banner: string | null;
  disconnected: boolean;
  domains: { host: string; applePay: string; googlePay: string }[];
};

export type FunnelStageKey = "sessions" | "added_to_cart" | "reached_checkout" | "completed_orders";

export type ConversionFunnelReportResponse = {
  report: "conversion_funnel";
  from: string | null;
  to: string | null;
  interval: string;
  timezone: string;
  stages: {
    stage: FunnelStageKey;
    label: string;
    count: number;
    rate_from_previous_bps: number | null;
    drop_off_bps: number | null;
    rate_from_sessions_bps: number | null;
  }[];
  rows: {
    date: string;
    sessions: number;
    added_to_cart: number;
    reached_checkout: number;
    completed_orders: number;
    add_to_cart_bps: number | null;
    cart_to_checkout_bps: number | null;
    checkout_to_purchase_bps: number | null;
    conversion_bps: number | null;
  }[];
  totals: {
    sessions: number;
    added_to_cart: number;
    reached_checkout: number;
    completed_orders: number;
    add_to_cart_bps: number | null;
    cart_to_checkout_bps: number | null;
    checkout_to_purchase_bps: number | null;
    conversion_bps: number | null;
  };
};

export type ProfitByProductReportResponse = {
  report: "profit_by_product";
  money: "minor_units";
  currency: string | null;
  from: string | null;
  to: string | null;
  rows: {
    product_id: string | null;
    product_title: string;
    units_sold: number;
    net_sales: number;
    units_costed: number;
    units_uncosted: number;
    cost_recorded: boolean;
    cost_minor: number | null;
    cogs: number | null;
    gross_profit: number | null;
    gross_margin_bps: number | null;
  }[];
  totals: {
    units_sold: number;
    net_sales: number;
    costed_net_sales: number;
    uncosted_net_sales: number;
    uncosted_products: number;
    cogs: number;
    gross_profit: number;
    gross_margin_bps: number | null;
  };
  reconciliation: { net_sales: number; sales_report_net_sales: number; reconciles: boolean };
};

export type InventorySellThroughReportResponse = {
  report: "inventory_sell_through";
  from: string;
  to: string;
  days: number;
  timezone: string;
  rows: {
    variant_id: string;
    product_title: string;
    variant_title: string;
    sku: string | null;
    starting_inventory: number;
    units_sold: number;
    ending_inventory: number;
    on_hand: number;
    sell_through_bps: number | null;
    avg_daily_units: number;
    days_of_inventory_remaining: number | null;
  }[];
  totals: {
    starting_inventory: number;
    units_sold: number;
    ending_inventory: number;
    on_hand: number;
    sell_through_bps: number | null;
    avg_daily_units: number;
    days_of_inventory_remaining: number | null;
    units_sold_without_stock_level: number;
  };
};

export type CustomReportDataset = "sales" | "orders" | "products" | "inventory";
export type CustomFilterOp = "eq" | "neq" | "in" | "gte" | "lte";
export type CustomReportFilter = { field: string; op: CustomFilterOp; value: string | string[] };
export type CustomReportSpec = {
  dimensions: string[];
  metrics: string[];
  filters: CustomReportFilter[];
  dateRange: { preset: string; from?: string; to?: string };
  timezone?: string;
  sortBy?: string;
  sortDir: "asc" | "desc";
  limit: number;
};
export type CustomReportRecord = {
  id: string;
  name: string;
  description: string | null;
  dataset: CustomReportDataset;
  spec: CustomReportSpec;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export type CustomReportFieldsResponse = {
  datasets: {
    dataset: CustomReportDataset;
    dated: boolean;
    dimensions: { key: string; label: string; kind: "time" | "text" }[];
    metrics: { key: string; label: string; kind: "count" | "money" }[];
  }[];
  datePresets: string[];
  filterOps: CustomFilterOp[];
  limits: { dimensions: number; metrics: number; filters: number; inValues: number; rows: number };
};
export type CustomReportRunResponse = {
  report: "custom";
  dataset: CustomReportDataset;
  currency: string | null;
  from: string | null;
  to: string | null;
  timezone: string;
  columns: string[];
  dimensions: string[];
  metrics: { key: string; label: string; kind: "count" | "money" }[];
  rows: Record<string, string | number | null>[];
  truncated: boolean;
};
