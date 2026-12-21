import { UserError } from "../admin/input.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";

/**
 * The one check on a shop's currency, run wherever it is written (a settings change and its governed executor, shop creation). Draft orders, edit
 * payment links and refunds send Stripe the stored minor amount as it stands, so a currency whose Stripe amount differs from it (ISK and UGX at
 * 1/100, MGA at 100 times) is charged wrongly while the order is marked paid. Only the currencies the checkout takes are allowed.
 * A code that is not three capital letters is a 400; a well-formed code outside the list is a 422 that names the list.
 */
export function shopCurrency(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) throw new UserError(400, "Expected a three-letter currency code", { field });
  if (!CHECKOUT_CURRENCIES.includes(value)) {
    throw new UserError(422, `${value} is not supported yet: Commerce cannot charge it correctly through Stripe. A shop's currency must be one of ${CHECKOUT_CURRENCIES.join(", ")}.`, { field, code: "UNSUPPORTED_CURRENCY" });
  }
  return value;
}
