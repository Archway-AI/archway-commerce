// Unit tests for the sandboxed Liquid notification engine and every default template in the catalogue.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NOTIFICATION_CATALOGUE, NOTIFICATION_HANDLES } from "./catalogue.ts";
import { renderLiquidTemplate, TemplateRenderError } from "./liquid.ts";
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
});
