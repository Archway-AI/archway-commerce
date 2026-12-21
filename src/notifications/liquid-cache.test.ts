import assert from "node:assert/strict";
import { test } from "node:test";
import { Liquid } from "liquidjs";
import { NOTIFICATION_CATALOGUE } from "./catalogue.ts";
import { renderLiquidTemplate as render, TemplateRenderError } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";

function fails(code: TemplateRenderError["code"]) {
  return (error: unknown) => error instanceof TemplateRenderError && error.code === code;
}

function freezeTree(value: unknown, seen = new WeakSet<object>()) {
  if (!value || typeof value !== "object" || value instanceof Liquid || seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  for (const child of Object.values(value)) freezeTree(child, seen);
}

test("frozen ASTs match cold renders across shops, orders, currencies and strict errors", async (t) => {
  const spec = NOTIFICATION_CATALOGUE.order_confirmation;
  const templates = [
    { subject: spec.defaultSubject, body: spec.defaultBody, text: spec.defaultText },
    {
      subject: "{{ shop.name }} {{ name }}",
      body: "{% capture label %}{{ shop.name }}{% endcapture %}{{ label }} " +
        "{% for item in line_items %}{% cycle 'a', 'b' %}{{ item.title }}{% endfor %} {{ total_price | money_with_currency }}",
      text: "{{ shop.name }} {{ name }} {{ total_price | money_without_currency }}",
    },
  ];
  const contexts = ["USD", "JPY"].map((currency, i) => ({
    ...sampleContextFor("order_confirmation", { name: `Shop <${i}>`, currency }),
    name: `#${9000 + i}`,
    total_price: 1234 + i,
  }));
  const parse = Liquid.prototype.parse;
  const spy = t.mock.method(Liquid.prototype, "parse", function (this: Liquid, source: string) {
    const ast = parse.call(this, source);
    freezeTree(ast);
    return ast;
  });
  for (const template of templates) {
    const expected = await Promise.all(contexts.map(async (ctx, i) => {
      const cold: typeof import("./liquid.ts") = await import(`./liquid.ts?cold=${i}`);
      return cold.renderLiquidTemplate(template, ctx, { strictVariables: true });
    }));
    assert.notDeepEqual(expected[0], expected[1]);
    const warm = (i: number) => render(template, contexts[i], { strictVariables: true });
    assert.deepEqual(warm(0), expected[0]);
    const count = spy.mock.callCount();
    assert.throws(() => render(template, { name: "#bad", shop: { name: "Bad" } }, { strictVariables: true }), fails("RENDER_ERROR"));
    for (const i of [1, 0, 1]) assert.deepEqual(warm(i), expected[i]);
    assert.equal(spy.mock.callCount(), count);
  }
});

test("only four engines serve all modes, and omitted text needs no third render", (t) => {
  const spy = t.mock.method(Liquid.prototype, "renderSync");
  for (const strictVariables of [false, true]) {
    for (const suffix of ["one", "two"]) {
      const template = { subject: suffix, body: suffix };
      render(template, {}, { strictVariables });
      render({ ...template, text: suffix }, {}, { strictVariables, limits: { maxSourceBytes: 128 } });
    }
  }
  const engines = spy.mock.calls.map(call => call.this);
  assert.equal(engines.length, 20);
  assert.equal(new Set(engines).size, 4);
  assert.equal(engines[0], engines[4]);
});

test("strictness and escaping are isolated even for identical source strings", () => {
  for (const strictFirst of [true, false]) {
    const source = `${strictFirst}{{ missing }}{{ value }}`;
    const template = { subject: source, body: source, text: source };
    for (const strictVariables of [strictFirst, !strictFirst, strictFirst]) {
      const run = () => render(template, { value: "<" }, { strictVariables });
      if (strictVariables) assert.throws(run, fails("RENDER_ERROR"));
      else assert.deepEqual(run(), { subject: strictFirst + "<", html: strictFirst + "&lt;", text: strictFirst + "<" });
    }
  }
});

test("custom limits and failures leave subsequent warm renders intact", () => {
  const template = { subject: "Hi", body: "{% for i in (1..3) %}é{% endfor %}", text: "plain" };
  const good = () => assert.deepEqual(render(template, {}), { subject: "Hi", html: "ééé", text: "plain" });
  good();
  for (const limits of [
    { maxSourceBytes: 3 }, { templateLimit: 2 }, { maxOutputBytes: 5 },
    { maxSubjectBytes: 1 }, { renderLimitMs: -1 }, { memoryLimit: 1 },
  ]) {
    assert.throws(() => render(template, {}, { limits }), fails("LIMIT_EXCEEDED"));
    good();
  }
  const unicode = { subject: "s", body: "éé" };
  assert.equal(render(unicode, {}).html, "éé");
  assert.throws(() => render(unicode, {}, { limits: { maxSourceBytes: 3 } }), fails("LIMIT_EXCEEDED"));
  for (const tag of ["include", "render", "layout"]) {
    assert.throws(() => render({ ...template, body: `{% ${tag} "x" %}` }, {}), fails("SANDBOX_VIOLATION"));
    good();
  }
  for (const body of ["{% if x %}", "{{ x | unknown_filter }}"]) {
    assert.throws(() => render({ ...template, body }, {}), fails("SYNTAX_ERROR"));
    good();
  }
});

test("nested renders restore the outer budget even on failure", () => {
  const ctx = {
    get value() {
      assert.throws(() => render({ subject: "n", body: "nested" }, {}, { limits: { maxOutputBytes: 2 } }), fails("LIMIT_EXCEEDED"));
      return "b";
    },
  };
  const template = { subject: "s", body: "a{{ value }}c" };
  assert.equal(render(template, ctx, { limits: { maxOutputBytes: 3 } }).html, "abc");
  assert.throws(() => render(template, ctx, { limits: { maxOutputBytes: 2 } }), fails("LIMIT_EXCEEDED"));
});

test("LRU keeps 256 entries total, refreshes hits and bypasses oversized sources", (t) => {
  const spy = t.mock.method(Liquid.prototype, "parse");
  const run = (i: number) => render({ subject: "lru", body: `entry ${i}` }, {});
  for (let i = 0; i < 255; i++) run(i);
  spy.mock.resetCalls();
  run(0);
  assert.equal(spy.mock.callCount(), 0);
  run(255);
  run(0);
  run(1);
  assert.deepEqual(spy.mock.calls.map(c => c.arguments[0]), ["entry 255", "entry 1"]);
  const body = "x".repeat(65537);
  const large = () => render({ subject: "lru", body }, {}, { limits: { maxSourceBytes: 65537 } });
  spy.mock.resetCalls();
  for (let i = 0; i < 2; i++) assert.equal(large().html, body);
  assert.equal(spy.mock.callCount(), 2);
  // Above the cache's 64 KiB and within the default 512 KiB: rendered, parsed each time, never cached.
  spy.mock.resetCalls();
  for (let i = 0; i < 2; i++) assert.equal(render({ subject: "lru", body }, {}).html, body);
  assert.equal(spy.mock.callCount(), 2);
  assert.throws(() => render({ subject: "lru", body: "x".repeat(512 * 1024 + 1) }, {}), fails("LIMIT_EXCEEDED"));
});

test("dense bodies render without displacing the oldest hot body", (t) => {
  const run = (body: string) => render({ subject: "dense", body }, { a: "x" });
  for (let i = 0; i < 255; i++) run(`hot ${i}`);
  const spy = t.mock.method(Liquid.prototype, "parse");
  const dense = "{{a}}".repeat(10_000);
  const nested = "{% if a %}ok{% else %}{% capture v %}" + "{{a}}".repeat(1_500) + "{% endcapture %}{% endif %}";
  for (let i = 0; i < 2; i++) {
    assert.equal(run(dense).html, "x".repeat(10_000));
    assert.equal(run(nested).html, "ok");
  }
  run("hot 0");
  assert.deepEqual(spy.mock.calls.map(c => c.arguments[0].length), [dense.length, nested.length, dense.length, nested.length]);
});

test("churn retains exactly the newest 2 MiB or 40,000 nodes", (t) => {
  const spy = t.mock.method(Liquid.prototype, "parse");
  // Empty subject costs zero bytes and nodes. Each body fills one equal share of its budget.
  for (const { capacity, body } of [
    { capacity: 32, body: (i: number) => String(i).padStart(4, "0") + "é".repeat(32_766) },
    { capacity: 40, body: (i: number) => `${i}{% if missing %}` + "{{a}}".repeat(998) + "{% endif %}" },
  ]) {
    const run = (i: number) => render({ subject: "", body: body(i) }, {});
    for (let i = 0; i < 3 * capacity; i++) run(i);
    spy.mock.resetCalls();
    for (let i = 2 * capacity; i < 3 * capacity; i++) run(i);
    assert.equal(spy.mock.callCount(), 0);
    run(2 * capacity - 1);
    assert.equal(spy.mock.callCount(), 1);
  }
});

test("uncached previews reuse engines without reading, inserting or evicting ASTs", (t) => {
  const run = (body: string, cache = true) => render({ subject: "preview", body }, { a: "<" }, { cache });
  const hot = "published {{a}}";
  const expected = run(hot);
  for (let i = 0; i < 254; i++) run(`published ${i}`);
  const spy = t.mock.method(Liquid.prototype, "parse");
  assert.deepEqual(run(hot, false), expected);
  run("draft", false);
  run(hot);
  run("draft");
  assert.deepEqual(spy.mock.calls.map(c => c.arguments[0]), ["preview", hot, "preview", "draft", "draft"]);
  assert.equal(spy.mock.calls[3].this, spy.mock.calls[4].this);
});

test("warm engines block inherited constructor and prototype access", () => {
  const template = { subject: "{{ x.constructor }}", body: "{{ x.__proto__ }}" };
  for (const x of [{}, { name: "shop" }]) {
    assert.deepEqual(render(template, { x }), { subject: "", html: "", text: "\n" });
  }
});
