export type OpsHealth = {
  checkedAt: string;
  /** Unprocessed provider receipts (Stripe, Braintree, Adyen) in disjoint states, under the legacy field name. Older servers omit this section. */
  stripeEvents?: { pending: number; retrying: number; deadLettered: number };
  counts: {
    /** Orders with a hold nobody has ended. */
    heldOrders: number;
    /** Orders with an attention note (held orders included). The note is never cleared, so alert on a rise. */
    ordersWithAttention: number;
    /** Provider events kept and still unprocessed after STALE_EVENT_MINUTES: the replay worker is not finishing them. */
    staleProviderEvents: number;
    /** Open checkouts whose hold ran out more than CHECKOUT_GRACE_MINUTES ago: the sweep is not finishing them. */
    openCheckoutsPastExpiry: number;
    /** Undelivered outbox rows (webhooks to the storefront, emails) that used up their attempts. */
    outboxRowsOutOfAttempts: number;
    undeliveredOutboxRows: number;
    oldestUndeliveredOutboxAgeSeconds: number | null;
    /** Cancelled orders that took money which has not all been returned: a refund is pending, failed or was never made. The order's own attention note may be old, so this counts the balance. */
    cancelledOrdersWithRefundOwed: number;
    /** Open Payments check findings of the shops that have had a finished check (src/reconcile/run.ts): a finding stays open until a check resolves it or an owner dismisses it. Alert on any above 0: Stripe and the order tables disagree. */
    reconcileDifferences: number;
    paymentDeclinesLastHour: number;
    paymentDeclinesLast24h: number;
  };
  /** When the daily reconcile last finished (any shop), or null when it never has. A poller alerts when this is older than a day and a half. */
  lastReconcileAt: string | null;
  thresholds: {
    staleEventMinutes: number;
    checkoutGraceMinutes: number;
    outboxMaxAttempts: number;
    oldestUndeliveredOutboxAgeSeconds: number;
    paymentDeclinesLastHour: null;
    paymentDeclinesLast24h: null;
  };
};

type FieldChecks<T> = {
  [K in keyof T]-?: T[K] extends object ? FieldChecks<T[K]> : (value: unknown) => value is T[K];
};

const isString = (value: unknown): value is string => typeof value === "string";
const isNull = (value: unknown): value is null => value === null;
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNonnegativeNumber = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;
const isCount = (value: unknown): value is number => isNonnegativeNumber(value) && Number.isSafeInteger(value);

export const OPS_HEALTH_FIELDS = {
  checkedAt: isString,
  stripeEvents: (value): value is OpsHealth["stripeEvents"] => {
    if (value === undefined) return true;
    if (!value || typeof value !== "object") return false;
    const { pending, retrying, deadLettered } = value as Record<string, unknown>;
    return isCount(pending) && isCount(retrying) && isCount(deadLettered);
  },
  counts: {
    heldOrders: isFiniteNumber,
    ordersWithAttention: isCount,
    staleProviderEvents: isCount,
    openCheckoutsPastExpiry: isCount,
    outboxRowsOutOfAttempts: isCount,
    undeliveredOutboxRows: isFiniteNumber,
    oldestUndeliveredOutboxAgeSeconds: (value): value is number | null => value === null || isNonnegativeNumber(value),
    cancelledOrdersWithRefundOwed: isCount,
    reconcileDifferences: isCount,
    paymentDeclinesLastHour: isCount,
    paymentDeclinesLast24h: isFiniteNumber,
  },
  lastReconcileAt: (value): value is string | null => value === null || (isString(value) && Number.isFinite(Date.parse(value))),
  thresholds: {
    staleEventMinutes: isFiniteNumber,
    checkoutGraceMinutes: isFiniteNumber,
    outboxMaxAttempts: isFiniteNumber,
    oldestUndeliveredOutboxAgeSeconds: isNonnegativeNumber,
    paymentDeclinesLastHour: isNull,
    paymentDeclinesLast24h: isNull,
  },
} satisfies FieldChecks<OpsHealth>;
