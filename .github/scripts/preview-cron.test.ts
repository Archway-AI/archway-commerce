// The preview scheduler script against a local stand-in for the API: what it sends, and when it exits non-zero.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";

const SCRIPT = new URL("./preview-cron.sh", import.meta.url).pathname;
const CRON = "cron-secret-value-1234";
const BYPASS = "bypass-secret-value-5678";
const CLEAN = { released: 0, closed: 0, paid: [], unresolved: 0 };
const REPLAY = { processed: 0, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 };

type Reply = { status?: number; body?: string; location?: string };
let server: Server;
const preview = "https://preview.example.com";
let origin: string;
let transportDir: string;
let curlCalls: string;
let replies: Record<string, Reply>;
let seen: { path: string; headers: IncomingHttpHeaders }[];

before(async () => {
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", headers: req.headers });
    const reply = replies[req.url ?? ""] ?? { status: 404, body: "{}" };
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.location ? { location: reply.location } : {}) }).end(reply.body ?? "{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  transportDir = mkdtempSync(join(tmpdir(), "preview-transport-"));
  curlCalls = join(transportDir, "calls");
  const realCurl = execFileSync("sh", ["-c", "command -v curl"]).toString().trim();
  // Exercise the production origin check, then send only its requests to the local server.
  writeFileSync(join(transportDir, "curl"), `#!/bin/bash
echo invoked >> "${curlCalls}"
url="\${!#}"
case "$url" in
  "${preview}/internal/"*) exec "${realCurl}" "\${@:1:$#-1}" --proto '=http' "${origin}/\${url#*://*/}" ;;
  *) exit 3 ;;
esac
`, { mode: 0o700 });
});
after(() => { server.close(); rmSync(transportDir, { recursive: true, force: true }); });

function run(env: Record<string, string>) {
  return new Promise<{ code: number; out: string }>((done) => {
    const child = execFile("bash", [SCRIPT], { env: { ...env, PATH: env.PATH ?? `${transportDir}:${process.env.PATH}` } }, (error, stdout, stderr) => {
      done({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, out: stdout + stderr });
    });
    child.stdin?.end();
  });
}

const good = (): Record<string, Reply> => ({
  "/internal/cron/replay-stripe-events": { body: JSON.stringify(REPLAY) },
  "/internal/cron/sync-tracking": { body: '{"failed":0,"recorded":2}' },
  "/internal/cron/sweep-checkouts": { body: JSON.stringify(CLEAN) },
  "/internal/cron/sweep-tax": { body: '{"sales":0,"refunds":0,"failed":0}' },
  "/internal/cron/reconcile-stripe": { body: '{"shops":1,"skipped":0,"differences":0,"failed":0}' },
  "/internal/cron/publish-scheduled": { body: '{"announced":0,"failed":0}' },
  "/internal/cron/store-backups": { body: '{"made":0,"failed":0,"pruned":0,"deferred":0}' },
  "/internal/cron/bulk-operations": { body: '{"processed":0,"completed":0,"canceled":0,"failed":0}' },
  "/internal/outbox/deliver": { body: '{"claimed":0,"delivered":0,"failed":0}' },
  "/internal/email/deliver": { body: '{"claimed":0,"sent":0,"skipped":0,"failed":0}' },
  "/internal/serverevents/dispatch": { body: '{"configured":0,"examined":0,"sent":0,"skipped":0,"failed":0}' },
  "/internal/cron/deliver-modules": { body: '{"examined":0,"delivered":0,"refused":0,"failed":0}' },
  "/internal/webhooks/deliver": { body: '{"fannedOut":0,"claimed":0,"delivered":0,"failed":0,"gone":0,"removed":0}' },
  "/internal/markets/refresh-rates": { body: '{"stored":0,"failed":0}' },
  "/internal/abandoned/queue": { body: '{"enabled":false,"found":0,"queued":0}' },
  "/internal/markets/refresh-rates": { body: '{"enabled":false,"shops":0,"stored":0,"held":0,"failed":0,"denied":0,"waiting":0}' },
  "/internal/governance/deliver-outcomes": { body: '{"enabled":false,"claimed":0,"delivered":0,"retrying":0,"refused":0}' },
});
/** Every route the script calls, in its order (and every cron route of vercel.json: src/ops/cron-coverage.test.ts holds the two together). */
const ROUTES = ["/internal/cron/replay-stripe-events", "/internal/cron/sync-tracking", "/internal/cron/sweep-checkouts", "/internal/cron/sweep-tax", "/internal/cron/reconcile-stripe", "/internal/cron/publish-scheduled", "/internal/cron/store-backups", "/internal/cron/bulk-operations", "/internal/outbox/deliver", "/internal/email/deliver", "/internal/serverevents/dispatch", "/internal/cron/deliver-modules", "/internal/webhooks/deliver", "/internal/abandoned/queue", "/internal/markets/refresh-rates", "/internal/governance/deliver-outcomes"];
const env = (extra: Record<string, string> = {}) => ({ PREVIEW_API_URL: preview, CRON_SECRET: CRON, VERCEL_AUTOMATION_BYPASS_SECRET_API: BYPASS, ...extra });

describe("preview-cron.sh", () => {
  test("calls every cron route with both headers, prints no secret, and exits 0 on a clean sweep", async () => {
    replies = good(); seen = [];
    const { code, out } = await run(env());
    assert.equal(code, 0, out);
    assert.deepEqual(seen.map((s) => s.path), ROUTES);
    for (const s of seen) {
      assert.equal(s.headers.authorization, `Bearer ${CRON}`);
      assert.equal(s.headers["x-vercel-protection-bypass"], BYPASS);
    }
    assert.ok(!out.includes(CRON) && !out.includes(BYPASS));
  });

  test("a trailing slash on the origin does not matter", async () => {
    replies = good(); seen = [];
    assert.equal((await run(env({ PREVIEW_API_URL: `${preview}/` }))).code, 0);
  });

  test("fails on failed or dead-lettered Stripe receipts or missing replay counts and still calls the other routes", async () => {
    const path = "/internal/cron/replay-stripe-events";
    const clean = { status: 200, result: REPLAY };
    for (const result of [{ ...REPLAY, failed: 1 }, { ...REPLAY, deadLettered: 1 }, { failed: 0 }, { deadLettered: 0 }]) {
      for (const response of [result, { shops: [clean, { status: 200, result }] }]) {
        const body = JSON.stringify(response);
        replies = { ...good(), [path]: { body } }; seen = [];
        assert.equal((await run(env())).code, 1, body);
        assert.equal(seen.length, ROUTES.length);
      }
    }
    replies = { ...good(), [path]: { body: JSON.stringify({ shops: [clean] }) } };
    assert.equal((await run(env())).code, 0);
  });

  test("reports failed tracking and malformed counts while continuing the schedule", async () => {
    for (const body of ['{"failed":1,"recorded":0}', '{"shops":[{"result":{"failed":1,"recorded":0}}]}', '{}']) {
      replies = { ...good(), "/internal/cron/sync-tracking": { body } }; seen = [];
      assert.equal((await run(env())).code, 1);
      assert.equal(seen.length, ROUTES.length);
    }
  });

  test("fails when the sweep lists a paid checkout, and still calls the other routes", async () => {
    replies = { ...good(), "/internal/cron/sweep-checkouts": { body: JSON.stringify({ ...CLEAN, paid: ["cs_test_1"] }) } }; seen = [];
    assert.equal((await run(env())).code, 1);
    assert.equal(seen.length, ROUTES.length);
  });

  test("fails when the tax sweep could not catch up a sale or refund, and fails closed on an answer without the count", async () => {
    replies = { ...good(), "/internal/cron/sweep-tax": { body: '{"sales":1,"refunds":0,"failed":1}' } };
    assert.equal((await run(env())).code, 1);
    replies = { ...good(), "/internal/cron/sweep-tax": { body: "{}" } };
    assert.equal((await run(env())).code, 1);
  });

  test("fails when the Stripe reconcile found a difference or could not compare a shop, and fails closed on an answer without the counts", async () => {
    for (const body of ['{"shops":1,"skipped":0,"differences":2,"failed":0}', '{"shops":0,"skipped":0,"differences":0,"failed":1}', "{}"]) {
      replies = { ...good(), "/internal/cron/reconcile-stripe": { body } }; seen = [];
      const { code, out } = await run(env());
      assert.equal(code, 1, body);
      assert.equal(seen.length, ROUTES.length, "the other routes are still called");
      assert.ok(!out.includes(CRON) && !out.includes(BYPASS));
    }
    replies = { ...good(), "/internal/cron/reconcile-stripe": { body: '{"shops":0,"skipped":1,"differences":0,"failed":0}' } };
    assert.equal((await run(env())).code, 0, "a shop compared recently and clean is a pass");
  });

  test("fails when scheduled publishing could not announce an item, and fails closed on an answer without the counts", async () => {
    for (const body of ['{"announced":1,"failed":1}', "{}"]) {
      replies = { ...good(), "/internal/cron/publish-scheduled": { body } }; seen = [];
      assert.equal((await run(env())).code, 1, body);
      assert.equal(seen.length, ROUTES.length);
    }
    replies = { ...good(), "/internal/cron/publish-scheduled": { body: '{"announced":3,"failed":0}' } };
    assert.equal((await run(env())).code, 0);
  });

  test("fails when scheduled store backups could not make a snapshot, and fails closed on an answer without the counts", async () => {
    for (const body of ['{"made":0,"failed":1,"pruned":0,"deferred":0}', "{}"]) {
      replies = { ...good(), "/internal/cron/store-backups": { body } }; seen = [];
      assert.equal((await run(env())).code, 1, body);
      assert.equal(seen.length, ROUTES.length);
    }
    replies = { ...good(), "/internal/cron/store-backups": { body: '{"made":2,"failed":0,"pruned":1,"deferred":0}' } };
    assert.equal((await run(env())).code, 0);
  });

  test("the bulk operation worker fails closed on an answer without its counts, and an operation that ended failed is not the route's failure", async () => {
    for (const reply of [{ body: "{}" }, { body: '{"processed":"1","failed":0}' }, { status: 500, body: "{}" }]) {
      replies = { ...good(), "/internal/cron/bulk-operations": reply }; seen = [];
      assert.equal((await run(env())).code, 1, reply.body);
      assert.equal(seen.length, ROUTES.length);
    }
    replies = { ...good(), "/internal/cron/bulk-operations": { body: '{"processed":2,"completed":1,"canceled":0,"failed":1}' } };
    assert.equal((await run(env())).code, 0);
  });
  test("fails when the sweep leaves a checkout unresolved", async () => {
    replies = { ...good(), "/internal/cron/sweep-checkouts": { body: JSON.stringify({ ...CLEAN, unresolved: 2 }) } };
    assert.equal((await run(env())).code, 1);
  });

  test("fails closed on a sweep answer without the expected fields", async () => {
    replies = { ...good(), "/internal/cron/sweep-checkouts": { body: "{}" } };
    assert.equal((await run(env())).code, 1);
    replies = { ...good(), "/internal/cron/sweep-checkouts": { body: "<html>sign in</html>" } };
    assert.equal((await run(env())).code, 1);
  });

  test("the exchange-rate refresh fails the run when it reports a failed shop or answers in another shape", async () => {
    for (const body of ['{"enabled":true,"stored":1,"failed":1}', "{}", "<html>sign in</html>"]) {
      replies = { ...good(), "/internal/markets/refresh-rates": { body } }; seen = [];
      assert.equal((await run(env())).code, 1, body);
      assert.equal(seen.length, ROUTES.length);
    }
  });

  test("fails when any call is not 2xx, whichever route it is", async () => {
    for (const path of ROUTES.filter((r) => r !== "/internal/webhooks/deliver")) {
      replies = { ...good(), [path]: { status: 503, body: '{"error":"x"}' } }; seen = [];
      assert.equal((await run(env())).code, 1, path);
      assert.equal(seen.length, ROUTES.length, `${path}: the other routes are still called`);
    }
  });

  test("a 503 from the webhook route (no ARCHWAY_WEBHOOK_KEY on the preview) is a warning; any other failure of it fails the run", async () => {
    replies = { ...good(), "/internal/webhooks/deliver": { status: 503, body: '{"error":"Set ARCHWAY_WEBHOOK_KEY"}' } }; seen = [];
    const warned = await run(env());
    assert.equal(warned.code, 0, warned.out);
    assert.match(warned.out, /warning::.*ARCHWAY_WEBHOOK_KEY/);
    assert.equal(seen.length, ROUTES.length);
    for (const reply of [{ status: 500, body: "{}" }, { body: '{"claimed":1,"delivered":0,"failed":1}' }, { body: "{}" }]) {
      replies = { ...good(), "/internal/webhooks/deliver": reply };
      assert.equal((await run(env())).code, 1, JSON.stringify(reply));
    }
  });

  test("fails without a secret or a name for the origin, and sends nothing", async () => {
    replies = good(); seen = [];
    for (const name of ["PREVIEW_API_URL", "CRON_SECRET", "VERCEL_AUTOMATION_BYPASS_SECRET_API"]) {
      assert.equal((await run(env({ [name]: "" }))).code, 1, name);
    }
    assert.equal(seen.length, 0);
  });

  test("refuses an origin that is not https, so no secret goes in clear text", async () => {
    replies = good(); seen = [];
    assert.equal((await run(env({ PREVIEW_API_URL: "http://example.com" }))).code, 1);
    assert.equal(seen.length, 0);
  });

  test("prints only the route, the status and counts: never a session id, never a response body", async () => {
    const SESSION = "cs_test_a1B2c3D4e5F6g7H8";
    replies = { ...good(), "/internal/cron/sweep-checkouts": { body: JSON.stringify({ ...CLEAN, paid: [SESSION, `${SESSION}_2`], released: 3 }) } };
    const { code, out } = await run(env());
    assert.equal(code, 1, "a paid checkout without an order still fails the run");
    assert.ok(!out.includes("cs_test"), out);
    assert.match(out, /\/internal\/cron\/sweep-checkouts -> 200/);
    assert.match(out, /paid=2/);
    assert.match(out, /released=3/);
    for (const path of ["/internal/outbox/deliver", "/internal/email/deliver", "/internal/cron/sweep-checkouts", "/internal/serverevents/dispatch", "/internal/abandoned/queue"]) {
      replies = { ...good(), [path]: { status: 500, body: JSON.stringify({ error: `boom for ${SESSION}`, token: "tok_abc" }) } };
      const failed = await run(env());
      assert.equal(failed.code, 1);
      assert.ok(!failed.out.includes(SESSION) && !failed.out.includes("tok_abc") && !failed.out.includes("boom"), `${path}: ${failed.out}`);
      assert.match(failed.out, new RegExp(`${path} -> 500`));
    }
    replies = { ...good(), "/internal/outbox/deliver": { body: `<html>${SESSION}</html>` } };
    const html = await run(env());
    assert.equal(html.code, 1, "an answer that is not the expected JSON fails closed");
    assert.ok(!html.out.includes(SESSION), html.out);
  });

  test("fails when the outbox or the email delivery reports a failed row, or does not say", async () => {
    for (const [path, body] of [
      ["/internal/outbox/deliver", '{"claimed":2,"delivered":1,"failed":1}'],
      ["/internal/email/deliver", '{"claimed":3,"sent":1,"skipped":0,"failed":2}'],
      ["/internal/outbox/deliver", "{}"],
      ["/internal/email/deliver", '{"failed":"0"}'],
      ["/internal/serverevents/dispatch", '{"configured":2,"examined":5,"sent":4,"skipped":0,"failed":1}'],
      ["/internal/serverevents/dispatch", "{}"],
      ["/internal/cron/deliver-modules", '{"examined":1,"delivered":0,"refused":0,"failed":1}'],
    ] as const) {
      replies = { ...good(), [path]: { body } }; seen = [];
      const { code, out } = await run(env());
      assert.equal(code, 1, `${path} ${body}`);
      assert.equal(seen.length, ROUTES.length, "the other routes are still called");
      assert.ok(/failed=/.test(out) || body === "{}" || body.includes('"0"'), out);
    }
    replies = { ...good(), "/internal/outbox/deliver": { body: '{"claimed":2,"delivered":2,"failed":0}' }, "/internal/email/deliver": { body: '{"claimed":1,"sent":1,"skipped":0,"failed":0}' } };
    assert.equal((await run(env())).code, 0);
  });

  test("checks module delivery counts for every active shop", async () => {
    const path = "/internal/cron/deliver-modules";
    const clean = { status: 200, result: { failed: 0 } };
    replies = { ...good(), [path]: { body: JSON.stringify({ shops: [clean, clean] }) } };
    assert.equal((await run(env())).code, 0);
    replies[path] = { body: JSON.stringify({ shops: [clean, { status: 200, result: { failed: 1 } }] }) };
    assert.equal((await run(env())).code, 1);
  });

  describe("secrets stay out of process arguments", () => {
    let dir: string;
    let log: string;
    let realCurl: string;
    before(() => {
      realCurl = join(transportDir, "curl");
      dir = mkdtempSync(join(tmpdir(), "fake-curl-"));
      log = join(dir, "argv.log");
      // A curl that records what it was given (and the mode of any config file it was pointed at), then runs the real one.
      writeFileSync(join(dir, "curl"), `#!/bin/bash
{
  printf 'ARGV'; for a in "$@"; do printf ' <%s>' "$a"; done; printf '\\n'
  prev=""
  for a in "$@"; do
    case "$prev" in -K|--config) printf 'CONFIG %s mode=%s\\n' "$a" "$(stat -c %a "$a" 2>/dev/null || stat -f %Lp "$a")"; printf 'CONFIGBODY %s\\n' "$(tr '\\n' '|' < "$a")" ;; esac
    prev=$a
  done
} >> "${log}"
exec "${realCurl}" "$@"
`);
      chmodSync(join(dir, "curl"), 0o755);
    });
    after(() => { rmSync(dir, { recursive: true, force: true }); });

    test("neither secret appears in an argument, and the header file is mode 600 and gone when the script ends", async () => {
      replies = good(); seen = [];
      writeFileSync(log, "");
      const { code, out } = await run(env({ PATH: `${dir}:${process.env.PATH}` }));
      assert.equal(code, 0, out);
      const recorded = readFileSync(log, "utf8");
      assert.equal(seen.length, ROUTES.length);
      assert.equal((recorded.match(/^ARGV/gm) ?? []).length, ROUTES.length, "the fake curl was the one that ran");
      const argv = recorded.split("\n").filter((l) => l.startsWith("ARGV")).join("\n");
      assert.ok(!argv.includes(CRON) && !argv.includes(BYPASS), "no secret in any argument");
      assert.ok(!/bearer/i.test(argv), "no header in any argument");
      const configs = recorded.split("\n").filter((l) => l.startsWith("CONFIG "));
      assert.equal(configs.length, ROUTES.length);
      for (const line of configs) assert.match(line, /mode=600$/);
      for (const line of configs) assert.ok(!existsSync(line.split(" ")[1]), "the header file is removed");
      assert.ok(recorded.includes(`Bearer ${CRON}`) && recorded.includes(BYPASS), "the headers did reach curl, through the file");
    });
  });

  test("rejects mismatched origins when PREVIEW_API_ALLOWED_ORIGIN is set, and rejects invalid allowed origins before invoking curl", async () => {
    replies = good(); seen = [];
    assert.equal((await run(env({ PREVIEW_API_ALLOWED_ORIGIN: preview }))).code, 0);
    assert.equal((await run(env({ PREVIEW_API_ALLOWED_ORIGIN: `${preview}/` }))).code, 0);
    for (const other of ["https://elsewhere.example", preview + ".example", preview + ":444", origin]) {
      writeFileSync(curlCalls, "");
      assert.equal((await run(env({ PREVIEW_API_URL: other, PREVIEW_API_ALLOWED_ORIGIN: preview }))).code, 1);
      assert.equal(readFileSync(curlCalls, "utf8"), "", other);
    }
    for (const badAllowed of ["http://preview.example.com", `${preview}/path`, `${preview} `, "https://127.0.0.1:4318"]) {
      writeFileSync(curlCalls, "");
      assert.equal((await run(env({ PREVIEW_API_ALLOWED_ORIGIN: badAllowed }))).code, 1, badAllowed);
      assert.equal(readFileSync(curlCalls, "utf8"), "", badAllowed);
    }
  });

  test("rejects malformed, loopback, or non-origin PREVIEW_API_URL before invoking curl, and follows no redirect", async () => {
    replies = good(); seen = [];
    for (const bad of [
      `${preview}/evil`,
      `${preview}//`,
      `${preview}?x=1`,
      `${preview}#f`,
      preview.replace("https://", "https://user:pass@"),
      preview + "@example.com",
      "https://example.com/internal",
      ` ${preview}`,
      `${preview} `,
      `${preview}\nextra`,
      "https://localhost",
      "https://api.localhost",
      "https://127.0.0.1:4318",
      "https://0.0.0.0",
      "https://preview.example.com:70000",
      origin,
    ]) {
      writeFileSync(curlCalls, "");
      assert.equal((await run(env({ PREVIEW_API_URL: bad }))).code, 1, bad);
      assert.equal(readFileSync(curlCalls, "utf8"), "", bad);
    }
    assert.equal(seen.length, 0);
    // A redirect to another path of the same server is not followed either: the secrets go only where the origin says.
    replies = { ...good(), "/internal/outbox/deliver": { status: 302, location: `${origin}/elsewhere`, body: "{}" } }; seen = [];
    const { code } = await run(env());
    assert.equal(code, 1);
    assert.ok(!seen.some((s) => s.path === "/elsewhere"), "the redirect target was not requested");
  });
});
