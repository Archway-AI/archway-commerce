import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { GraphQLError, Kind } from "graphql";
import {
  createErrorAlertDispatcher,
  describeOpsAlertEnvWarning,
  escapeSlackMrkdwn,
  formatOpsAlertText,
  normalizeAlertPath,
  resolveOpsAlertTarget,
  sendOpsAlert,
  setOpsAlertSender,
} from "./alerts.ts";
import { onServerError, safeGraphqlResult } from "./http.ts";
import { setLogSink } from "./log.ts";

describe("resolveOpsAlertTarget", () => {
  test("accepts public HTTPS webhook URLs and rejects http, loopback, private, IPv6, decimal IPs, and credentials", () => {
    assert.equal(resolveOpsAlertTarget({}), null);
    assert.deepEqual(
      resolveOpsAlertTarget({ ARCHWAY_OPS_ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T0/B0/XX" }),
      { kind: "webhook", url: "https://hooks.slack.com/services/T0/B0/XX" },
    );
    for (const bad of [
      "http://hooks.slack.com/services/T0/B0/XX",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://2130706433/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/hook",
      "https://localhost/hook",
      "https://user:pass@hooks.slack.com/services/T0/B0/XX",
      "not-a-url",
    ]) {
      assert.equal(resolveOpsAlertTarget({ ARCHWAY_OPS_ALERT_WEBHOOK_URL: bad }), null, bad);
    }
  });

  test("fails closed when an invalid webhook URL is set even if valid Slack credentials exist", () => {
    const env = {
      ARCHWAY_OPS_ALERT_WEBHOOK_URL: "http://127.0.0.1/hook",
      ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-valid-token",
      ARCHWAY_OPS_SLACK_CHANNEL: "#commerce-alerts",
    };
    assert.equal(resolveOpsAlertTarget(env), null);
    const warning = describeOpsAlertEnvWarning(env);
    assert.ok(warning && warning.includes("ARCHWAY_OPS_ALERT_WEBHOOK_URL"));
    assert.ok(!warning.includes("127.0.0.1") && !warning.includes("xoxb-valid-token"));
  });

  test("falls back to Slack Bot API only when both token and channel are valid and warns on partial config", () => {
    assert.equal(resolveOpsAlertTarget({ ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-test" }), null);
    assert.match(describeOpsAlertEnvWarning({ ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-test" }) ?? "", /ARCHWAY_OPS_SLACK_CHANNEL/);
    assert.equal(resolveOpsAlertTarget({ ARCHWAY_OPS_SLACK_CHANNEL: "C012345" }), null);
    assert.match(describeOpsAlertEnvWarning({ ARCHWAY_OPS_SLACK_CHANNEL: "C012345" }) ?? "", /ARCHWAY_OPS_SLACK_BOT_TOKEN/);
    assert.equal(resolveOpsAlertTarget({ ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-test", ARCHWAY_OPS_SLACK_CHANNEL: "bad channel\n" }), null);
    assert.equal(describeOpsAlertEnvWarning({}), undefined);
    const valid = { ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-test", ARCHWAY_OPS_SLACK_CHANNEL: "#commerce-alerts" };
    assert.deepEqual(resolveOpsAlertTarget(valid), { kind: "slack", token: "xoxb-test", channel: "#commerce-alerts" });
    assert.equal(describeOpsAlertEnvWarning(valid), undefined);
  });
});

describe("normalizeAlertPath and formatOpsAlertText", () => {
  test("collapses checkout handles, download grants, UUIDs, numeric IDs, and long tokens", () => {
    assert.equal(normalizeAlertPath("/checkouts/cn/secret-handle-123/confirm"), "/checkouts/cn/:token/confirm");
    assert.equal(normalizeAlertPath("/downloads/01950000-0000-7000-8000-000000000001/grant-secret-token"), "/downloads/:org/:grant");
    assert.equal(normalizeAlertPath("/admin/v1/orgs/01950000-0000-7000-8000-000000000001/orders/12345"), "/admin/v1/orgs/:uuid/orders/:id");
    assert.equal(normalizeAlertPath("/checkouts/abc123/recover"), "/checkouts/:id/recover");
    assert.equal(normalizeAlertPath("/x/abcdefghijklmnopqrstuvwxyz012345?secret=1"), "/x/:token");
  });

  test("redacts secrets/emails and escapes Slack mrkdwn control sequences", () => {
    assert.equal(escapeSlackMrkdwn("<!channel> <https://evil|Reset> & more"), "&lt;!channel&gt; &lt;https://evil|Reset&gt; &amp; more");
    const text = formatOpsAlertText(
      {
        source: "engine",
        severity: "error",
        title: "http.error on POST /checkout",
        requestId: "req-123",
        lines: [
          "TypeError: <!channel> <https://evil|Click> failed for buyer@example.com with Bearer super-secret-tok and sk_live_abc123 params: ['secret']",
          ...Array.from({ length: 15 }, (_, i) => `line-${i}`),
        ],
      },
      "commerce-prod",
    );
    assert.match(text, /\[ERROR\] commerce-prod/);
    assert.match(text, /req-123/);
    assert.ok(!text.includes("<!channel>"));
    assert.ok(!text.includes("<https://evil|Click>"));
    assert.ok(text.includes("&lt;!channel&gt;"));
    assert.ok(!text.includes("buyer@example.com"));
    assert.ok(!text.includes("super-secret-tok"));
    assert.ok(!text.includes("sk_live_abc123"));
    assert.ok(!text.includes("['secret']"));
    assert.ok(!text.includes("line-14"), "truncates excess lines");
    assert.ok(text.length <= 2000);
  });
});

describe("sendOpsAlert", () => {
  test("posts cleaned JSON to webhook with redirect manual and timeout signal", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const ok = await sendOpsAlert(
      { source: "health-poll", severity: "critical", title: "Health breach", lines: ["staleProviderEvents is 1 (limit 0)"] },
      { ARCHWAY_OPS_ALERT_WEBHOOK_URL: "https://hooks.example.com/services/abc" },
      {
        label: "prod",
        fetchImpl: async (input, init) => {
          seenUrl = String(input);
          seenInit = init;
          return new Response("ok", { status: 200 });
        },
      },
    );
    assert.equal(ok, true);
    assert.equal(seenUrl, "https://hooks.example.com/services/abc");
    assert.equal(seenInit?.method, "POST");
    assert.equal(seenInit?.redirect, "manual");
    assert.ok(seenInit?.signal instanceof AbortSignal);
    const body = JSON.parse(String(seenInit?.body)) as { text: string; lines: string[]; severity: string };
    assert.equal(body.severity, "critical");
    assert.deepEqual(body.lines, ["staleProviderEvents is 1 (limit 0)"]);
    assert.match(body.text, /prod/);
  });

  test("posts to Slack chat.postMessage, logs warning without leaking token on failure, and fails open", async () => {
    const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const warnings: string[] = [];
    const restoreLog = setLogSink((line, level) => { if (level === "warn") warnings.push(line); });
    const env = { ARCHWAY_OPS_SLACK_BOT_TOKEN: "xoxb-secret-token", ARCHWAY_OPS_SLACK_CHANNEL: "C0ALERTS" };
    try {
      const sent = await sendOpsAlert(
        { source: "prod-health", severity: "error", title: "Uptime failed", lines: ["API /health answered HTTP 503"] },
        env,
        {
          fetchImpl: async (input, init) => {
            const headers = new Headers(init?.headers);
            calls.push({ url: String(input), auth: headers.get("authorization"), body: JSON.parse(String(init?.body)) });
            return Response.json({ ok: true, ts: "1.2" });
          },
        },
      );
      assert.equal(sent, true);
      assert.equal(calls[0]?.url, "https://slack.com/api/chat.postMessage");
      assert.equal(calls[0]?.auth, "Bearer xoxb-secret-token");
      assert.equal(calls[0]?.body.channel, "C0ALERTS");

      const slackErr = await sendOpsAlert(
        { source: "prod-health", severity: "error", title: "Uptime failed", lines: ["bad"] },
        env,
        { fetchImpl: async () => Response.json({ ok: false, error: "channel_not_found" }) },
      );
      assert.equal(slackErr, false);

      const netErr = await sendOpsAlert(
        { source: "prod-health", severity: "error", title: "Uptime failed", lines: ["bad"] },
        env,
        { fetchImpl: async () => { throw new Error("network down"); } },
      );
      assert.equal(netErr, false);
      assert.equal(warnings.length, 2);
      for (const w of warnings) {
        assert.match(w, /ops\.alert\.send_failed/);
        assert.ok(!w.includes("xoxb-secret-token"));
      }
    } finally {
      restoreLog();
    }
  });
});

describe("createErrorAlertDispatcher and HTTP/GraphQL integration", () => {
  test("deduplicates by signature, enforces global rate limit and in-flight cap, and reports suppressed count", async () => {
    let clock = 1_000_000;
    const sent: { title: string; lines: readonly string[] }[] = [];
    const pendingResolvers: Array<() => void> = [];
    const dispatcher = createErrorAlertDispatcher({
      cooldownMs: 300_000,
      maxEntries: 64,
      maxPerMinute: 3,
      maxInFlight: 2,
      now: () => clock,
      send: (alert) => new Promise<boolean>((resolve) => {
        sent.push({ title: alert.title, lines: alert.lines });
        pendingResolvers.push(() => resolve(true));
      }),
    });

    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/a", requestId: "r1", error: new TypeError("secret msg") }), true);
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/a", requestId: "r2", error: new TypeError("secret msg 2") }), false);
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/b", requestId: "r3", error: new Error("b") }), true);
    // 2 already in flight -> /c is suppressed by in-flight cap.
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/c", requestId: "r4", error: new Error("c") }), false);

    // Flush the two in-flight sends so microtasks settle.
    while (pendingResolvers.length) pendingResolvers.shift()!();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // Slot freed: 3rd alert in this minute succeeds and includes the 1 suppressed count.
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/c", requestId: "r5", error: new Error("c") }), true);
    // 4th alert in the same minute hits maxPerMinute=3.
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/d", requestId: "r6", error: new Error("d") }), false);

    while (pendingResolvers.length) pendingResolvers.shift()!();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(sent.length, 3);
    assert.ok(sent[2]!.lines.some((l) => l.includes("1 alert(s) suppressed")));

    // Next minute window opens -> /d succeeds and reports 1 suppressed.
    clock += 60_001;
    assert.equal(dispatcher.report({ event: "http.error", method: "GET", routeTemplate: "/d", requestId: "r7", error: new Error("d") }), true);
    while (pendingResolvers.length) pendingResolvers.shift()!();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 4);
    assert.ok(sent[3]!.lines.some((l) => l.includes("1 alert(s) suppressed")));
  });

  test("never leaks raw error messages or concrete capability tokens, and collapses 300 GraphQL indexed/aliased errors into 1 alert", async () => {
    const alerts: { title: string; lines: readonly string[]; requestId?: string }[] = [];
    const restoreLog = setLogSink(() => {});
    const restoreSender = setOpsAlertSender(async (alert) => {
      alerts.push({ title: alert.title, lines: alert.lines, requestId: alert.requestId });
      return true;
    });
    try {
      const app = new Hono();
      app.onError(onServerError);
      app.get("/bad", () => { throw new HTTPException(400, { message: "bad input" }); });
      app.post("/checkouts/cn/:token/confirm", () => {
        const err = Object.assign(new Error('invalid input syntax for type uuid: "Jane Doe 123 Main St"'), { code: "22P02" });
        throw err;
      });

      assert.equal((await app.request("/bad")).status, 400);
      assert.equal(alerts.length, 0, "4xx client errors must not trigger ops alerts");

      const res1 = await app.request("/checkouts/cn/secret-handle-aaa/confirm", {
        method: "POST",
        headers: { "x-request-id": "req-boom-1" },
      });
      const res2 = await app.request("/checkouts/cn/secret-handle-bbb/confirm", {
        method: "POST",
        headers: { "x-request-id": "req-boom-2" },
      });
      assert.equal(res1.status, 500);
      assert.equal(res2.status, 500);
      await new Promise((r) => setImmediate(r));

      assert.equal(alerts.length, 1, "different checkout tokens collapse to one route-template alert");
      assert.equal(alerts[0]?.requestId, "req-boom-1");
      assert.equal(alerts[0]?.title, "http.error on POST /checkouts/cn/:token/confirm");
      const payload = `${alerts[0]!.title}\n${alerts[0]!.lines.join("\n")}`;
      assert.ok(!payload.includes("secret-handle"), "checkout handle token must never leave server");
      assert.ok(!payload.includes("Jane Doe"), "raw error message must never leave server");
      assert.ok(payload.includes("22P02"), "safe SQLSTATE code is kept");

      // 300 indexed GraphQL errors + rotating client aliases on the same schema field -> 1 alert!
      const fieldNode = { kind: Kind.FIELD, name: { kind: Kind.NAME, value: "cart" } } as const;
      const gqlErrors = Array.from({ length: 300 }, (_, i) =>
        new GraphQLError("internal fail", {
          nodes: [{ ...fieldNode, alias: { kind: Kind.NAME, value: `a${i}` } }],
          path: [`a${i}`, "lines", i, "merchandise"],
          originalError: new RangeError(`overflow for customer-${i}@example.com`),
        }),
      );
      safeGraphqlResult({ errors: gqlErrors });
      await new Promise((r) => setImmediate(r));

      assert.equal(alerts.length, 2, "300 indexed/aliased GraphQL errors must produce at most one alert");
      assert.equal(alerts[1]?.title, "graphql.error on cart");
      assert.ok(!alerts[1]!.lines.join("\n").includes("customer-0"));
    } finally {
      restoreSender();
      restoreLog();
    }
  });

  test("keeps top-level imports zero-dependency so standalone CI health pollers run without pnpm install", () => {
    const src = readFileSync(new URL("./alerts.ts", import.meta.url), "utf8");
    const staticImports = [...src.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gm)].map((m) => m[1]!);
    const bareSpecifiers = staticImports.filter((spec) => !spec.startsWith(".") && !spec.startsWith("node:"));
    assert.deepEqual(bareSpecifiers, []);
  });
});
