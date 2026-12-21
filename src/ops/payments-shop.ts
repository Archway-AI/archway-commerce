// A client passed into a job or executor may be restricted to one shop.
export const PAYMENTS_SHOP_CODE = "PAYMENTS_SHOP_MISMATCH";
export const paymentsShopMessage = "These payment credentials serve one shop only. The requested shop requires its own credentials.";

/** Whether this process may act for `orgId`: true when no payments shop is set or `orgId` is it. */
export const servesShop = (paymentsShop: string | undefined, orgId: string): boolean => !paymentsShop || paymentsShop === orgId.toLowerCase();

/** Throws `make()` when the process may not act for `orgId`; the caller picks the error type its layer answers with. */
export function requirePaymentsShop(paymentsShop: string | undefined, orgId: string, make: () => Error): void {
  if (!servesShop(paymentsShop, orgId)) throw make();
}
