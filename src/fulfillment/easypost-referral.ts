// EasyPost ReferralCustomer (https://docs.easypost.com/docs/users/referral-customers): a sub-account under the platform's EasyPost account, with its
// own API keys and its own wallet, so the merchant funds the postage and the platform never does.
//
//   createReferralCustomer    POST /v2/referral_customers { user: { name, email, phone } }, with the platform key. The new account's API keys are in
//                             the answer and are never readable again: the caller seals them in the same step. Creating the account certifies that
//                             the merchant agreed to EasyPost's terms.
//   addReferralPaymentMethod  POST /beta/referral_customers/payment_method, with the merchant's own production key. It takes the references of a card
//                             or bank account the merchant already tokenized with Stripe. A card number is refused before anything is sent.
//
// Requests go to https://api.easypost.com only, redirects are refused so a key is never sent elsewhere, and no error quotes a key or an answer's body.

const ORIGIN = "https://api.easypost.com";
const TIMEOUT_MS = 15_000;

export type ReferralOptions = { apiKey: string; fetch?: typeof fetch };
export type ReferralCustomer = { externalAccountId: string; testApiKey: string | null; productionApiKey: string | null };
export type ReferralPaymentMethod = { stripeCustomerId: string; paymentMethodReference: string; priority: "primary" | "secondary" };

/** `rejected`: EasyPost refused the request and did nothing. `unavailable`: it did not answer readably, so it may have acted. */
export class ReferralError extends Error {
  readonly code: "rejected" | "unavailable";
  constructor(code: "rejected" | "unavailable", message: string) {
    super(message);
    this.name = "ReferralError";
    this.code = code;
  }
}

type Json = Record<string, unknown>;
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

async function post(path: string, body: Json, { apiKey, fetch: send = fetch }: ReferralOptions): Promise<Json> {
  let response: Response;
  let answer: unknown;
  try {
    response = await send(new URL(path, ORIGIN), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify(body),
      headers: { authorization: "Basic " + Buffer.from(`${apiKey}:`).toString("base64"), "content-type": "application/json" },
    });
    answer = await response.json().catch(() => null);
  } catch {
    throw new ReferralError("unavailable", "EasyPost did not answer");
  }
  if (!response.ok) {
    // EasyPost's error code is a fixed word (USER.EMAIL.TAKEN); its message can quote what was sent, so it is left out.
    const code = text(object(object(answer).error).code);
    const refused = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
    throw new ReferralError(refused ? "rejected" : "unavailable", `EasyPost answered ${response.status}${code && /^[A-Z0-9_.]{1,80}$/.test(code) ? ` (${code})` : ""}`);
  }
  return object(answer);
}

export async function createReferralCustomer(input: { name: string; email: string; phone: string }, options: ReferralOptions): Promise<ReferralCustomer> {
  const answer = await post("/v2/referral_customers", { user: { name: input.name, email: input.email, phone: input.phone } }, options);
  const externalAccountId = text(answer.id);
  const keys = (Array.isArray(answer.api_keys) ? answer.api_keys : []).map(object);
  const keyOf = (mode: string) => text(keys.find((k) => k.mode === mode && k.active !== false)?.key);
  const customer = { testApiKey: keyOf("test"), productionApiKey: keyOf("production") };
  if (!externalAccountId || !/^[A-Za-z0-9_-]{1,200}$/.test(externalAccountId) || (!customer.testApiKey && !customer.productionApiKey)) {
    throw new ReferralError("unavailable", "EasyPost answered without the new account's id and API keys");
  }
  return { externalAccountId, ...customer };
}

/** Attaches a tokenized card or bank account to the merchant's wallet. `apiKey` is the merchant account's production key, never the platform's. */
export async function addReferralPaymentMethod(input: ReferralPaymentMethod, options: ReferralOptions): Promise<void> {
  if (!/^cus_[A-Za-z0-9]{1,200}$/.test(input.stripeCustomerId)) throw new ReferralError("rejected", "a Stripe customer id (cus_...) is required");
  if (!/^(?:pm|card|ba)_[A-Za-z0-9]{1,200}$/.test(input.paymentMethodReference)) {
    throw new ReferralError("rejected", "a tokenized payment method (pm_..., card_... or ba_...) is required, never a card number");
  }
  await post("/beta/referral_customers/payment_method", {
    payment_method: { stripe_customer_id: input.stripeCustomerId, payment_method_reference: input.paymentMethodReference, priority: input.priority },
  }, options);
}
