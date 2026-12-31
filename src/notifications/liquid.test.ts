// Unit tests for the sandboxed Liquid notification engine and every default template in the catalogue.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NOTIFICATION_CATALOGUE, NOTIFICATION_HANDLES } from "./catalogue.ts";
import { DEFAULT_RENDER_LIMITS, htmlToText, renderLiquidTemplate, TemplateRenderError } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";

describe("notification Liquid templates and sandbox", () => {
  test("every default template in the catalogue renders against its sample context with zero missing variables", () => {
    assert.ok(NOTIFICATION_HANDLES.length >= 20, "catalogue covers customer and staff notification sets");
    for (const handle of NOTIFICATION_HANDLES) {
      const spec = NOTIFICATION_CATALOGUE[handle];
      const ctx = sampleContextFor(handle, { name: "Test Shop", currency: "CAD" });
      const rendered = renderLiquidTemplate(
        { subject: spec.defaultSubject, body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) },
        ctx,
        { strictVariables: true },
      );
      assert.ok(rendered.subject.length > 0, `${handle}: subject must be non-empty`);
      assert.ok(!/[\r\n]/.test(rendered.subject), `${handle}: subject must be one line`);
      assert.ok(rendered.html.includes("<!doctype html>"), `${handle}: html must include document shell`);
      assert.ok(rendered.html.includes("Test Shop"), `${handle}: html must include shop name`);
      assert.ok(rendered.text.length > 10, `${handle}: text alternative must be non-empty`);
      assert.ok(!rendered.html.includes("{{"), `${handle}: no unrendered liquid tags in html`);
      assert.ok(!rendered.subject.includes("{{"), `${handle}: no unrendered liquid tags in subject`);
    }
  });

  test("money filters format currencies accurately including zero-decimal currencies", () => {
    const usd = renderLiquidTemplate(
      { subject: "{{ total_price | money_with_currency }}", body: "<p>{{ total_price | money }} / {{ total_price | money_without_currency }}</p>" },
      { currency: "USD", total_price: 4100 },
      { strictVariables: true },
    );
    assert.equal(usd.subject, "$41.00 USD");
    assert.match(usd.html, /\$41\.00 \/ 41\.00/);

    const jpy = renderLiquidTemplate(
      { subject: "{{ total_price | money_with_currency }}", body: "<p>{{ total_price | money_without_currency }}</p>" },
      { currency: "JPY", total_price: 5000 },
      { strictVariables: true },
    );
    assert.equal(jpy.subject, "¥5,000 JPY");
    assert.match(jpy.html, /5000/);
  });

  test("hostile variable values are HTML-escaped and cannot inject header lines into the subject", () => {
    const rendered = renderLiquidTemplate(
      { subject: "Order {{ name }}\r\nBcc: attacker@evil.test", body: "<p>Hello {{ customer.first_name }}</p>" },
      { name: "#1001\nInjected", customer: { first_name: '<script>alert("xss")</script>' } },
    );
    assert.ok(!/[\r\n]/.test(rendered.subject));
    assert.match(rendered.html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
    assert.ok(!rendered.html.includes("<script>"));
  });

  test("sandbox forbids file-system tags (include, render, layout) and prototype traversal", () => {
    for (const tpl of ['{% include "/etc/passwd" %}', '{% render "secret" %}', '{% layout "base" %}']) {
      assert.throws(
        () => renderLiquidTemplate({ subject: "Hi", body: tpl }, {}),
        (err: unknown) => err instanceof TemplateRenderError && err.code === "SANDBOX_VIOLATION",
        `expected SANDBOX_VIOLATION for ${tpl}`,
      );
    }

    const proto = renderLiquidTemplate(
      { subject: "Hi", body: "<p>{{ order.constructor.name }}|{{ order.__proto__ }}</p>" },
      { order: { name: "#1001" } },
    );
    assert.equal(proto.html, "<p>|</p>");
  });

  test("sandbox enforces loop / render time / memory / output size limits", () => {
    // Huge loop hits templateLimit or renderLimit
    assert.throws(
      () => renderLiquidTemplate(
        { subject: "Loop", body: "{% for i in (1..100000) %}x{% endfor %}" },
        {},
        { limits: { templateLimit: 500, renderLimitMs: 100 } },
      ),
      (err: unknown) => err instanceof TemplateRenderError && err.code === "LIMIT_EXCEEDED",
    );

    // Exponential string blowup hits memoryLimit or maxOutputBytes
    assert.throws(
      () => renderLiquidTemplate(
        { subject: "Blowup", body: '{% assign s = "0123456789abcdef" %}{% for i in (1..25) %}{% assign s = s | append: s %}{% endfor %}{{ s }}' },
        {},
        { limits: { memoryLimit: 100_000, maxOutputBytes: 4096 } },
      ),
      (err: unknown) => err instanceof TemplateRenderError && err.code === "LIMIT_EXCEEDED",
    );

    // Output size limit directly enforced even within templateLimit
    assert.throws(
      () => renderLiquidTemplate(
        { subject: "Big", body: "{% for i in (1..50) %}{{ chunk }}{% endfor %}" },
        { chunk: "A".repeat(200) },
        { limits: { maxOutputBytes: 1024 } },
      ),
      (err: unknown) => err instanceof TemplateRenderError && err.code === "LIMIT_EXCEEDED",
    );

    // Source size limit enforced before parsing
    assert.throws(
      () => renderLiquidTemplate(
        { subject: "Big source", body: "x".repeat(2000) },
        {},
        { limits: { maxSourceBytes: 1024 } },
      ),
      (err: unknown) => err instanceof TemplateRenderError && err.code === "LIMIT_EXCEEDED",
    );
  });

  test("a migrated template up to 512 KiB renders; a bigger one is still refused, and loops and blow-ups are still stopped", () => {
    assert.equal(DEFAULT_RENDER_LIMITS.maxSourceBytes, 512 * 1024);
    assert.equal(DEFAULT_RENDER_LIMITS.maxOutputBytes, 512 * 1024);
    const limitExceeded = (err: unknown) => err instanceof TemplateRenderError && err.code === "LIMIT_EXCEEDED";

    // A 250 KiB template, shaped like a heavily customised one: mostly static markup with a few variables and a loop.
    const row = '<tr><td style="padding:4px 0;border-bottom:1px solid #eeeeee;">Care guide paragraph for a migrated template.</td></tr>\n';
    const head = "<h1>{{ shop.name }}</h1><p>Order {{ name }}</p>{% for line in line_items %}<p>{{ line.title }} x {{ line.quantity }}</p>{% endfor %}<table>";
    const body = head + row.repeat(Math.ceil((250 * 1024 - head.length) / row.length)) + "</table><p>{{ total_price | money_with_currency }}</p>";
    assert.ok(Buffer.byteLength(body) >= 250 * 1024 && Buffer.byteLength(body) < 512 * 1024);
    const ctx = sampleContextFor("order_confirmation", { name: "Big Template Co", currency: "USD" });
    for (let i = 0; i < 2; i++) {
      const big = renderLiquidTemplate({ subject: "Order {{ name }}", body }, ctx);
      assert.ok(big.html.startsWith("<h1>Big Template Co</h1><p>Order #1001</p><p>Canvas Chore Jacket x 1</p>"));
      assert.ok(big.html.endsWith("<p>$205.23 USD</p>"));
      assert.ok(Buffer.byteLength(big.html) >= 250 * 1024);
    }

    // One byte over 512 KiB is refused before parsing, for the body and for the text part.
    const over = "x".repeat(512 * 1024 + 1);
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: over }, {}), limitExceeded);
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: "ok", text: over }, {}), limitExceeded);
    assert.equal(renderLiquidTemplate({ subject: "s", body: "x".repeat(512 * 1024) }, {}).html.length, 512 * 1024);

    // The step limit still stops a huge loop at the default limits, even from a large source.
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: "{% for i in (1..1000000) %}{% for j in (1..1000) %}x{% endfor %}{% endfor %}" }, {}), limitExceeded);
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: row.repeat(1500) + "{% for i in (1..1000000) %}{{ i }}{% endfor %}" }, {}), limitExceeded);
    // Doubling a string stops at the memory limit or the output limit, never past 512 KiB of mail.
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: '{% assign s = "0123456789abcdef" %}{% for i in (1..30) %}{% assign s = s | append: s %}{% endfor %}{{ s }}' }, {}), limitExceeded);
    // Output a little over 512 KiB from a small template is refused by the output limit.
    assert.throws(() => renderLiquidTemplate({ subject: "s", body: "{% for i in (1..520) %}{{ chunk }}{% endfor %}" }, { chunk: "A".repeat(1024) }), limitExceeded);
  });

  test("money_without_trailing_zeros drops a zero fraction and keeps the currency's own digits", () => {
    const money = (value: unknown, currency: string) =>
      renderLiquidTemplate({ subject: "s", body: "{{ v | money_without_trailing_zeros }}" }, { v: value, currency }).html;
    assert.equal(money(2500, "USD"), "$25");
    assert.equal(money(2550, "USD"), "$25.50");
    assert.equal(money(2505, "USD"), "$25.05");
    assert.equal(money(250000, "USD"), "$2,500");
    assert.equal(money(2500, "JPY"), "¥2,500");
    assert.equal(money(2500, "EUR"), "€25");
    assert.equal(money(2000, "CAD"), "$20");
    assert.equal(money(-2500, "USD"), "-$25");
    assert.equal(money("not money", "USD"), "");
    // An explicit currency argument wins over the context's.
    assert.equal(renderLiquidTemplate({ subject: "s", body: "{{ 2500 | money_without_trailing_zeros: 'jpy' }}" }, { currency: "USD" }).html, "¥2,500");
  });

  test("htmlToText preserves links, row headers, lists, and entities without ReDoS on pathological input", () => {
    const html = [
      "<!doctype html><html><head><title>Hidden</title><style>.a{color:red}</style></head><body>",
      "<script>alert(1)</script>",
      "<h1>Order&nbsp;&mdash; #1001</h1>",
      "<p>Track <a href=\"https://shop.example/orders?a=1&amp;b=2\">your <strong>order</strong></a> or <a href=\"https://shop.example/help\">https://shop.example/help</a>.</p>",
      "<ul><li>Item &amp; Co</li><li>Note &minus;$5.00</li></ul>",
      "<table><tr><th scope=\"row\">Subtotal</th><td>$20.00</td></tr><tr><th scope=\"row\">Total</th><td>$15.00</td></tr></table>",
      "</body></html>",
    ].join("\n");
    assert.equal(
      htmlToText(html),
      [
        "Order — #1001",
        "",
        "Track your order: https://shop.example/orders?a=1&b=2 or https://shop.example/help.",
        "",
        "- Item & Co",
        "- Note -$5.00",
        "",
        "Subtotal: $20.00",
        "Total: $15.00",
      ].join("\n") + "\n",
    );

    // Pathological ~200 KiB repeated unclosed tags that triggered O(n^2) backtracking in regex stripping
    const payloads = [
      "<style><a ".repeat(20_000),
      '<a href="https://shop.example/x">'.repeat(6_500),
      '<table><tr><th scope="row">'.repeat(8_000),
      "<div>".repeat(20_000) + "deep" + "</div>".repeat(20_000),
    ];
    for (const payload of payloads) {
      const started = performance.now();
      const text = htmlToText(payload);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 1500, `htmlToText took ${elapsed.toFixed(1)}ms on ${payload.length}-byte pathological input`);
      assert.equal(typeof text, "string");
    }
  });
});
