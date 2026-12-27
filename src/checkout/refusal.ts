import type { CartValidationError } from "../functions/apply.ts";

export type RefusalReason = "cart_validation_failed" | "invalid_tip" | "landed_cost_unavailable" | "not_found" | "empty_cart" | "cart_completed" | "unavailable" | "out_of_stock" | "discount_unavailable" | "in_progress" | "payment_provider" | "payments_unavailable" | "wallet_unavailable" | "login_required" | "shipping_option_changed";

export class CheckoutRefused extends Error {
  reason: RefusalReason;
  validationErrors?: CartValidationError[];
  constructor(reason: RefusalReason, message: string, validationErrors?: CartValidationError[]) {
    super(message);
    this.reason = reason;
    this.validationErrors = validationErrors;
  }
}
