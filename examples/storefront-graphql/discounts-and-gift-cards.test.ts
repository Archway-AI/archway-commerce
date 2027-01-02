import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runDiscountsAndGiftCardsExample } from "./discounts-and-gift-cards.ts";

const scriptPath = fileURLToPath(new URL("./discounts-and-gift-cards.ts", import.meta.url));
const CART_ID = "gid://shopify/Cart/c1-demo-discounts?key=demo";
const VARIANT_ID = "gid://shopify/ProductVariant/42";

type RecordedOp = { op: string; variables: Record<string, unknown>; token: string | undefined };

async function withMockStorefront(
  opts: { discountError?: string; giftCardError?: string } = {},
): Promise<{ url: string; ops: RecordedOp[]; close: () => Promise<void> }> {
  const ops: RecordedOp[] = [];
  let baseUrl = "";
  let appliedDiscount = false;
  let appliedGiftCard = false;

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/2026-10/graphql.json");
    const raw = await text(req);
    const { query, variables } = JSON.parse(raw) as { query: string; variables: Record<string, unknown> };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "Unknown";
    ops.push({
      op,
      variables,
      token: req.headers["x-shopify-storefront-access-token"] as string | undefined,
    });

    const cartSnapshot = () => ({
      id: CART_ID,
      checkoutUrl: `${baseUrl}/checkouts/cn/c1-demo-discounts?key=demo`,
      totalQuantity: 1,
      cost: {
        subtotalAmount: { amount: "40.00", currencyCode: "CAD" },
        totalAmount: {
          amount: appliedGiftCard ? "0.00" : appliedDiscount ? "36.00" : "40.00",
          currencyCode: "CAD",
        },
      },
      discountCodes: appliedDiscount ? [{ code: "WELCOME10", applicable: true }] : [],
      appliedGiftCards: appliedGiftCard
        ? [
          {
            id: "gid://shopify/AppliedGiftCard/1",
            lastCharacters: "2026",
            amountUsed: { amount: "36.00", currencyCode: "CAD" },
            balance: { amount: "64.00", currencyCode: "CAD" },
          },
        ]
        : [],
    });

    const send = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));

    if (op === "AvailableVariants") {
      return send({
        products: {
          nodes: [
            {
              title: "Demo Tee",
              variants: {
                nodes: [
                  { id: "gid://shopify/ProductVariant/1", title: "Sold Out", availableForSale: false, price: { amount: "20.00", currencyCode: "CAD" } },
                  { id: VARIANT_ID, title: "Medium", availableForSale: true, price: { amount: "40.00", currencyCode: "CAD" } },
                ],
              },
            },
          ],
        },
      });
    }
    if (op === "CartCreate") {
      return send({ cartCreate: { cart: cartSnapshot(), userErrors: [] } });
    }
    if (op === "CartDiscountCodesUpdate") {
      if (opts.discountError) {
        return send({
          cartDiscountCodesUpdate: {
            cart: cartSnapshot(),
            userErrors: [{ field: ["discountCodes"], message: opts.discountError }],
          },
        });
      }
      appliedDiscount = true;
      return send({ cartDiscountCodesUpdate: { cart: cartSnapshot(), userErrors: [] } });
    }
    if (op === "CartGiftCardCodesUpdate") {
      if (opts.giftCardError) {
        return send({
          cartGiftCardCodesUpdate: {
            cart: cartSnapshot(),
            userErrors: [{ field: ["giftCardCodes"], message: opts.giftCardError }],
          },
        });
      }
      appliedGiftCard = true;
      return send({ cartGiftCardCodesUpdate: { cart: cartSnapshot(), userErrors: [] } });
    }
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ errors: [{ message: `Unexpected operation ${op}` }] }));
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("server failed to bind");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    url: baseUrl,
    ops,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("examples/storefront-graphql/discounts-and-gift-cards", () => {
  test("runs cartCreate -> cartDiscountCodesUpdate (WELCOME10) -> cartGiftCardCodesUpdate (DEMO-GIFT-CARD-2026)", async (t) => {
    const mock = await withMockStorefront();
    t.after(() => mock.close());

    const result = await runDiscountsAndGiftCardsExample({ apiUrl: mock.url });

    assert.deepEqual(
      mock.ops.map((o) => o.op),
      ["AvailableVariants", "CartCreate", "CartDiscountCodesUpdate", "CartGiftCardCodesUpdate"],
    );
    for (const op of mock.ops) {
      assert.equal(op.token, "prototype-not-a-secret");
    }
    assert.deepEqual(mock.ops[1]!.variables, { input: { lines: [{ merchandiseId: VARIANT_ID, quantity: 1 }] } });
    assert.deepEqual(mock.ops[2]!.variables, { cartId: CART_ID, discountCodes: ["WELCOME10"] });
    assert.deepEqual(mock.ops[3]!.variables, { cartId: CART_ID, giftCardCodes: ["DEMO-GIFT-CARD-2026"] });

    assert.equal(result.cartId, CART_ID);
    assert.equal(result.variantId, VARIANT_ID);
    assert.deepEqual(result.discountCodes, [{ code: "WELCOME10", applicable: true }]);
    assert.equal(result.appliedGiftCards.length, 1);
    assert.equal(result.appliedGiftCards[0]!.lastCharacters, "2026");
    assert.deepEqual(result.subtotalAmount, { amount: "40.00", currencyCode: "CAD" });
    assert.deepEqual(result.totalAmount, { amount: "0.00", currencyCode: "CAD" });
    assert.equal(result.checkoutUrl, `${mock.url}/checkouts/cn/c1-demo-discounts?key=demo`);
  });

  test("surfaces userErrors from discount or gift card mutations", async (t) => {
    const badDiscount = await withMockStorefront({ discountError: "Discount code expired" });
    t.after(() => badDiscount.close());
    await assert.rejects(
      runDiscountsAndGiftCardsExample({ apiUrl: badDiscount.url, variantId: VARIANT_ID }),
      /cartDiscountCodesUpdate failed: discountCodes: Discount code expired/,
    );

    const badGift = await withMockStorefront({ giftCardError: "Gift card disabled" });
    t.after(() => badGift.close());
    await assert.rejects(
      runDiscountsAndGiftCardsExample({ apiUrl: badGift.url, variantId: VARIANT_ID }),
      /cartGiftCardCodesUpdate failed: giftCardCodes: Gift card disabled/,
    );
  });

  test("runs cleanly as a standalone CLI script against ARCHWAY_API_URL", async (t) => {
    const mock = await withMockStorefront();
    t.after(() => mock.close());

    const child = spawn(process.execPath, [scriptPath], {
      env: { PATH: process.env.PATH ?? "", ARCHWAY_API_URL: mock.url },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [stdout, stderr, [code]] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      once(child, "close"),
    ]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /cartCreate\s+gid:\/\/shopify\/Cart\/c1-demo-discounts/);
    assert.match(stdout, /cartDiscountCodesUpdate\s+WELCOME10 \(applicable\)/);
    assert.match(stdout, /cartGiftCardCodesUpdate\s+••••2026 \(-36\.00 CAD\)/);
    assert.match(stdout, /totals\s+subtotal 40\.00 CAD, due 0\.00 CAD/);
  });
});
