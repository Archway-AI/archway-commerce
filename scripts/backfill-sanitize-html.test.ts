// The backfill run as a person would run it, against a test database: what the dry run reports, what --apply writes, and when it
// refuses to run (S4-R1 P2).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../src/content/test-support.ts";
import type { MockShop } from "../src/content/test-support.ts";
import { setLogSink } from "../src/ops/log.ts";

const SCRIPT = fileURLToPath(new URL("./backfill-sanitize-html.ts", import.meta.url));
const run = promisify(execFile);

let s: MockShop;
let restoreLog: () => void;
before(async () => {
  restoreLog = setLogSink(() => {});
  s = await mockShop("backfill");
});
after(async () => { await s.dropAll(); restoreLog(); });

/** The script's output, or its error message when it refuses to run. */
async function backfill(args: string[] = [], orgId?: string): Promise<string> {
  const env = { ...process.env, DATABASE_URL: s.url, PGOPTIONS: orgId === undefined ? "" : `-c app.org_id=${orgId}` };
  try {
    return (await run(process.execPath, [SCRIPT, ...args], { env })).stdout;
  } catch (error) {
    const stderr = (error as { stderr: string }).stderr;
    return `FAILED ${/Error: (.*)/.exec(stderr)?.[1] ?? stderr}`;
  }
}
const row = async (sql: string) => (await s.t_pool_rows(sql, [s.orgId]))[0];

describe("backfill-sanitize-html", () => {
  test("a policy that would be empty is named and left unchanged; an article changes once; a second apply writes nothing", async () => {
    await s.t_pool_rows("update base.cm__shop_policies set body_html = '<script>only()</script>' where org_id = $1 and kind = 'privacy'", [s.orgId]);
    const article = await row("select id, version from base.cm__articles where org_id = $1 order by id limit 1");
    await s.t_pool_rows("update base.cm__articles set content_html = '<p>a</p><script>x()</script>', excerpt = '<b onclick=x()>s</b>' where org_id = $1 and id = $2", [s.orgId, article.id]);

    const dry = await backfill();
    assert.match(dry, new RegExp(`org ${s.orgId} kind privacy: would be empty after sanitizing: left unchanged, needs a person`));
    assert.match(dry, /base\.cm__articles content_html, excerpt \(page\): \d+ row\(s\), \d+ would change \(content_html 1, excerpt 1\)/);
    assert.match(dry, /Dry run: nothing written/);

    const applied = await backfill(["--apply"]);
    assert.match(applied, /kind privacy: would be empty after sanitizing: left unchanged, needs a person/);
    assert.equal((await row("select body_html from base.cm__shop_policies where org_id = $1 and kind = 'privacy'")).body_html, "<script>only()</script>");
    const after1 = await s.t_pool_rows("select content_html, excerpt, version from base.cm__articles where org_id = $1 and id = $2", [s.orgId, article.id]);
    assert.deepEqual(after1[0], { content_html: "<p>a</p>", excerpt: "<b>s</b>", version: article.version + 1 });

    const again = await backfill(["--apply"]);
    for (const line of again.split("\n").filter((l) => l.startsWith("base."))) assert.match(line, /, 0 written/, line);
    assert.match(again, /kind privacy: would be empty after sanitizing/);
  });

  test("an app.org_id that names no shop fails loudly; the shop's own org_id runs", async () => {
    assert.equal(await backfill([], "00000000-0000-0000-0000-000000000001"), 'FAILED 0 rows visible: app.org_id "00000000-0000-0000-0000-000000000001" names no shop');
    assert.equal(await backfill([], "not-a-uuid"), 'FAILED 0 rows visible: app.org_id "not-a-uuid" names no shop');
    assert.match(await backfill([], s.orgId), new RegExp(`^Only org ${s.orgId}\\.`));
  });

  test("an unknown flag throws", async () => {
    assert.equal(await backfill(["--aply"]), "FAILED Unknown argument --aply; the only flag is --apply");
  });
});
