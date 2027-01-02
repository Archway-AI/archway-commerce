import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { introspectionFromSchema } from "graphql";
import { loadAdminGraphqlSchema } from "../src/admin-graphql/schema.ts";
import { loadCustomerAccountSchema } from "../src/customer/graphql.ts";
import { loadStorefrontSchema } from "../src/schema.ts";
import { introspectionToSdl, pruneIntrospection } from "./generate-admin-graphql-schema.ts";
import { introspectionToZeroProseSdl } from "./generate-hydrogen-schemas.ts";
import {
  BLOCKED_PRIVATE_TOKEN_HASHES,
  checkOssHygiene,
  checkRepository,
  MTIME_SLACK_MS,
  emptyAllowLists,
  extractIdentifierTokens,
  findSchemaDescriptions,
  findSdlProse,
  hashIdentifierToken,
  loadAllowLists,
  parseAllowList,
  readTrackedFiles,
  type RepoFile,
  scanBlockedTokens,
} from "./oss-hygiene.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const CLEAN_FILES: RepoFile[] = [
  { path: "package.json", text: JSON.stringify({ name: "demo", license: "Apache-2.0" }) },
  { path: "crates/demo/Cargo.toml", text: '[package]\nname = "demo"\nversion = "0.1.0"\nlicense = "Apache-2.0"\n' },
  { path: "crates/ws-member/Cargo.toml", text: '[package]\nname = "ws-member"\nversion = "0.1.0"\nlicense.workspace = true\n' },
  { path: "src/index.ts", text: 'export const ok = true;\n' },
  { path: "docs/guide.md", text: "# Guide\n\nUse `https://commerce.example.com` and `/path/to/repo`.\n" },
];

describe("oss hygiene guard: synthetic self-tests", () => {
  test("passes on a clean in-memory file set", () => {
    assert.deepEqual(checkOssHygiene(CLEAN_FILES, emptyAllowLists(), { skipSelf: false }), []);
  });

  test("fails when a tracked *.tgz appears unless allow-listed", () => {
    const files: RepoFile[] = [...CLEAN_FILES, { path: "apps/admin/vendor/private-0.1.0.tgz" }];
    const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf: false });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].rule, "tgz");
    assert.equal(violations[0].path, "apps/admin/vendor/private-0.1.0.tgz");

    const allowed = emptyAllowLists();
    allowed.tgz.set("apps/admin/vendor/private-0.1.0.tgz", "S3-02: temporary vendor archive");
    assert.deepEqual(checkOssHygiene(files, allowed, { skipSelf: false }), []);
  });

  test("fails when package.json or Cargo.toml lacks a license field unless allow-listed", () => {
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "packages/nolicense/package.json", text: JSON.stringify({ name: "nolicense", private: true }) },
      { path: "packages/blank/package.json", text: JSON.stringify({ name: "blank", license: "   " }) },
      { path: "crates/nolicense/Cargo.toml", text: '[package]\nname = "nolicense"\nversion = "0.1.0"\n' },
    ];
    const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      [
        ["missing-license", "packages/nolicense/package.json"],
        ["missing-license", "packages/blank/package.json"],
        ["missing-license", "crates/nolicense/Cargo.toml"],
      ],
    );

    const allowed = emptyAllowLists();
    allowed.missingLicense.set("packages/nolicense/package.json", "S3-05");
    allowed.missingLicense.set("packages/blank/package.json", "S3-05");
    allowed.missingLicense.set("crates/nolicense/Cargo.toml", "S3-05");
    assert.deepEqual(checkOssHygiene(files, allowed, { skipSelf: false }), []);
  });

  test("fails when forbidden coupling strings appear outside the allow-list", () => {
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "src/new-shell.ts", text: 'import { Chrome } from "@archway-ai/shell";\n' },
      { path: "src/new-base.ts", text: "const url = process.env.BASE_API_URL;\n" },
    ];
    const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      [
        ["coupling-string", "src/new-shell.ts"],
        ["coupling-string", "src/new-base.ts"],
      ],
    );

    const allowed = emptyAllowLists();
    allowed.couplingStrings.set("src/new-shell.ts", "S3-02");
    allowed.couplingStrings.set("src/new-base.ts", "S3-07");
    assert.deepEqual(checkOssHygiene(files, allowed, { skipSelf: false }), []);
  });

  test("fails when hardcoded /srv/archway/ or /Users/ paths appear outside the allow-list", () => {
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "docs/bad-workbench.md", text: "Run from /srv/archway/homes/dev/work.\n" },
      { path: "scripts/bad-macos.ts", text: 'const dir = "/Users/someone/project";\n' },
    ];
    const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      [
        ["local-path", "docs/bad-workbench.md"],
        ["local-path", "scripts/bad-macos.ts"],
      ],
    );

    const allowed = emptyAllowLists();
    allowed.localPaths.set("docs/bad-workbench.md", "S3-04");
    allowed.localPaths.set("scripts/bad-macos.ts", "S3-04");
    assert.deepEqual(checkOssHygiene(files, allowed, { skipSelf: false }), []);
  });

  test("forbids tracked GraphQL introspection JSONs and rejects prose or deprecation reasons in committed SDL schemas", () => {
    const jsonViolations = checkOssHygiene(
      [
        ...CLEAN_FILES,
        { path: "src/admin-graphql/admin.schema.json", text: "{}" },
        { path: "src/storefront.schema.json", text: "{}" },
        { path: "src/customer/customer-account.schema.json", text: "{}" },
      ],
      emptyAllowLists(),
      { skipSelf: false },
    );
    assert.deepEqual(
      jsonViolations.map((v) => [v.rule, v.path]),
      [
        ["oracle-leak", "src/admin-graphql/admin.schema.json"],
        ["oracle-leak", "src/storefront.schema.json"],
        ["oracle-leak", "src/customer/customer-account.schema.json"],
      ],
    );

    const cleanSdl = "schema { query: QueryRoot }\ntype QueryRoot { id: ID! old: String @deprecated }\n";
    for (const sdlPath of [
      "src/admin-graphql/schema.graphql",
      "src/storefront.schema.graphql",
      "src/customer/customer-account.schema.graphql",
    ]) {
      assert.deepEqual(
        checkOssHygiene([...CLEAN_FILES, { path: sdlPath, text: cleanSdl }], emptyAllowLists(), { skipSelf: false }),
        [],
      );
      const dirtySdl = '"Upstream doc" type QueryRoot { id: ID! old: String @deprecated(reason: "Use new") }\n';
      const sdlViolations = checkOssHygiene(
        [...CLEAN_FILES, { path: sdlPath, text: dirtySdl }],
        emptyAllowLists(),
        { skipSelf: false },
      );
      assert.equal(sdlViolations.length, 1);
      assert.equal(sdlViolations[0].rule, "schema-description");
      assert.equal(sdlViolations[0].path, sdlPath);
      assert.match(sdlViolations[0].detail, /2 description or deprecation reason/);
    }
  });

  test("rejects recorded Shopify oracle markers in tracked conformance JSON files", () => {
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "conformance/fixtures/sample.json", text: JSON.stringify({ url: "https://mock-shop-production-media.example/a.jpg" }) },
      { path: "conformance/fixtures/cdn.json", text: JSON.stringify({ url: "https://cdn.shopify.com/s/files/1/demo.jpg" }) },
      { path: "conformance/events/fixtures/001.json", text: JSON.stringify({ source: "Shopify Storefront API, example-dev-store", extensions: { cost: { requestedQueryCost: 1 } } }) },
    ];
    const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      [
        ["oracle-leak", "conformance/fixtures/sample.json"],
        ["oracle-leak", "conformance/fixtures/cdn.json"],
        ["oracle-leak", "conformance/events/fixtures/001.json"],
      ],
    );
  });

  test("fails on internal review and lane tags anywhere outside applied migrations", () => {
    const tagged: RepoFile[] = [
      { path: "src/a.ts", text: "// CODEXREV163F: x\n" },
      { path: "src/b.ts", text: "// SECFIX5 and DELTASEC2\n" },
      { path: "src/c.test.ts", text: 'test("theme (OPSPARITY1, BRANDTHEME1)", () => {});\n' },
      { path: "docs/d.md", text: "Fixed at gate #167.\n" },
      { path: "docs/e.md", text: "See local-lanes/foo, SHOPIFY-REFERENCE.md and ADMIN-FIDELITY.md.\n" },
      { path: "README.md", text: "Replay-safe (MQ7F3, LESSONS 13).\n" },
      { path: "scripts/f.ts", text: "// PIXELFIX2, PIXELS1B, ERASEFIX1\n" },
      { path: "apps/admin/g.tsx", text: "{/* LIQUIDFIX1 and LIQUIDEMAIL1 */}\n" },
      { path: "scripts/h.sql", text: "-- GATE171 F1, after the Opus gate\n" },
      { path: "src/k.test.ts", text: "// A3 (Opus gates of PR #106)\n" },
      { path: "src/i.ts", text: "// Fable round 4, decision 18\n" },
      { path: "scripts/sql/edited.sql", text: "-- SECFIX2: an edited copy\n" },
    ];
    const violations = checkOssHygiene([...CLEAN_FILES, ...tagged], emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      tagged.map((f) => ["internal-tag", f.path]),
    );
    assert.match(violations.find((v) => v.path === "src/i.ts")?.detail ?? "", /Fable \(line 1\).*decision <n> \(line 1\)/);
  });

  test("flags uppercase lane codes but allows ordinary lane references", () => {
    for (const prefix of ["lane", "Lane"]) {
      for (const code of ["FIN1", "CUS", "SET1", "SET2", "SET12", "SETX", "SETD", "OPS", "AUX3"]) {
        const tag = `${prefix} ${code}`;
        const files = [{ path: "src/example.ts", text: `// Example\n// ${tag}\n` }];
        const violations = checkOssHygiene(files, emptyAllowLists());
        assert.equal(violations.length, 1, tag);
        assert.equal(violations[0].rule, "internal-tag", tag);
        assert.match(violations[0].detail, /lane <TAG> \(line 2\)/, tag);
      }
    }
    const prose = [{ path: "docs/example.md", text: "A lane change into the left lane." }];
    assert.deepEqual(checkOssHygiene(prose, emptyAllowLists()), []);
  });

  test("rejects each internal reference independently and reports its line", () => {
    for (const tag of [
      "SHOPIFY-REFERENCE", "SHOPIFY-REFERENCE.md", "REFERENCE.md section 9",
      "SETD", "SETD5", "SETX", "MQ7A", "MQ7AF10", "MQ7B4", "MQ7F",
      "PRE5", "AUX2", "community.shopify.com/t/172207",
    ]) {
      const files = [{ path: "src/example.ts", text: `// Example\n// ${tag}\n` }];
      const violations = checkOssHygiene(files, emptyAllowLists());
      assert.equal(violations.length, 1, tag);
      assert.equal(violations[0].rule, "internal-tag", tag);
      assert.match(violations[0].detail, /\(line 2\)/, tag);
    }
  });

  test("rejects the first tag in each formerly exempt file", () => {
    const files = [
      { path: "conformance/PROVENANCE.md", text: "community.shopify.com (topic 304359)" },
      { path: "scripts/conformance-provenance.ts", text: "community.shopify.com (topic 304359)" },
      { path: "docs/RUNBOOK.md", text: "Deploy MQ7A migrations" },
      { path: "src/events/shopify/accounts.contract.test.ts", text: "// MQ7A: MQ6 made imported Shopify orders read-only" },
    ];
    const violations = checkOssHygiene(files, emptyAllowLists());
    assert.deepEqual(violations.map((v) => v.path), files.map((f) => f.path));
    for (const violation of violations) assert.match(violation.detail, /\(line 1\)/);
  });

  test("rejects archived oracle paths even without readable text", () => {
    const paths = [
      "src/events/shopify/samples.json",
      "scripts/shopify-webhooks/extract-samples.mjs",
      "scripts/data/cloudinary-images.json",
      "scripts/upload-images-cloudinary.ts",
      "scripts/shopify-events/capture.ts",
      "scripts/shopify-events/seed.ts",
      "scripts/shopify-events/export-images.ts",
      "scripts/shopify-events/schema-additions.ts",
      "scripts/shopify-events/schema-diff.ts",
      "scripts/shopify-events/lib/shopify.ts",
    ];
    const files = paths.map((path) => ({ path }));
    const violations = checkOssHygiene(files, emptyAllowLists());
    assert.deepEqual(violations.map((v) => [v.rule, v.path]), paths.map((path) => ["oracle-leak", path]));
    assert.deepEqual(checkOssHygiene([
      { path: "scripts/lib/cloudinary-map.ts", text: "mockshop/cloudinary-images.json" },
      { path: "other/scripts/data/cloudinary-images.json", text: "{}" },
    ], emptyAllowLists()), []);
  });

  test("rejects public oracle markers outside migrations and respects skipSelf", () => {
    for (const text of ["jsmith.myshopify.com", "mock-shop-production-media", "cdn.shopify.com", "JSmith.MyShopify.com"]) {
      const files = [
        { path: "README.md", text },
        { path: "scripts/oss-hygiene.ts", text },
        { path: "scripts/oss-hygiene.test.ts", text },
        { path: "db/001.sql", text },
        { path: "examples/loyalty/migrations/001.sql", text },
      ];
      for (const skipSelf of [true, false]) {
        const violations = checkOssHygiene(files, emptyAllowLists(), { skipSelf });
        assert.deepEqual(violations.map((v) => [v.rule, v.path]),
          files.slice(0, skipSelf ? 1 : 3).map((f) => ["oracle-leak", f.path]), text);
      }
    }
  });

  test("the default blocklist holds only SHA-256 digests", () => {
    assert.equal(BLOCKED_PRIVATE_TOKEN_HASHES.size, 11);
    for (const digest of BLOCKED_PRIVATE_TOKEN_HASHES) assert.match(digest, /^[0-9a-f]{64}$/);
  });

  test("hashes a token as the SHA-256 of its lowercase UTF-8 text", () => {
    assert.equal(hashIdentifierToken("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.equal(hashIdentifierToken("ABC"), hashIdentifierToken("abc"));
  });

  test("extracts spans, dot labels, dot pairs and runs of up to four parts", () => {
    const tokens = extractIdentifierTokens("ops@Example-Lab-Dev-01 https://foo.example-host.internal/bar_baz");
    for (const token of [
      "ops", "example-lab-dev-01", "example-lab", "example-lab-dev", "lab-dev", "01",
      "foo.example-host.internal", "example-host", "foo.example-host", "example-host.internal", "internal", "bar_baz", "bar",
    ]) assert.ok(tokens.has(token), token);
    assert.equal(tokens.has("ops@example"), false);
    assert.deepEqual([...extractIdentifierTokens("--- @ ///")], []);
  });

  test("rejects a blocked token wherever a URL, address, host name, path or identifier embeds it", () => {
    const blocked = ["synthetic-private-cloud", "example-internal-host.internal", "ab12cd-9", "examplebrand", "xq7cloud9", "example.internal"];
    const blockedTokenHashes = new Set(blocked.map(hashIdentifierToken));
    const embeddings: Array<(t: string) => string> = [
      (t) => t,
      (t) => t.toUpperCase(),
      (t) => `https://res.example.com/${t}/image/upload/a.jpg`,
      (t) => `https://${t}.example.com`,
      (t) => `https://foo.${t}/bar`,
      (t) => `https://staging-${t}:8443/bar`,
      (t) => `user@${t}.com`,
      (t) => `${t}@example.com`,
      (t) => `ops@${t}-dev-01`,
      (t) => `{"cloud":"${t}"}`,
      (t) => `--host=${t} \\`,
      (t) => `Runs on ${t}.`,
      (t) => `prefix_${t}_suffix`,
      (t) => `https%3A%2F%2Fres.example.com%2F${t}%2Fa.jpg`,
      (t) => `"first line\\n${t}"`,
    ];
    for (const token of blocked) {
      for (const embed of embeddings) {
        const text = `const ok = true;\n${embed(token)}\n`;
        const violations = checkOssHygiene([{ path: "docs/new.md", text }], emptyAllowLists(), { blockedTokenHashes });
        assert.deepEqual(violations.map((v) => [v.rule, v.path]), [["oracle-leak", "docs/new.md"]], text);
        assert.match(violations[0].detail, /first on line 2: sha256 [0-9a-f]{12}$/, text);
        assert.equal(violations[0].detail.toLowerCase().includes(token), false, "the report must not repeat the identifier");
      }
    }
    for (const text of ["sendExampleBrandEmail()", "ExampleBrand", "EXAMPLEBrandId"]) {
      assert.equal(checkOssHygiene([{ path: "src/a.ts", text }], emptyAllowLists(), { blockedTokenHashes }).length, 1, text);
    }
  });

  test("finds the same tokens as matching the text with every escape rewritten to a space", () => {
    // The spans of the text, plus the spans of a copy with each escape replaced by a space; each span alone yields its own tokens.
    const reference = (text: string) => {
      const span = /[a-z0-9]+(?:[._-][a-z0-9]+)*/gi;
      const spans = new Set([...(text.match(span) ?? []), ...(text.replace(/%[0-9a-f]{2}|\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|[bfnrtv])/gi, " ").match(span) ?? [])]);
      return new Set([...spans].flatMap((s) => [...extractIdentifierTokens(s)]));
    };
    const fixed = [
      "%2F%2Fname", "%2f.name-x", "a%2Fb%2", "\\\\nname", "\\u00e9Name\\x2fhost", "\\tab\\n\\r\\v.x", "%2F-%2F_", "x%41%42y", "end\\",
      "\\u12g4word", "%zzname", "foo%2Fbar.baz%2Fqux-quux_Corge",
    ];
    for (const text of fixed) assert.deepEqual([...extractIdentifierTokens(text)].sort(), [...reference(text)].sort(), text);
    // Deterministic pseudo-random strings over the characters that matter.
    const alphabet = "aZb09._-%\\nutxF2f /";
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    for (let i = 0; i < 2000; i++) {
      const text = Array.from({ length: 1 + rand(24) }, () => alphabet[rand(alphabet.length)]).join("");
      assert.deepEqual([...extractIdentifierTokens(text)].sort(), [...reference(text)].sort(), JSON.stringify(text));
    }
  });

  test("a scan on worker threads reports what the check finds on its own", async () => {
    const blocked = ["synthetic-private-cloud", "examplebrand", "xq7cloud9"];
    const blockedTokenHashes = new Set(blocked.map(hashIdentifierToken));
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "docs/a.md", text: "fine\nsee https%3A%2F%2Fsynthetic-private-cloud%2Fx\n" },
      { path: "src/b.ts", text: 'const a = "line\\nxq7cloud9";\n' },
      { path: "src/c.ts", text: "sendExampleBrandEmail();\n" },
      { path: "src/d.ts", text: "synthetic-private private-cloud\n" },
      { path: "db/0001_x.sql", text: "-- synthetic-private-cloud\n" },
      { path: "src/admin-graphql/schema.graphql", text: '"""prose"""\ntype Query { a: Int }\n' },
      { path: "assets/logo.png" },
    ];
    const alone = checkOssHygiene(files, emptyAllowLists(), { blockedTokenHashes });
    assert.deepEqual(alone.map((v) => `${v.rule} ${v.path}`), [
      "oracle-leak docs/a.md", "oracle-leak src/b.ts", "oracle-leak src/c.ts", "schema-description src/admin-graphql/schema.graphql",
    ]);
    for (const workers of [1, 3]) {
      const blockedTokenScan = await scanBlockedTokens(files, blockedTokenHashes, { workers, minParallelBytes: 0 });
      assert.deepEqual(checkOssHygiene(files, emptyAllowLists(), { blockedTokenHashes, blockedTokenScan }), alone, `workers=${workers}`);
    }
  });

  test("a blocked token does not match a longer word, a part of itself or another separator", () => {
    const blockedTokenHashes = new Set(["ab12cd-9", "synthetic-private-cloud"].map(hashIdentifierToken));
    const text = "ab12cd ab12cd-90 xab12cd-9 synthetic-private private-cloud synthetic.private.cloud";
    assert.deepEqual(checkOssHygiene([{ path: "src/a.ts", text }], emptyAllowLists(), { blockedTokenHashes }), []);
  });

  test("checks this script and its test for blocked tokens even with skipSelf, and leaves applied migrations alone", () => {
    const text = "synthetic-private-cloud";
    const files = ["README.md", "scripts/oss-hygiene.ts", "scripts/oss-hygiene.test.ts", "db/001.sql", "examples/loyalty/migrations/001.sql"]
      .map((path) => ({ path, text }));
    const options = { skipSelf: true, blockedTokenHashes: new Set([hashIdentifierToken(text)]) };
    assert.deepEqual(checkOssHygiene(files, emptyAllowLists(), options).map((v) => v.path), files.slice(0, 3).map((f) => f.path));
    assert.deepEqual(checkOssHygiene(files, emptyAllowLists()), []);
  });

  test("rejects Shopify CDN URLs everywhere except the files that guard against them", () => {
    const text = 'const image = "https://cdn.shopify.com/s/files/1/demo.jpg";\n';
    const rejected = ["src/new.ts", "src/importer/shopify-profile.ts", "src/functions/output.ts", "apps/admin/new.tsx", "docs/new.md", "conformance/fixtures/cdn.json"];
    const guards = [
      "src/admin/sanitize-page.test.ts",
      "src/catalog/shopify-images.ts",
      "src/importer/shopify-profile.test.ts",
      "scripts/lib/images.test.ts",
    ];
    const files = [...rejected, ...guards, "db/001.sql"].map((path) => ({ path, text }));
    assert.deepEqual(checkOssHygiene(files, emptyAllowLists()).map((v) => [v.rule, v.path]), rejected.map((path) => ["oracle-leak", path]));
    assert.equal(checkOssHygiene([{ path: "src/new.ts", text: text.toUpperCase() }], emptyAllowLists()).length, 1);
  });

  test("an identifier exception covers only the identifier it names", () => {
    const marker = { path: "scripts/conformance-provenance.ts", text: "mock-shop-production-media" };
    assert.deepEqual(checkOssHygiene([marker], emptyAllowLists()), []);
    const blockedTokenHashes = new Set([hashIdentifierToken("synthetic-private-cloud")]);
    for (const file of [
      { ...marker, text: `${marker.text} cdn.shopify.com` },
      { path: "src/catalog/shopify-images.ts", text: "cdn.shopify.com synthetic-private-cloud" },
    ]) {
      const violations = checkOssHygiene([file], emptyAllowLists(), { blockedTokenHashes });
      assert.deepEqual(violations.map((v) => v.rule), ["oracle-leak"], file.path);
    }
  });

  test("rejects archived capture tools renamed to another extension, but not their neighbours", () => {
    const renamed = [
      "scripts/shopify-webhooks/extract-samples.ts",
      "scripts/shopify-events/capture.mjs",
      "scripts/shopify-events/seed.js",
      "scripts/shopify-events/export-images.mjs",
      "scripts/shopify-events/schema-additions.py",
      "scripts/shopify-events/schema-diff.mjs",
      "scripts/shopify-events/lib/shopify.mjs",
    ];
    const kept = ["scripts/shopify-events/seed-engine.ts", "scripts/shopify-events/catalogue.ts", "scripts/shopify-webhooks/generate-docs.ts"];
    const violations = checkOssHygiene([...renamed, ...kept].map((path) => ({ path })), emptyAllowLists());
    assert.deepEqual(violations.map((v) => [v.rule, v.path]), renamed.map((path) => ["oracle-leak", path]));
  });

  test("allows screenshot settings, test filenames and Shopify integration text", () => {
    const text = "SETD_SHOTS SETD_ONLY SETX_E2E_DATABASE_URL setd-e.spec.ts setx.spec.ts setd1.spec.ts mq7a.test.ts aux2.spec.ts pre5.test.ts Import from Shopify gid://shopify/Product/1";
    assert.deepEqual(checkOssHygiene([{ path: "apps/admin/tests/example.ts", text }], emptyAllowLists()), []);
  });

  test("internal tags in applied migrations or in text one carries whole, and words that only look like tags, pass", () => {
    const files: RepoFile[] = [
      ...CLEAN_FILES,
      { path: "db/0715_refund_created_once.sql", text: "-- MQ7F3: the runner checksums this file, comments included\n" },
      { path: "examples/loyalty/migrations/0001_points.sql", text: "-- MQ7F3\n" },
      { path: "crates/r/src/report.rs", text: "/// `ImpactPreviewProps` of @archwayai/ui/decision 0.2.1.\n" },
      { path: "src/j.ts", text: "const MAX_PIXELS = 4; // a fable; the gate opens; round 2 decimals\n" },
      { path: "db/0724_tax_recalculation.sql", text: "BEGIN;\n-- SECFIX2: the chain's check\nSELECT 1;\nCOMMIT;\n" },
      { path: "scripts/sql/check.sql", text: "-- SECFIX2: the chain's check\nSELECT 1;\n" },
    ];
    assert.deepEqual(checkOssHygiene(files, emptyAllowLists(), { skipSelf: false }), []);
  });

  test("rejects private preview URLs, internal storefront repo names, doppler run, and Codex review tags in public files", () => {
    const files: RepoFile[] = [
      { path: ".github/scripts/example.sh", text: 'URL="https://archway-commerce-api-m1.vercel.app"\n' },
      { path: "conformance/COVERAGE.md", text: "See Archway-AI/archway-shop for operations.\n" },
      { path: "scripts/bench/example.ts", text: 'throw new Error("run under doppler run");\n' },
      { path: "docs/guide.md", text: "Run `doppler run -p proj -c dev -- node src/server.ts`.\n" },
      { path: "docs/edge-cases.md", text: "Verified in (Codex review #4).\n" },
      { path: ".github/workflows/example.yml", text: "# Fixed after Codex review\n" },
      { path: "packages/cli/src/mcp-config.ts", text: "// Codex P1 finding\n" },
    ];
    const violations = checkOssHygiene([...CLEAN_FILES, ...files], emptyAllowLists(), { skipSelf: false });
    assert.deepEqual(
      violations.map((v) => [v.rule, v.path]),
      files.map((f) => ["internal-tag", f.path]),
    );
    assert.match(violations.find((v) => v.path === ".github/scripts/example.sh")?.detail ?? "", /archway-commerce-api-m1\.vercel\.app \(line 1\)/);
    assert.match(violations.find((v) => v.path === "conformance/COVERAGE.md")?.detail ?? "", /Archway-AI\/archway-shop \(line 1\)/);
    assert.match(violations.find((v) => v.path === "scripts/bench/example.ts")?.detail ?? "", /doppler run \(line 1\)/);
    assert.match(violations.find((v) => v.path === "docs/edge-cases.md")?.detail ?? "", /Codex review tag \(line 1\)/);
    assert.deepEqual(
      checkOssHygiene([...CLEAN_FILES, { path: "packages/cli/src/mcp-config.ts", text: 'export const CLIENTS = ["codex"] as const; // ~/.codex/config.toml\n' }], emptyAllowLists(), { skipSelf: false }),
      [],
    );
  });

  test("parseAllowList requires a reason for each entry and rejects duplicates", () => {
    const parsed = parseAllowList(
      "# comment\n\nfoo/bar.ts # S3-07: reason here\nbaz/qux.md # S3-04: another reason\n",
      "test.txt",
    );
    assert.equal(parsed.get("foo/bar.ts"), "S3-07: reason here");
    assert.equal(parsed.get("baz/qux.md"), "S3-04: another reason");

    assert.throws(() => parseAllowList("foo/bar.ts\n", "test.txt"), /reason/);
    assert.throws(() => parseAllowList("foo/bar.ts #\n", "test.txt"), /reason/);
    assert.throws(
      () => parseAllowList("foo/bar.ts # one\nfoo/bar.ts # two\n", "test.txt"),
      /duplicate/i,
    );
  });
});

describe("oss hygiene guard: repository state", () => {
  test("tracked repository files satisfy OSS hygiene rules and allow-lists", () => {
    const files = readTrackedFiles(REPO_ROOT);
    const allowlists = loadAllowLists();
    const violations = checkOssHygiene(files, allowlists, { skipSelf: true });
    assert.deepEqual(
      violations,
      [],
      violations.map((v) => `[${v.rule}] ${v.path}: ${v.detail}`).join("\n"),
    );
  });

  test("committed Admin, Storefront, and Customer Account SDL schemas have zero description or deprecation reason prose", () => {
    for (const rel of [
      "src/admin-graphql/schema.graphql",
      "src/storefront.schema.graphql",
      "src/customer/customer-account.schema.graphql",
    ]) {
      const sdl = readFileSync(join(REPO_ROOT, rel), "utf8");
      assert.deepEqual(findSdlProse(sdl), [], rel);
    }
    assert.ok(loadStorefrontSchema().getType("CountryCode"));
    assert.ok(loadCustomerAccountSchema().getType("Customer"));
  });

  test("generate-hydrogen-schemas strips all descriptions and custom deprecation reasons cleanly", () => {
    const seeded = structuredClone(introspectionFromSchema(loadStorefrontSchema(), { descriptions: false }));
    const queryType = seeded.__schema.types.find((t) => t.name === "QueryRoot");
    assert.ok(queryType && queryType.kind === "OBJECT");
    Object.assign(queryType, { description: "Synthetic upstream prose." });
    const deprecatedField = queryType.fields.find((f) => f.isDeprecated);
    if (deprecatedField) Object.assign(deprecatedField, { deprecationReason: "Custom upstream deprecation text." });
    const sdl = introspectionToZeroProseSdl(seeded);
    assert.deepEqual(findSdlProse(sdl), []);
  });

  test("Admin schema generation ignores deprecated arguments and input fields before following their types", () => {
    const snapshot = introspectionFromSchema(loadAdminGraphqlSchema());
    const original = introspectionToSdl(pruneIntrospection(snapshot).data);
    const mutation = snapshot.__schema.types.find((type) => type.name === "Mutation");
    const product = snapshot.__schema.types.find((type) => type.name === "ProductCreateInput");
    assert.ok(mutation?.kind === "OBJECT" && product?.kind === "INPUT_OBJECT");
    const create = mutation.fields.find((field) => field.name === "productCreate")!;
    const legacy = { ...product, name: "LegacyProductInput" };
    Object.assign(snapshot.__schema, { types: [...snapshot.__schema.types, legacy] });
    const oldInput = {
      name: "input",
      type: { kind: "INPUT_OBJECT", name: legacy.name },
      defaultValue: null,
      isDeprecated: true,
      deprecationReason: "Use product",
    };
    Object.assign(create, { args: [...create.args, oldInput] });
    Object.assign(product, { inputFields: [...product.inputFields, { ...oldInput, name: "legacy" }] });
    assert.equal(introspectionToSdl(pruneIntrospection(snapshot).data), original);
  });

  test("generate-admin-graphql-schema strips all descriptions and deprecation reasons from upstream and governance extensions", () => {
    const seeded = structuredClone(introspectionFromSchema(loadAdminGraphqlSchema()));

    // Re-inject descriptions and deprecation reasons on every introspection node and strip added governance extensions
    // so pruneIntrospection exercises both upstream stripping and extension stripping.
    const injectDescriptions = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) injectDescriptions(item);
        return;
      }
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if ("description" in obj) obj.description = "Synthetic upstream documentation prose.";
      if (obj.isDeprecated === true) obj.deprecationReason = "Synthetic upstream deprecation prose.";
      for (const value of Object.values(obj)) injectDescriptions(value);
    };
    injectDescriptions(seeded);

    for (const type of seeded.__schema.types) {
      if (type.kind === "OBJECT" && type.name === "UserError") {
        Object.assign(type, { fields: type.fields.filter((f) => f.name !== "code") });
      }
      if (
        type.kind === "ENUM" &&
        [
          "ProductVariantsBulkUpdateUserErrorCode",
          "InventorySetQuantitiesUserErrorCode",
          "DiscountErrorCode",
          "MetafieldsSetUserErrorCode",
          "FulfillmentOrderHoldUserErrorCode",
          "FulfillmentOrderReleaseHoldUserErrorCode",
        ].includes(type.name)
      ) {
        Object.assign(type, {
          enumValues: type.enumValues.filter(
            (v) => v.name !== "PENDING_APPROVAL" && v.name !== "GOVERNANCE_DENIED" && v.name !== "INVALID",
          ),
        });
      }
    }

    assert.ok(findSchemaDescriptions(seeded).length > 0, "input must contain descriptions before pruning");
    const output = pruneIntrospection(seeded);
    assert.deepEqual(findSchemaDescriptions(output), []);
    assert.deepEqual(findSdlProse(introspectionToSdl(output.data)), []);
  });
});

describe("oss hygiene guard: per-file cache", () => {
  const blockedTokenHashes = new Set([hashIdentifierToken("synthetic-private-cloud")]);
  const ALLOW_FILES = ["allow-tgz.txt", "allow-missing-license.txt", "allow-coupling-strings.txt", "allow-local-paths.txt"];

  /** A git checkout with every file older than the slack, so the first run may cache them. */
  function fixture(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "oss-hygiene-cache-"));
    const allowDir = join(root, "allow");
    mkdirSync(allowDir);
    for (const name of ALLOW_FILES) writeFileSync(join(allowDir, name), "");
    const old = new Date(Date.now() - 60_000);
    const write = (path: string, text: string, when: Date | null = old) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
      if (when) utimesSync(join(root, path), when, when);
    };
    for (const [path, text] of Object.entries(files)) write(path, text);
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".git/info/exclude"), "/allow/\n/node_modules/\n");
    const add = () => execFileSync("git", ["add", "-A"], { cwd: root });
    add();
    // ctime moves on every write, so the runs start after the slack has passed for it too.
    const run = (options: { noCache?: boolean; now?: number } = {}) =>
      checkRepository(root, { blockedTokenHashes, allowDir, workers: 1, noCache: options.noCache, now: () => options.now ?? Date.now() + MTIME_SLACK_MS + 1000 });
    return { root, write, add, run, [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }) };
  }

  const summary = (violations: { rule: string; path: string }[]) => violations.map((v) => `${v.rule} ${v.path}`);

  test("a warm run reads no file and reports what a cold run and checkOssHygiene report", async () => {
    using repo = fixture({
      "README.md": "# fine\n",
      "src/a.ts": "const x = 1;\n",
      "src/b.ts": 'const host = "synthetic-private-cloud";\n',
      "src/c.ts": 'import "@archway-ai/shell";\n',
      "scripts/sql/tagged.sql": "-- CODEXREV kept\n",
      "db/0001_x.sql": "select 1;\n-- CODEXREV kept\n",
      "src/d.ts": "// CODEXREV note\n",
      "package.json": "{}\n",
    });
    const cold = await repo.run();
    const expected = ["oracle-leak src/b.ts", "coupling-string src/c.ts", "internal-tag src/d.ts", "missing-license package.json"];
    assert.deepEqual(summary(cold.violations).sort(), [...expected].sort());
    assert.deepEqual(cold.violations, checkOssHygiene(readTrackedFiles(repo.root), emptyAllowLists(), { skipSelf: true, blockedTokenHashes }));
    assert.equal(cold.read, 8);
    const warm = await repo.run();
    assert.equal(warm.read, 0);
    assert.deepEqual(warm.violations, cold.violations);
  });

  test("an edited file and a new file are read again and checked", async () => {
    using repo = fixture({ "src/a.ts": "const x = 1;\n", "src/b.ts": "const y = 2;\n" });
    assert.deepEqual((await repo.run()).violations, []);
    repo.write("src/a.ts", 'const x = "synthetic-private-cloud";\n');
    repo.write("src/new.ts", 'const p = "/Users/someone/x";\n');
    repo.add();
    const edited = await repo.run();
    assert.equal(edited.read, 2);
    assert.deepEqual(summary(edited.violations), ["oracle-leak src/a.ts", "local-path src/new.ts"]);
    const warm = await repo.run();
    assert.equal(warm.read, 0);
    assert.deepEqual(warm.violations, edited.violations);
  });

  test("an edit that keeps the size and the mtime is still read again", async () => {
    using repo = fixture({ "src/a.ts": 'const a = "fine-private-words";\n' });
    await repo.run();
    repo.write("src/a.ts", 'const a = "synthetic-private-cloud";\n'.slice(0, 'const a = "fine-private-words";\n'.length));
    const rerun = await repo.run({ now: Date.now() + MTIME_SLACK_MS + 1000 });
    assert.equal(rerun.read, 1);
  });

  test("noCache reads every file even when the cache matches", async () => {
    using repo = fixture({ "src/a.ts": "const x = 1;\n", "src/b.ts": "const y = 2;\n" });
    await repo.run();
    assert.equal((await repo.run()).read, 0);
    assert.equal((await repo.run({ noCache: true })).read, 2);
  });

  test("files changed within the slack of the start are not cached", async () => {
    using repo = fixture({ "src/a.ts": "const x = 1;\n" });
    repo.write("src/fresh.ts", "const y = 2;\n", null);
    repo.add();
    const now = Date.now();
    assert.equal((await repo.run({ now })).read, 2);
    // src/a.ts has an old mtime but was just written, so its ctime is fresh too.
    assert.equal((await repo.run({ now })).read, 2);
    assert.equal((await repo.run()).read, 2);
    assert.equal((await repo.run()).read, 0);
  });

  test("the worker module loads nothing but Node built-ins", () => {
    const source = readFileSync(join(REPO_ROOT, "scripts/oss-hygiene-worker.ts"), "utf8");
    const specifiers = [...source.matchAll(/^import\b[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
    assert.ok(specifiers.length > 0);
    assert.deepEqual(specifiers.filter((s) => !s.startsWith("node:")), []);
  });
});
