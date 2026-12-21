// A line's properties in the shopper's mail, from a real order: the cart's line attributes ride to the order line, and the order
// confirmation and shipping confirmation (the shop's default Liquid templates) show the visible ones under the variant.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliverEmails, settleBackgroundEmails } from "./deliver.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("line properties in order and shipping mail", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("lprops"); });
  after(async () => { await w.done(); });
  const flush = async () => { await settleBackgroundEmails(); await deliverEmails(w.t.db, w.email); };

  // A cart keeps one value per key (src/cart/cart.ts), so duplicate keys are covered by the renderers' own tests.
  test("visible properties show under the variant in HTML and text; underscore keys and blank values never reach the shopper", async () => {
    const lines = [{ variant: w.shop.B, quantity: 1, attributes: [
      { key: "Character", value: "Conrad <b>&</b>" },
      { key: "_avatarId", value: "av_hidden_1" },
      { key: "Blank", value: "  " },
      { key: "Companion", value: "Grandpa" },
    ] }];
    const order = await w.place(lines, { email: "props@example.com" });
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: true, trackingNumber: "1Z1" }, 201);
    await flush();
    const mails = w.mailbox.sent.filter((m) => m.to === "props@example.com");
    const confirmation = mails.find((m) => /confirmed/.test(m.subject));
    const shipped = mails.find((m) => /has shipped/.test(m.subject));
    assert.ok(confirmation && shipped, `both mails were sent: ${mails.map((m) => m.subject).join(", ")}`);
    for (const mail of [confirmation, shipped]) {
      assert.ok(mail.html.includes(`<br><span style="color:#4a4a4a;">Character: Conrad &lt;b&gt;&amp;&lt;/b&gt;</span><br><span style="color:#4a4a4a;">Companion: Grandpa</span>`), mail.html);
      assert.match(mail.text, /\n *Character: Conrad <b>&<\/b>\n *Companion: Grandpa\b/);
      for (const part of [mail.html, mail.text]) {
        assert.ok(!part.includes("_avatarId") && !part.includes("av_hidden_1"), "an underscore key stays hidden");
        assert.ok(!part.includes("Blank:"), "a blank value is not shown");
      }
    }
  });
});
