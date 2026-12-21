import { UserError } from "../admin/input.ts";
import { supportsCheckoutCurrency } from "../money/currencies.ts";

export function requireStripeChargeCurrency(currency: string): void {
  if (!supportsCheckoutCurrency(currency)) {
    throw new UserError(409, `Commerce cannot create a Stripe payment link in ${currency}.`, { code: "UNSUPPORTED_CURRENCY" });
  }
}
