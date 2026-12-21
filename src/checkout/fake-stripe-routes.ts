// Only the simulator origin selected at boot is reachable. Keep Stripe keys, browser
// cookies and request headers out of the relay, and never follow a redirect.
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import type Stripe from "stripe";
import { minorUnitsForMajor } from "../format.ts";
import { readBoundedText } from "../http/body.ts";
import { isAllowedBrowserOrigin } from "../http/request-origin.ts";
import type { CheckoutDeps } from "./config.ts";
import { formatMoney } from "./pages.ts";

// Translate only the Session fields checkout.js reads, leaving server metadata private.
function browserSession(session: Stripe.Checkout.Session) {
  const currency = session.currency!.toUpperCase();
  const money = (minorUnitsAmount?: number | null) => minorUnitsAmount == null ? undefined
    : { minorUnitsAmount, amount: formatMoney(BigInt(minorUnitsAmount), currency) };
  const shippingOptions = (session.shipping_options ?? []).map(({ shipping_rate: rate, shipping_amount: amount }) =>
    typeof rate === "string" ? { id: rate, displayName: rate, amount: money(amount) }
      : { id: rate.id, displayName: rate.display_name, amount: money(rate.fixed_amount?.amount ?? amount) });
  const selected = session.shipping_cost?.shipping_rate;
  return {
    email: session.customer_details?.email ?? session.customer_email,
    minorUnitsAmountDivisor: minorUnitsForMajor(1, currency),
    total: {
      total: money(session.amount_total),
      shippingRate: money(session.total_details?.amount_shipping),
      taxExclusive: money(session.total_details?.amount_tax),
    },
    shippingOptions,
    shippingOption: shippingOptions.find((o) => o.id === (typeof selected === "string" ? selected : selected?.id)),
  };
}

let script: string | undefined;

export function fakeStripeRoutes({ fakeStripeOrigin }: CheckoutDeps): Hono {
  const app = new Hono();
  if (fakeStripeOrigin) script ??= readFileSync(new URL("./assets/fake-stripe.js", import.meta.url), "utf8");
  app.get("/checkout-assets/fake-stripe.js", (c) => {
    if (!fakeStripeOrigin || !script) return c.notFound();
    c.header("Cache-Control", "no-store");
    c.header("Content-Type", "text/javascript; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(script);
  });

  for (const op of ["confirm", "update"] as const) {
    app.post(`/checkout-assets/fake-stripe-${op}`, async (c) => {
      if (!fakeStripeOrigin) return c.notFound();
      c.header("Cache-Control", "no-store");
      if (!isAllowedBrowserOrigin(c.req.raw)) return c.text("Forbidden", 403);
      if (!/^application\/json(?:;|$)/i.test(c.req.header("Content-Type") ?? "")) return c.text("Expected JSON", 415);
      const text = await readBoundedText(c.req.raw, 4096);
      if (text === null) return c.text("Request body too large", 413);
      let input;
      try { input = JSON.parse(text); } catch { return c.text("Invalid JSON", 400); }
      const { sessionId, email, phone, shipping, shippingOptionId, cardNumber } = input ?? {};
      if (typeof sessionId !== "string" || !/^cs_fakestripe_[a-zA-Z0-9_-]+$/.test(sessionId)) return c.notFound();
      const headers = new Headers({ "Content-Type": "application/json" });
      if (op === "confirm") {
        if (typeof cardNumber !== "string" || !/^(4242424242424242|4000000000000002|4000000000009995)$/.test(cardNumber)) {
          return c.json({ error: { message: "Use a simulator test card." } }, 400);
        }
        // A declined card can be replaced while retries of the same scenario converge.
        headers.set("Idempotency-Key", `${sessionId}-${cardNumber.slice(-4)}`);
      }
      try {
        const response = await fetch(`${fakeStripeOrigin}/v1/fakestripe/sessions/${sessionId}/${op}`, {
          method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ email, phone, shipping, shippingOptionId, cardNumber: op === "confirm" ? cardNumber : undefined }),
        });
        const result = await response.json();
        if (!response.ok) return Response.json({ error: result.error }, {
          status: response.status, headers: { "Cache-Control": "no-store" },
        });
        if (result.id !== sessionId || (op === "confirm" && result.status !== "complete")) throw new Error("Unexpected session");
        return c.json(browserSession(result));
      } catch {
        return c.json({ error: { message: "The payment simulator did not respond correctly." } }, 502);
      }
    });
  }
  return app;
}
