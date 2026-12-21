// The EasyPost ReferralCustomer client against an injected transport: what it sends, with which key, and that no failure quotes a key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addReferralPaymentMethod, createReferralCustomer, ReferralError } from "./easypost-referral.ts";

const apiKey = "EZAKplatformkey";
const customer = { name: "Maple Inc", email: "owner@maple.example", phone: "+14165550100" };
const account = { id: "user_abc123", object: "User", api_keys: [
  { object: "ApiKey", mode: "test", key: "EZTKchildtest", active: true }, { object: "ApiKey", mode: "production", key: "EZAKchildlive", active: true }] };

function transport(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send = (async (url: URL, init: RequestInit) => { calls.push({ url: String(url), init }); return answer(); }) as unknown as typeof fetch;
  return { calls, send };
}
const auth = (key: string) => "Basic " + Buffer.from(key + ":").toString("base64");

test("a referral customer is created over HTTPS with the platform key, no redirects and a deadline, and both keys are read", async () => {
  const { calls, send } = transport(() => Response.json(account, { status: 201 }));
  assert.deepEqual(await createReferralCustomer(customer, { apiKey, fetch: send }), { externalAccountId: "user_abc123", testApiKey: "EZTKchildtest", productionApiKey: "EZAKchildlive" });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, "https://api.easypost.com/v2/referral_customers");
  assert.deepEqual([init.method, init.redirect], ["POST", "error"]);
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal((init.headers as Record<string, string>).authorization, auth(apiKey));
  assert.deepEqual(JSON.parse(String(init.body)), { user: customer });
});

test("a refusal is rejected with EasyPost's code; no answer, a server error and an answer without keys are unavailable; none quotes a key", async () => {
  const cases: [() => Response, "rejected" | "unavailable", RegExp][] = [
    [() => Response.json({ error: { code: "USER.EMAIL.TAKEN", message: `taken, key ${apiKey}` } }, { status: 422 }), "rejected", /422 \(USER\.EMAIL\.TAKEN\)$/],
    [() => Response.json({ error: { code: `bad ${apiKey}` } }, { status: 401 }), "rejected", /answered 401$/],
    [() => new Response(`oops ${apiKey}`, { status: 500 }), "unavailable", /answered 500$/],
    [() => new Response("", { status: 429 }), "unavailable", /answered 429$/],
    [() => { throw new Error(`connect failed ${apiKey}`); }, "unavailable", /did not answer$/],
    [() => Response.json({ ...account, api_keys: [] }), "unavailable", /without the new account/],
    [() => Response.json({ ...account, id: "user/../x" }), "unavailable", /without the new account/],
  ];
  for (const [answer, code, message] of cases) {
    await assert.rejects(createReferralCustomer(customer, { apiKey, fetch: transport(answer).send }), (error: unknown) =>
      error instanceof ReferralError && error.code === code && message.test(error.message) && !error.message.includes(apiKey) && error.cause === undefined, String(message));
  }
});

test("a payment method is attached with the merchant's key by its Stripe references, and a card number is never sent", async () => {
  const { calls, send } = transport(() => Response.json({ id: "pm_x" }));
  const input = { stripeCustomerId: "cus_123", paymentMethodReference: "card_456", priority: "primary" as const };
  await addReferralPaymentMethod(input, { apiKey: "EZAKchildlive", fetch: send });
  assert.equal(calls[0].url, "https://api.easypost.com/beta/referral_customers/payment_method");
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, auth("EZAKchildlive"));
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { payment_method: { stripe_customer_id: "cus_123", payment_method_reference: "card_456", priority: "primary" } });
  for (const bad of [{ paymentMethodReference: "4242424242424242" }, { stripeCustomerId: "4242424242424242" }]) {
    await assert.rejects(addReferralPaymentMethod({ ...input, ...bad }, { apiKey, fetch: send }), (e: unknown) => e instanceof ReferralError && !e.message.includes("4242"));
  }
  assert.equal(calls.length, 1);
});
