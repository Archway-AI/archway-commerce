// Tags every Stripe object a verification makes with metadata archway_validation=<runid>, so a run's objects can be found and swept.
import type Stripe from "stripe";
import type { StripePort } from "../../src/checkout/stripe.ts";

export const VALIDATION_KEY = "archway_validation";

/** POST paths that make a Stripe object. A POST to any other path must name an existing object and an action. */
export const CREATE_PATHS = [
  "customers", "products", "prices", "coupons", "refunds", "subscriptions", "payment_intents", "checkout/sessions", "tax/calculations",
  "tax/transactions/create_from_calculation", "tax/transactions/create_reversal", "test_helpers/test_clocks", "webhook_endpoints",
];
/** Objects Stripe gives no metadata field: nothing on them can carry the tag. */
export const UNTAGGABLE_PATHS = ["tax/calculations", "test_helpers/test_clocks"];

/** `{ archway_validation: tag }`, or `{}` when there is no tag. */
export const validationMetadata = (tag: string | undefined): Record<string, string> => (tag ? { [VALIDATION_KEY]: tag } : {});

const merge = <T extends { metadata?: Stripe.Emptyable<Stripe.MetadataParam> }>(params: T, tag: string): T =>
  ({ ...params, metadata: { ...(typeof params.metadata === "object" ? params.metadata : {}), [VALIDATION_KEY]: tag } });

/** The create params with the tag added to the object and to the PaymentIntent or Subscription it makes. */
function tagSession(params: Stripe.Checkout.SessionCreateParams, tag: string): Stripe.Checkout.SessionCreateParams {
  const tagged = merge(params, tag);
  if (params.mode === "payment") tagged.payment_intent_data = merge(params.payment_intent_data ?? {}, tag);
  if (params.mode === "subscription") tagged.subscription_data = merge(params.subscription_data ?? {}, tag);
  return tagged;
}

/**
 * The port with archway_validation=<tag> added to the metadata of every object it creates (coupons, products, Checkout Sessions with their
 * PaymentIntents and Subscriptions, refunds, subscriptions, PaymentIntents). Without a tag the port is returned as it is. Stripe Tax calculations and
 * the tax transactions the port makes take no metadata through StripePort, so those two are not tagged.
 */
export function tagStripePort<P extends StripePort>(port: P, tag: string | undefined): P {
  if (!tag) return port;
  const wrap: Record<string, (args: unknown[]) => unknown[]> = {
    createCoupon: ([p, ...rest]) => [merge(p as Stripe.CouponCreateParams, tag), ...rest],
    createProduct: ([p, ...rest]) => [merge(p as Stripe.ProductCreateParams, tag), ...rest],
    createSession: ([p, ...rest]) => [tagSession(p as Stripe.Checkout.SessionCreateParams, tag), ...rest],
    createRefund: ([p, ...rest]) => [merge(p as Stripe.RefundCreateParams, tag), ...rest],
    createSubscription: ([p, ...rest]) => [merge(p as Stripe.SubscriptionCreateParams, tag), ...rest],
    createPaymentIntent: ([p, ...rest]) => [merge(p as Stripe.PaymentIntentCreateParams, tag), ...rest],
  };
  return new Proxy(port, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      const change = typeof name === "string" ? wrap[name] : undefined;
      return (...args: unknown[]) => value.apply(target, change ? change(args) : args);
    },
  });
}
