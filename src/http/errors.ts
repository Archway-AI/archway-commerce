// One error model for every admin, order, governance, ops and ingest route:
// `{ error, userErrors: [{ field, message, code }], ... }` with its HTTP status.
// All 14 *Error classes (plus CheckoutRefused and Postgres constraint errors) map here once so every route family answers the same shape.
import type { Context } from "hono";
import { defaultErrorCode, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import { pgError } from "../checkout/db-errors.ts";
import { CheckoutRefused } from "../checkout/start.ts";
import type { RefusalReason } from "../checkout/start.ts";
import { BatchError } from "../collect/validate.ts";
import { EmailSendError } from "../email/transport.ts";
import { FulfillmentPortError } from "../fulfillment/port.ts";
import { KeyError } from "../governance/keys.ts";
import { PolicyError } from "../governance/policy.ts";
import { GovernanceError } from "../governance/port.ts";
import { failedRequestOf } from "../governance/run.ts";
import { RecoverError } from "../ops/recover.ts";
import { HoldError } from "../orders/holds.ts";
import { OrderQueryError } from "../orders/queries.ts";
import { RefundError, refundErrorBody } from "../orders/refund.ts";
import { PricingError } from "../pricing/engine.ts";
import { TaxStatusError } from "../tax/status.ts";
import { isConfigAdapterError } from "../config/config-adapter-kit.ts";

export type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503;

export type ApiErrorBody = {
  error: string;
  userErrors: UserErrorEntry[];
  code?: string;
  [extra: string]: unknown;
};

export type MappedError = {
  status: ApiErrorStatus;
  body: ApiErrorBody;
};

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const RESTRICT_VIOLATION = "23001";
const CHECK_VIOLATION = "23514";

const CHECKOUT_STATUS: Record<RefusalReason, ApiErrorStatus> = {
  not_found: 404,
  empty_cart: 409,
  cart_completed: 409,
  unavailable: 409,
  out_of_stock: 409,
  discount_unavailable: 409,
  in_progress: 409,
  payment_provider: 502,
  payments_unavailable: 503, wallet_unavailable: 409,
  login_required: 403,
  cart_validation_failed: 409, invalid_tip: 400, shipping_option_changed: 409, landed_cost_unavailable: 409,
};

const FULFILLMENT_STATUS: Record<FulfillmentPortError["code"], ApiErrorStatus> = {
  not_found: 404,
  shipped: 409,
  rejected: 400,
  unavailable: 502,
};

const entry = (message: string, code: string, field: string[] | null = null): UserErrorEntry => ({ field, message, code });

const fromEntries = (status: ApiErrorStatus, message: string, entries?: UserErrorEntry[], extra: Record<string, unknown> = {}): MappedError => ({
  status,
  body: {
    error: message,
    userErrors: entries?.length ? entries : [entry(message, defaultErrorCode(status))],
    ...extra,
  },
});

/** Builds the same error body for a route that knows its status before it calls the domain. */
export const errorBody = (status: ApiErrorStatus, message: string): ApiErrorBody => fromEntries(status, message).body;

/** Maps any domain, governance, port, or database constraint error into one HTTP status + Shopify-style `{ error, userErrors }` body. */
export function mapError(error: unknown): MappedError | undefined {
  if (isConfigAdapterError(error)) {
    const status = (
      error.statusCode === 400 ||
      error.statusCode === 401 ||
      error.statusCode === 403 ||
      error.statusCode === 404 ||
      error.statusCode === 409 ||
      error.statusCode === 413 ||
      error.statusCode === 422 ||
      error.statusCode === 429 ||
      error.statusCode === 502 ||
      error.statusCode === 503
        ? error.statusCode
        : 422
    ) as ApiErrorStatus;
    return fromEntries(status, error.message, [entry(error.message, error.code)], {
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  if (error instanceof WriteError) {
    return fromEntries(error.status, error.message, error.userErrors);
  }
  if (error instanceof GovernanceError) {
    return fromEntries(error.status, error.message, [entry(error.message, error.code.toUpperCase())], { code: error.code });
  }
  if (error instanceof RefundError) {
    // #63's refund body: no userErrors on a 5xx (so the cast), ACCESS_DENIED on a 403, the once value spread in.
    return { status: error.status, body: refundErrorBody(error) as ApiErrorBody };
  }
  if (error instanceof HoldError) {
    return fromEntries(error.status, error.message, error.userErrors);
  }
  if (error instanceof OrderQueryError) {
    return fromEntries(error.status, error.message);
  }
  if (error instanceof RecoverError) {
    return fromEntries(error.status, error.message);
  }
  if (error instanceof BatchError) {
    return fromEntries(error.status, error.message);
  }
  if (error instanceof TaxStatusError) {
    const message = `Stripe: ${error.message}`;
    return fromEntries(502, message, [entry(message, "UPSTREAM_ERROR")]);
  }
  if (error instanceof FulfillmentPortError) {
    return fromEntries(FULFILLMENT_STATUS[error.code], error.message, [entry(error.message, error.code.toUpperCase())]);
  }
  if (error instanceof KeyError) {
    return fromEntries(400, error.message, [entry(error.message, "INVALID")]);
  }
  if (error instanceof PolicyError) {
    return fromEntries(400, error.message, [entry(error.message, "POLICY_INVALID")]);
  }
  if (error instanceof EmailSendError) {
    return fromEntries(502, error.message, [entry(error.message, "UPSTREAM_ERROR")]);
  }
  if (error instanceof PricingError) {
    return fromEntries(400, error.message, [entry(error.message, error.code.toUpperCase())]);
  }
  if (error instanceof CheckoutRefused) {
    return fromEntries(CHECKOUT_STATUS[error.reason], error.message, [entry(error.message, error.reason.toUpperCase())]);
  }
  const pg = pgError(error);
  if (pg?.code === UNIQUE_VIOLATION) {
    const message = "A record with that handle or name already exists";
    return fromEntries(409, message, [entry(message, "TAKEN")]);
  }
  if (pg?.code === FOREIGN_KEY_VIOLATION || pg?.code === RESTRICT_VIOLATION) {
    if (pg.constraint?.includes("category")) {
      const message = "categoryId is not a known category";
      return fromEntries(400, message, [entry(message, "INVALID", ["categoryId"])]);
    }
    const message = "Other records still refer to this one; archive it instead";
    return fromEntries(409, message, [entry(message, "INVALID")]);
  }
  if (pg?.code === CHECK_VIOLATION) {
    const message = "The database refused the change";
    return fromEntries(409, message, [entry(message, "INVALID")]);
  }
  return undefined;
}

/** Answers a mapped error on `c` (preserving `x-governance-request` when an executor failed). Returns undefined for unexpected 500s. */
export function respondError(c: Context, error: unknown): Response | undefined {
  const failed = failedRequestOf(error);
  if (failed) c.header("x-governance-request", failed);
  const mapped = mapError(error);
  if (!mapped) return undefined;
  return c.json(mapped.body, mapped.status);
}

/** A 401 unauthorized response in the same `{ error, userErrors }` shape. */
export const unauthorizedBody = () => errorBody(401, "unauthorized");
