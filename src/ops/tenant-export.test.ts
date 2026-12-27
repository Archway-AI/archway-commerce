// The tenant exporter (src/ops/tenant-export.ts): the static classification against src/db/schema.ts, and a two-shop export against a real
// Postgres as the owner and as a NOSUPERUSER NOBYPASSRLS login under forced row-level security.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import * as schema from "../db/schema.ts";
import {
  agentCheckouts, apps, appInstallations, appTokens, carts, checkouts, customerAccountClients, customerSegments, customers, customerTokens, draftOrders, giftCards,
  govRequests, loginCodes, orders, outbox, paymentTransactions, products, shopDomains, shops, shopSecretProposals, shopSecrets, shopSettingsRows,
  urlRedirects, webhookSubscriptions,
} from "../db/schema.ts";
import { cartGid, lineGid } from "../cart/cart.ts";
import { createKey, hashKey } from "../governance/keys.ts";
import {
  canonicalJson, classificationOf, CREDENTIAL_LIKE, DESTINATION_JSON_KEYS, destinationOrigin, EXCLUDED_TABLES, EXPORT_FORMAT, EXPORT_TABLES, exportTenant,
  manifestProblem, MODULE_EXPORT_TABLES, parseExact, priorExportFiles, publishExport, REDACTED_COLUMNS, REDACTED_JSON_KEYS, REDACTED_URL_PARTS, REVIEWED_COLUMNS, sanitizeRow, scrubString, scrubValue,
  TenantExportError, unreviewedColumns, URL_POLICY, writeAll,
} from "./tenant-export.ts";
import type { Manifest, Writable } from "./tenant-export.ts";

test("carrier links stay private in both delivery records and refund receipts", () => {
  const url = "https://carrier.example/labels/private-path.pdf?parcel=17";
  assert.deepEqual(sanitizeRow("cm__reverse_deliveries", { label_url: url, tracking_url: url }),
    { label_url: "https://carrier.example/", tracking_url: "https://carrier.example/" });
  const deliveries = [{ label: { fileUrl: url }, tracking: { url } }];
  assert.deepEqual(sanitizeRow("cm__refund_plans", { result: { processedReturn: { id: "return", deliveries } } }),
    { result: { processedReturn: { id: "return" } } });
});

test("credential drift guard flags new checkout and payment references", () => {
  for (const name of ["new_handle", "payment_method_id", "mandate_ref", "scheme_ref", "network_tx_id"]) {
    assert.match(name, CREDENTIAL_LIKE);
  }
});

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Every table src/db/schema.ts declares, with its columns. */
const declared = (Object.values(schema) as unknown[]).filter((v): v is PgTable => v instanceof PgTable).map((t) => {
  const c = getTableConfig(t);
  return { name: c.name, columns: c.columns.map((col) => col.name) };
});
const tenant = declared.filter((t) => t.columns.includes("org_id"));

describe("export classification (schema drift guard)", () => {
  test("every tenant table in src/db/schema.ts is exported or excluded, exactly once", () => {
    const exported = new Set<string>(EXPORT_TABLES);
    const excluded = new Set(Object.keys(EXCLUDED_TABLES));
    assert.ok(tenant.length > 100, "the schema was read");
    const unclassified = tenant.filter((t) => !exported.has(t.name) && !excluded.has(t.name)).map((t) => t.name);
    assert.deepEqual(unclassified, [], "classify each new tenant table in EXPORT_TABLES or EXCLUDED_TABLES (src/ops/tenant-export.ts)");
    assert.deepEqual([...exported].filter((n) => excluded.has(n)), [], "a table is either exported or excluded");
    assert.equal(exported.size, EXPORT_TABLES.length, "EXPORT_TABLES has no duplicates");
    const names = new Set(tenant.map((t) => t.name));
    assert.deepEqual([...exported, ...excluded].filter((n) => !names.has(n)), [], "every classified table is a tenant table of the schema");
    assert.deepEqual(MODULE_EXPORT_TABLES.filter((n) => names.has(n) || classificationOf(n) !== "module"), [], "module tables are not schema tables");
  });

  test("every credential-like column of an exported table is redacted or reviewed, and the lists name real columns", () => {
    const byName = new Map(tenant.map((t) => [t.name, t.columns]));
    const unreviewed = EXPORT_TABLES.flatMap((name) => unreviewedColumns(name, byName.get(name)!).map((c) => `${name}.${c}`));
    assert.deepEqual(unreviewed, [], "redact the column (REDACTED_COLUMNS) or review it as no credential (REVIEWED_COLUMNS)");
    for (const [table, columns] of Object.entries(REDACTED_COLUMNS)) {
      assert.equal(classificationOf(table), "export", `${table} is redacted, so it is exported`);
      for (const c of columns) assert.ok(byName.get(table)!.includes(c), `${table}.${c} exists`);
    }
    for (const [table, columns] of Object.entries(REVIEWED_COLUMNS)) {
      assert.equal(classificationOf(table), "export", `${table} is reviewed, so it is exported`);
      for (const c of Object.keys(columns)) {
        assert.ok(byName.get(table)!.includes(c), `${table}.${c} exists`);
        assert.ok(CREDENTIAL_LIKE.test(c), `${table}.${c} needs no review`);
        assert.ok(!REDACTED_COLUMNS[table]?.includes(c), `${table}.${c} is redacted or reviewed, not both`);
      }
    }
    for (const [table, columns] of Object.entries(REDACTED_JSON_KEYS)) {
      for (const c of Object.keys(columns)) assert.ok(byName.get(table)!.includes(c), `${table}.${c} exists`);
    }
    for (const [table, columns] of Object.entries(DESTINATION_JSON_KEYS)) {
      assert.equal(classificationOf(table), "export", `${table} has destination keys, so it is exported`);
      for (const c of Object.keys(columns)) assert.ok(byName.get(table)!.includes(c), `${table}.${c} exists`);
    }
    for (const [table, columns] of Object.entries(REDACTED_URL_PARTS)) {
      assert.equal(classificationOf(table), "export", `${table} has URL redactions, so it is exported`);
      for (const c of columns) assert.ok(byName.get(table)!.includes(c), `${table}.${c} exists`);
    }
  });

  test("credential, session and token tables are never exported", () => {
    // Governance payloads carry whatever an action was given (gift card codes and their digests, webhook destinations): never exported.
    assert.deepEqual(REDACTED_COLUMNS.cm__gov_requests, ["execution_result", "outcome", "params"]);
    assert.deepEqual(REDACTED_COLUMNS.cm__gov_receipts, ["detail"]);
    for (const name of ["cm__shop_secrets", "cm__shop_secret_proposals", "cm__app_tokens", "cm__app_auth_codes", "cm__gov_keys", "cm__customer_tokens",
      "cm__paypal_connect_states", "cm__stripe_connect_states", "cm__login_codes", "cm__auth_codes", "cm__admin_session_revocations", "cm__content_previews", "cm__delegated_payment_tokens", "cm__outbox", "cm__provider_events"]) {
      assert.ok(EXCLUDED_TABLES[name], `${name} is excluded`);
    }
    // Any column of the schema called like a raw secret is on an excluded table or redacted.
    for (const t of tenant) {
      if (classificationOf(t.name) !== "export") continue;
      for (const c of t.columns) {
        if (/secret(?!_version)|ciphertext|password|token_sha256|access_sha256|refresh_sha256|code_sha256|key_sha256|stripe_(?:checkout_)?session_id|payment_session_id|payment_url|stripe_object_id/.test(c)) {
          assert.ok(REDACTED_COLUMNS[t.name]?.includes(c), `${t.name}.${c} is redacted`);
        }
      }
    }
  });
});

describe("canonical JSON", () => {
  test("keeps exact number text and sorts keys at every depth, numeric-looking keys included", () => {
    const text = '{"b":1,"a":{"10":12345678901234567890,"9":[1.50,{"z":null,"y":true}]},"_":"\\u00e9"}';
    assert.equal(canonicalJson(parseExact(text)), '{"_":"é","a":{"10":12345678901234567890,"9":[1.50,{"y":true,"z":null}]},"b":1}');
    assert.equal(canonicalJson(parseExact('{"n":-0.000001e10}')), '{"n":-0.000001e10}');
  });
});

describe("value scrubbing", () => {
  test("Stripe Checkout Session ids and Stripe-hosted pages are removed wherever they sit", () => {
    assert.equal(scrubString("cs_test_a1B2c3D4e5F6g7h8"), null, "a value that is only a session id is null");
    assert.equal(scrubString("cs_live_ABCDEFGH12345678"), null);
    assert.equal(scrubString("paid via cs_live_ABCDEFGH12345678."), "paid via [redacted].");
    assert.equal(scrubString("https://checkout.stripe.com/c/pay/cs_test_abcdefgh123#fidkdWxOYHwnPyd1"), null);
    assert.equal(scrubString("pay at https://checkout.stripe.com/c/pay/cs_test_abcdefgh123 today"), "pay at [redacted] today");
    assert.equal(scrubString("cs_short"), "cs_short", "a title that merely starts with cs_ stays");
    assert.equal(scrubString("docs_test_handbook2024"), "docs_test_handbook2024", "a word that merely contains cs_test_ stays");
    assert.equal(scrubString("pi_3NabcdEFGHijkl"), "pi_3NabcdEFGHijkl", "payment intents open nothing and stay");
  });

  test("URL credentials are removed from every URL in a string, and clean URLs are left byte-identical", () => {
    assert.equal(scrubString("https://u:p@hooks.example/in?token=t&page=2#access_token=x"), "https://hooks.example/in?page=2");
    assert.equal(scrubString("see https://user@cdn.example/a.png?X-Amz-Signature=abc&v=1 and more"), "see https://cdn.example/a.png?v=1 and more");
    assert.equal(scrubString("https://CDN.example/a.png?v=3"), "https://CDN.example/a.png?v=3", "unchanged text is not re-serialized");
    assert.equal(scrubString("https://x.example/page#section"), "https://x.example/page#section");
    const token = "tok" + randomBytes(8).toString("hex"), key = "key" + randomBytes(8).toString("hex"), line = randomUUID();
    assert.equal(scrubString(lineGid(token, line)), `gid://shopify/CartLine/${line}`, "a cart line gid loses its cart token");
    assert.equal(scrubString(cartGid({ token, key })), "gid://shopify/Cart/redacted", "a cart gid loses its token and key");
    const deep = scrubValue(parseExact(JSON.stringify({ a: [{ id: lineGid(token, line) }, `ref ${cartGid({ token, key })}`], n: 1, s: "cs_test_ABCDEFGH1234" })));
    const text = canonicalJson(deep);
    assert.ok(!text.includes(token) && !text.includes(key) && !text.includes("cs_test_"), text);
  });

  test("scheme-relative and root-relative URLs are scrubbed like absolute ones, and clean ones are left byte-identical", () => {
    assert.equal(scrubString("//checkout.stripe.com/c/pay/cs_test_abcdefgh123#fidkdWxOYHwnPyd1"), null, "a scheme-relative Stripe payment page is removed");
    assert.equal(scrubString("pay at //pay.stripe.com/b/abc today"), "pay at [redacted] today");
    assert.equal(scrubString("//user:pw@hooks.example.com/cb?token=secret&ok=1#sig=leak"), "//hooks.example.com/cb?ok=1");
    assert.equal(scrubString("/account/reset?token=secret&page=2#code=leak"), "/account/reset?page=2");
    assert.equal(scrubString("/checkout?token=abc&keep=1#code=secret"), "/checkout?keep=1");
    assert.equal(scrubString("/path?X-Amz-Signature=deadbeef"), "/path");
    assert.equal(scrubString('<a href="/cart?cart=tok123&x=1">go</a> or (//h.example/x?key=1)'), '<a href="/cart?x=1">go</a> or (//h.example/x');
    assert.equal(scrubString("///odd/Path?token=1&a=2"), "//odd/Path?a=2", "an odd leading slash run names a host, as a browser reads it");
    assert.equal(scrubString("/\\evil.example?token=1"), "//evil.example/");
    assert.equal(scrubString("///?token=1&a=2"), "///?a=2", "a slash run with no host still loses its credentials, path as written");
    for (const clean of ["/products/shirt", "/a#section", "/Search?q=Blue%20Shirt&page=2", "//cdn.example/a.png?v=1", "go to /a?page=2 now", "1/2?", "a/b?token=x"]) {
      assert.equal(scrubString(clean), clean, `${clean} is left as written`);
    }
  });

  test("odd leading slash runs (///, /\\, \\/, \\\\) are held to the scheme-relative authority policy", () => {
    for (const prefix of ["///", "/\\", "\\/", "\\\\", "////"]) {
      for (const host of ["checkout.stripe.com", "pay.stripe.com", "invoice.stripe.com", "Checkout.Stripe.COM", "pay.stripe.com."]) {
        assert.equal(scrubString(`${prefix}${host}/c/pay/abc#fid`), null, `${prefix}${host} is a Stripe payment page`);
        assert.equal(scrubString(`go ${prefix}${host}/b/abc now`), "go [redacted] now", `${prefix}${host} in text`);
      }
      assert.equal(scrubString(`${prefix}user:pw@hooks.example.com/cb?token=secret&name=a%20b#sig=leak`), "//hooks.example.com/cb?name=a%20b",
        `${prefix}: userinfo, token and sig are dropped, name=a%20b is kept byte for byte`);
      assert.equal(scrubString(`(${prefix}hooks.example.com/cb?key=1&q=x+y)`), "(//hooks.example.com/cb?q=x+y)", `${prefix} inside parentheses`);
      const clean = `${prefix}cdn.example/a.png?v=1&q=a%20b`;
      assert.equal(scrubString(clean), clean, `${clean} with nothing to remove is left as written`);
    }
    assert.equal(scrubString("\\\\server\\share\\file"), "\\\\server\\share\\file", "a UNC-looking path with nothing to remove is left as written");
  });

  test("kept query parameters stay byte-identical when credentials are removed beside them", () => {
    assert.equal(scrubString("https://h.example/x?q=a%20b+c&token=1&z=%41&e=&&f"), "https://h.example/x?q=a%20b+c&z=%41&e=&&f");
    assert.equal(scrubString("/search?q=Blue%20Shirt&%74oken=1&sort=price+asc"), "/search?q=Blue%20Shirt&sort=price+asc", "an encoded credential name is still found");
    assert.equal(scrubString("//h.example/x?a=%7E&Session=s#k=v"), "//h.example/x?a=%7E");
  });

  test("a delivery destination keeps only its origin", () => {
    assert.equal(destinationOrigin("https://u:p@hooks.slack.com/services/T0/B0/secretpath?x=1#y"), "https://hooks.slack.com/");
    assert.equal(destinationOrigin("http://127.0.0.1:8080/hooks/abc"), "http://127.0.0.1:8080/");
    assert.equal(destinationOrigin("not a url"), null);
    assert.deepEqual(destinationOrigin(parseExact('{"customers/redact":"https://a.example/x/secret"}')), { "customers/redact": "https://a.example/" });
  });
});

describe("file writes", () => {
  /** A FileHandle double that accepts at most `max` bytes per write, like a real short write. */
  const shortWriter = (max: number) => {
    const chunks: Buffer[] = [];
    let calls = 0;
    const handle: Writable = {
      async write(buffer, offset, length, position) {
        assert.equal(position, null);
        calls++;
        const n = Math.min(max, length);
        chunks.push(Buffer.from(buffer.subarray(offset, offset + n)));
        return { bytesWritten: n };
      },
    };
    return { handle, bytes: () => Buffer.concat(chunks), calls: () => calls };
  };

  test("writeAll loops over short writes until every byte is written", async () => {
    const manifest = Buffer.from(JSON.stringify({ format: EXPORT_FORMAT, note: "é".repeat(50), tables: [] }, null, 2) + "\n", "utf8");
    const writer = shortWriter(7);
    await writeAll(writer.handle, manifest);
    assert.ok(writer.calls() >= Math.ceil(manifest.byteLength / 7), "short writes were continued");
    assert.deepEqual(writer.bytes(), manifest, "the bytes on disk are the whole manifest");
    assert.equal(createHash("sha256").update(writer.bytes()).digest("hex"), createHash("sha256").update(manifest).digest("hex"));
    assert.equal(JSON.parse(writer.bytes().toString("utf8")).format, EXPORT_FORMAT, "manifest.json is complete JSON");
    const empty = shortWriter(1);
    await writeAll(empty.handle, Buffer.alloc(0));
    assert.equal(empty.calls(), 0);
  });

  test("writeAll refuses a write that makes no progress", async () => {
    const stuck: Writable = { write: async () => ({ bytesWritten: 0 }) };
    await assert.rejects(writeAll(stuck, Buffer.from("abc")), /no progress/);
  });
});

describe("publishing", () => {
  const snapshot = (dir: string) => Object.fromEntries(filesOf(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  /** A parent with a target holding an earlier export plus an operator file, and a staging directory holding a new export. */
  const setup = (t: { after: (fn: () => void) => void }) => {
    const parent = mkdtempSync(join(tmpdir(), "tenant-export-publish-"));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const target = join(parent, "out"), staging = join(parent, ".out.export-test");
    mkdirSync(target);
    mkdirSync(staging);
    writeFileSync(join(target, "manifest.json"), JSON.stringify({ format: EXPORT_FORMAT, orgId: randomUUID(), tables: [{ file: "cm__a.ndjson" }, { file: "cm__b.ndjson" }] }));
    writeFileSync(join(target, "cm__a.ndjson"), "old a\n");
    writeFileSync(join(target, "cm__b.ndjson"), "old b\n");
    writeFileSync(join(target, "notes.txt"), "operator notes");
    for (const f of ["cm__a.ndjson", "cm__b.ndjson", "cm__c.ndjson", "manifest.json"]) writeFileSync(join(staging, f), `new ${f}\n`);
    return { parent, target, staging, files: ["cm__a.ndjson", "cm__b.ndjson", "cm__c.ndjson", "manifest.json"] };
  };
  const sync = async (path: string) => { const { open } = await import("node:fs/promises"); const h = await open(path, "r"); try { await h.sync(); } finally { await h.close(); } };
  const failingOn = (n: number, renames: string[] = []) => {
    let calls = 0;
    return {
      rename: async (from: string, to: string) => { if (++calls === n) throw new Error(`injected rename failure ${n}`); renames.push(to); await rename(from, to); },
      syncDir: sync,
    };
  };
  const replaces = ["cm__a.ndjson", "cm__b.ndjson", "manifest.json"];

  // 3 earlier files move out, then 4 new files move in; step 7 installs manifest.json, the last file published.
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    test(`a rename failure at step ${n} of 7 publishing over an earlier export restores it exactly`, async (t) => {
      const { parent, target, staging, files } = setup(t);
      await chmod(target, 0o755);
      const before = snapshot(target);
      await assert.rejects(publishExport(staging, { path: target, existed: true, replaces }, files, failingOn(n)), /injected rename failure/);
      assert.deepEqual(snapshot(target), before, "the earlier export and the operator's file are intact");
      assert.equal(statSync(target).mode & 0o777, 0o755, "the target keeps its mode");
      assert.deepEqual(filesOf(staging), [...files].sort(), "the new export is back in staging, for the caller to remove");
      assert.deepEqual(filesOf(parent).filter((f) => f.includes("backup")), [], "no backup directory is left");
    });
  }

  test("the seventh rename installs manifest.json, and an eighth would not exist", async (t) => {
    const { target, staging, files } = setup(t);
    const renames: string[] = [];
    await publishExport(staging, { path: target, existed: true, replaces }, files, failingOn(8, renames));
    assert.equal(renames.length, 7);
    assert.equal(renames[6], join(target, "manifest.json"));
  });

  test("a sync failure after every file is placed rolls back before the backup is removed", async (t) => {
    const { parent, target, staging, files } = setup(t);
    await chmod(target, 0o755);
    const before = snapshot(target);
    const ops = { rename: (from: string, to: string) => rename(from, to), syncDir: async () => { throw new Error("injected sync failure"); } };
    await assert.rejects(publishExport(staging, { path: target, existed: true, replaces }, files, ops), /injected sync failure/);
    assert.deepEqual(snapshot(target), before, "the earlier export is restored");
    assert.equal(statSync(target).mode & 0o777, 0o755, "the target keeps its mode");
    assert.deepEqual(filesOf(staging), [...files].sort());
    assert.deepEqual(filesOf(parent).filter((f) => f.includes("backup")), [], "no backup directory is left");
  });

  test("a rename failure publishing a new target leaves no target", async (t) => {
    const { parent, staging, files } = setup(t);
    const fresh = join(parent, "fresh");
    await assert.rejects(publishExport(staging, { path: fresh, existed: false, replaces: [] }, files, failingOn(1)), /injected rename failure/);
    assert.ok(!existsSync(fresh));
    await publishExport(staging, { path: fresh, existed: false, replaces: [] }, files);
    assert.deepEqual(filesOf(fresh), [...files].sort());
    assert.ok(!existsSync(staging));
  });

  test("publishing over an earlier export replaces its files, keeps others, and cleans up", async (t) => {
    const { parent, target, staging, files } = setup(t);
    await publishExport(staging, { path: target, existed: true, replaces: ["cm__a.ndjson", "cm__b.ndjson", "manifest.json"] }, files);
    assert.deepEqual(filesOf(target), [...files, "notes.txt"].sort());
    assert.equal(readFileSync(join(target, "cm__a.ndjson"), "utf8"), "new cm__a.ndjson\n");
    assert.equal(readFileSync(join(target, "notes.txt"), "utf8"), "operator notes");
    assert.deepEqual(filesOf(parent), ["out"], "staging and backup are gone");
  });
});

describe("--force ownership of an earlier export", () => {
  const valid = () => ({
    format: EXPORT_FORMAT, orgId: randomUUID(), exportedAt: "2030-01-01T00:00:00.000Z",
    tables: [{ name: "cm__a", file: "cm__a.ndjson", rowCount: 1, sha256: sha256("a") }, { name: "cm__b", file: "cm__b.ndjson", rowCount: 0, sha256: sha256("") }],
  });
  /** A directory holding `manifest` as manifest.json, its two table files and an operator file. */
  const dirWith = (t: { after: (fn: () => void) => void }, manifest: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "tenant-export-owner-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(dir, "cm__a.ndjson"), "a");
    writeFileSync(join(dir, "cm__b.ndjson"), "");
    writeFileSync(join(dir, "notes.txt"), "operator notes");
    return dir;
  };
  const refused = async (dir: string, why: string) => {
    const before = Object.fromEntries(filesOf(dir).map((f) => [f, lstatSync(join(dir, f)).isSymbolicLink() ? "symlink" : readFileSync(join(dir, f), "utf8")]));
    await assert.rejects(priorExportFiles(dir, filesOf(dir)), (e: unknown) => e instanceof TenantExportError && e.code === "output_not_export", why);
    assert.deepEqual(Object.fromEntries(filesOf(dir).map((f) => [f, lstatSync(join(dir, f)).isSymbolicLink() ? "symlink" : readFileSync(join(dir, f), "utf8")])), before, `${why}: untouched`);
  };

  test("a complete manifest's files are the ones replaced, operator files stay", async (t) => {
    const dir = dirWith(t, valid());
    assert.equal(manifestProblem(valid()), null);
    assert.deepEqual(await priorExportFiles(dir, filesOf(dir)), ["manifest.json", "cm__a.ndjson", "cm__b.ndjson"]);
  });

  const broken: [string, (m: ReturnType<typeof valid>) => unknown][] = [
    ["a filename-only descriptor", (m) => ({ ...m, tables: [{ file: "cm__a.ndjson" }, m.tables[1]] })],
    ["a descriptor missing sha256", (m) => ({ ...m, tables: [{ ...m.tables[0], sha256: undefined }, m.tables[1]] })],
    ["an uppercase sha256", (m) => ({ ...m, tables: [{ ...m.tables[0], sha256: m.tables[0].sha256.toUpperCase() }, m.tables[1]] })],
    ["a descriptor missing rowCount", (m) => ({ ...m, tables: [{ ...m.tables[0], rowCount: undefined }, m.tables[1]] })],
    ["a negative rowCount", (m) => ({ ...m, tables: [{ ...m.tables[0], rowCount: -1 }, m.tables[1]] })],
    ["a fractional rowCount", (m) => ({ ...m, tables: [{ ...m.tables[0], rowCount: 1.5 }, m.tables[1]] })],
    ["an unsafe rowCount", (m) => ({ ...m, tables: [{ ...m.tables[0], rowCount: 2 ** 53 }, m.tables[1]] })],
    ["a string rowCount", (m) => ({ ...m, tables: [{ ...m.tables[0], rowCount: "1" }, m.tables[1]] })],
    ["a descriptor missing name", (m) => ({ ...m, tables: [{ ...m.tables[0], name: undefined }, m.tables[1]] })],
    ["a name that is not a table", (m) => ({ ...m, tables: [{ ...m.tables[0], name: "../a", file: "../a.ndjson" }, m.tables[1]] })],
    ["a duplicate name", (m) => ({ ...m, tables: [m.tables[0], { ...m.tables[0] }, m.tables[1]] })],
    ["a file that is not <name>.ndjson", (m) => ({ ...m, tables: [{ ...m.tables[0], file: "cm__b.ndjson" }, m.tables[1]] })],
    ["a file outside the export", (m) => ({ ...m, tables: [{ ...m.tables[0], file: "../keep.txt" }, m.tables[1]] })],
    ["a missing exportedAt", (m) => ({ ...m, exportedAt: undefined })],
    ["an exportedAt that is not ISO-8601", (m) => ({ ...m, exportedAt: "yesterday" })],
    ["an orgId that is not a UUID", (m) => ({ ...m, orgId: "shop-1" })],
    ["another format", (m) => ({ ...m, format: "someone.else.v1" })],
    ["tables that is not an array", (m) => ({ ...m, tables: {} })],
    ["a table descriptor that is not an object", (m) => ({ ...m, tables: [null, m.tables[1]] })],
    ["a manifest that is an array", () => []],
  ];
  for (const [why, mutate] of broken) {
    test(`${why} is refused with output_not_export`, async (t) => {
      const manifest = JSON.parse(JSON.stringify(mutate(valid()) ?? null));
      assert.notEqual(manifestProblem(manifest), null, why);
      await refused(dirWith(t, manifest), why);
    });
  }

  test("a listed file that is a symbolic link or a directory is refused", async (t) => {
    const outside = mkdtempSync(join(tmpdir(), "tenant-export-outside-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "victim"), "not an export");
    const linked = dirWith(t, valid());
    rmSync(join(linked, "cm__a.ndjson"));
    symlinkSync(join(outside, "victim"), join(linked, "cm__a.ndjson"));
    await refused(linked, "a symlinked table file");
    assert.equal(readFileSync(join(outside, "victim"), "utf8"), "not an export");
    const nested = dirWith(t, valid());
    rmSync(join(nested, "cm__b.ndjson"));
    mkdirSync(join(nested, "cm__b.ndjson"));
    await assert.rejects(priorExportFiles(nested, filesOf(nested)), (e: unknown) => e instanceof TenantExportError && e.code === "output_not_export");
    assert.ok(statSync(join(nested, "cm__b.ndjson")).isDirectory());
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------

type Seeded = { orgId: string; handle: string; title: string; email: string; secrets: string[] };

async function seedTenant(db: Parameters<typeof seedShop>[0], tag: string): Promise<Seeded> {
  const { orgId } = await seedShop(db);
  const handle = `${tag}-shop-${randomBytes(3).toString("hex")}`;
  const title = `${tag} Exclusive Product ${randomBytes(3).toString("hex")}`;
  const email = `${tag}.${randomBytes(3).toString("hex")}@${tag}.example`;
  const storefront = `cmpub_${randomBytes(24).toString("base64url")}`;
  await db.update(shops).set({ handle, myshopifyDomain: `${handle}.myshopify.com`, storefrontTokenSha256: sha256(storefront), privateStorefrontTokenSha256: sha256(`pvt${storefront}`) })
    .where(eq(shops.orgId, orgId));
  await db.update(products).set({ title }).where(eq(products.orgId, orgId));
  await db.insert(shopDomains).values([{ orgId, host: `www.${handle}.example`, verified: true }, { orgId, host: `pending.${handle}.example`, verified: false }]);

  const settingSecret = `SETTING-SECRET-${tag}-${randomBytes(8).toString("hex")}`;
  // A storefront webhook destination with a credential in each place one hides: userinfo, a path segment, the query and the fragment.
  const sfUser = `sfuser${randomBytes(4).toString("hex")}`, sfPass = `sfpass${randomBytes(6).toString("hex")}`;
  const sfPath = `sfpath${randomBytes(8).toString("hex")}`, sfQuery = `sfquery${randomBytes(6).toString("hex")}`, sfFrag = `sffrag${randomBytes(6).toString("hex")}`;
  const settings = {
    "urls.publicUrl": `https://api.${handle}.example`, "email.senderName": `${tag} sender`, "stripe.secretKey": settingSecret,
    "webhooks.storefrontUrl": `https://${sfUser}:${sfPass}@sf.${handle}.example/api/revalidate/${sfPath}?secret=${sfQuery}#${sfFrag}`,
  };
  await db.insert(shopSettingsRows).values({ orgId, settings }).onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings } });
  const ciphertext = `CIPHERTEXT-${tag}-${randomBytes(12).toString("hex")}`;
  await db.insert(shopSecrets).values({ orgId, name: "stripe.secretKey", keyId: "k1", ciphertext });
  const proposal = `PROPOSAL-${tag}-${randomBytes(12).toString("hex")}`;
  await db.insert(shopSecretProposals).values({ orgId, ref: randomUUID(), name: "stripe.webhookSecret", keyId: "k1", ciphertext: proposal });

  const customerId = randomUUID();
  await db.insert(customers).values({ orgId, id: customerId, legacyId: 7001n, email, firstName: `${tag}first` });
  await db.insert(customerSegments).values({
    orgId, name: "Tagged", queryAst: { combinator: "all", predicates: [{ field: "tag", op: "has", value: tag }] },
  });
  const staff = await createKey(db, { orgId, kind: "person", role: "owner", display: `${tag} owner` });

  const appId = randomUUID(), installationId = randomUUID();
  const compliancePath = `compliance${randomBytes(8).toString("hex")}`;
  await db.insert(apps).values({ orgId, id: appId, legacyId: 1n, kind: "custom", title: `${tag} app`, handle: `${tag}-app`, clientId: randomUUID(), createdBy: "Owner",
    complianceUrls: { "customers/redact": `https://apps.${handle}.example/hooks/${compliancePath}` } });
  await db.insert(appInstallations).values({ orgId, id: installationId, legacyId: 1n, appId, installedBy: "Owner" });
  const appToken = `shpat_${randomBytes(16).toString("hex")}`;
  await db.insert(appTokens).values({ orgId, id: randomUUID(), installationId, tokenSha256: sha256(appToken), kind: "offline" });

  const clientSecret = `client-secret-${randomBytes(12).toString("hex")}`;
  const clientId = `${tag}-client-${randomBytes(4).toString("hex")}`;
  await db.insert(customerAccountClients).values({ orgId, id: randomUUID(), clientId, clientSecretSha256: sha256(clientSecret), redirectUris: [`https://${handle}.example/cb`] });
  const access = `access-${randomBytes(12).toString("hex")}`, refresh = `refresh-${randomBytes(12).toString("hex")}`;
  const later = new Date(Date.now() + 3_600_000);
  await db.insert(customerTokens).values({ orgId, id: randomUUID(), sessionId: randomUUID(), customerId, clientId, accessSha256: sha256(access), refreshSha256: sha256(refresh), accessExpiresAt: later, refreshExpiresAt: later });
  const loginCode = `${randomBytes(4).toString("hex")}`;
  await db.insert(loginCodes).values({ orgId, id: randomUUID(), email, codeSha256: sha256(loginCode), expiresAt: later });

  const cartToken = `cart-token-${randomBytes(10).toString("hex")}`, cartKey = `cart-key-${randomBytes(10).toString("hex")}`;
  const cartId = randomUUID();
  // Stripe Checkout Session ids, payment links and their aliases: bearer references to the buyer's receipt and payment page.
  const session = (n: number) => `cs_test_${tag}${n}${randomBytes(12).toString("hex")}`;
  const [sessCart, sessCheckout, sessOrder, sessTxn, sessObject, sessDraft, sessDraftUrl, oddSess] = [1, 2, 3, 4, 5, 6, 7, 9].map(session);
  // Relative URLs, as src/content/redirects.ts accepts and stores them: scheme-relative to a Stripe payment page and to a hook with credentials,
  // and root-relative with a credential in the query and fragment. The same URLs also sit nested in a JSON column.
  const relSess = session(8), relUser = `reluser${randomBytes(4).toString("hex")}`, relPass = `relpass${randomBytes(6).toString("hex")}`;
  const relToken = `reltoken${randomBytes(6).toString("hex")}`, relSig = `relsig${randomBytes(6).toString("hex")}`;
  const resetToken = `resettoken${randomBytes(6).toString("hex")}`, resetCode = `resetcode${randomBytes(6).toString("hex")}`;
  const relative = {
    stripe: `//checkout.stripe.com/c/pay/${relSess}#fidkdWxOYHwnPyd1`,
    hook: `//${relUser}:${relPass}@hooks.${tag}.example/cb?token=${relToken}&ok=1#sig=${relSig}`,
    reset: `/account/reset?token=${resetToken}&page=2#code=${resetCode}`,
  };
  // Odd leading slash runs a browser also reads as a host: each Stripe payment host, and a hook with userinfo, a token and a signed fragment.
  const oddPay = `oddpay${randomBytes(6).toString("hex")}`, oddInvoice = `oddinvoice${randomBytes(6).toString("hex")}`;
  const oddPrefixes = ["///", "/\\", "\\/", "\\\\"];
  const oddStripe = oddPrefixes.flatMap((p) => [
    `${p}checkout.stripe.com/c/pay/${oddSess}#fidkdWxOYHwnPyd1`,
    `${p}Pay.Stripe.com/b/${oddPay}`,
    `${p}invoice.stripe.com./i/acct_1/${oddInvoice}`,
  ]);
  const oddHooks = oddPrefixes.map((p) => `${p}${relUser}:${relPass}@hooks.${tag}.example/cb?token=${relToken}&name=a%20b#sig=${relSig}`);
  await db.insert(urlRedirects).values([
    { orgId, id: randomUUID(), legacyId: 1n, path: "/old-pay", target: relative.stripe },
    { orgId, id: randomUUID(), legacyId: 2n, path: "/old-hook", target: relative.hook },
    { orgId, id: randomUUID(), legacyId: 3n, path: `/old-reset?token=${resetToken}&page=2`, target: relative.reset },
    ...oddStripe.map((target, i) => ({ orgId, id: randomUUID(), legacyId: BigInt(10 + i), path: `/odd-pay-${String(i).padStart(2, "0")}`, target })),
    ...oddHooks.map((target, i) => ({ orgId, id: randomUUID(), legacyId: BigInt(30 + i), path: `/odd-hook-${i}`, target })),
  ]);
  await db.insert(carts).values({ orgId, id: cartId, token: cartToken, keySha256: sha256(cartKey), currency: "CAD", buyerEmail: email,
    attributes: [{ key: "ref", value: `paid with ${sessCart}` }, { key: "cart", value: cartGid({ token: cartToken, key: cartKey }) }] });
  await db.insert(checkouts).values({ orgId, id: randomUUID(), cartId, cartVersion: 1, currency: "CAD", subtotalMinor: 1000n, lines: [{ sessionId: sessCheckout }],
    stripeSessionId: sessCheckout, checkoutHandle: `private-checkout-${tag}`, expiresAt: later });
  await db.insert(schema.checkoutBlocks).values({ orgId, blocks: [
    { endpointUrl: "https://private-user:private-pass@blocks.example/private-path?q=private-query", title: "Keep" },
  ] });
  const method = { orgId, customerId, stripeCustomerId: `cus_${tag}`, providerPaymentMethodId: `private-method-${tag}`, stripePaymentMethodId: `pm_private-card-${tag}` };
  await db.insert(schema.customerPaymentMethods).values({ ...method, id: randomUUID(), brand: "visa", last4: "4242",
    expMonth: 1, expYear: 2030, createdAt: new Date(), updatedAt: new Date(), providerMandateRef: "private-mandate",
    networkTxId: "private-network", schemeRef: "private-scheme" });
  await db.insert(schema.subscriptionContracts).values({ ...method, stripeSubscriptionId: `sub_${tag}`, id: randomUUID(), legacyId: 1n, status: "cancelled", currency: "CAD",
    billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [] });
  const orderId = randomUUID();
  await db.insert(orders).values({ orgId, id: orderId, legacyId: 9001n, number: 1001, currency: "CAD", subtotalMinor: 1000n, totalMinor: 1000n, stripeAmountTotalMinor: 1000n,
    financialStatus: "paid", stripeCheckoutSessionId: sessOrder, placedAt: new Date(), email });
  // An order settled with no payment intent: its transaction names the Checkout Session as stripe_object_id.
  await db.insert(paymentTransactions).values({ orgId, id: randomUUID(), orderId, kind: "sale", status: "succeeded", amountMinor: 1000n, currency: "CAD",
    stripeObjectId: sessObject, stripeSessionId: sessTxn, providerEventId: `evt_${randomBytes(6).toString("hex")}` });
  await db.insert(draftOrders).values({ orgId, id: randomUUID(), legacyId: 9101n, number: 1, currency: "CAD", stripeCheckoutSessionId: sessDraft,
    paymentUrl: `https://checkout.stripe.com/c/pay/${sessDraftUrl}#fidkdWxOYHwnPyd1`, lines: [] });
  // An agent checkout canceled with the cart's lines frozen in its snapshot: each line id is a CartLine gid that names the cart token.
  const lineId = randomUUID();
  await db.insert(agentCheckouts).values({ orgId, id: randomUUID(), cartId, protocol: "acp", keySha256: sha256(`agent-${cartKey}`), status: "canceled",
    expiresAt: later,
    metadata: { cart: cartGid({ token: cartToken, key: cartKey }), links: { nested: [relative.stripe, `see ${relative.hook} and (${relative.reset})`],
      odd: [...oddStripe, ...oddHooks.map((h, i) => (i % 2 ? h : `see ${h} now`))] } },
    canceledSnapshot: { currency: "CAD", line_items: [{ id: lineGid(cartToken, lineId), quantity: 1, unit_amount: 1000 }], totals: [{ type: "total", amount: 1000 }] } });
  const giftCode = `GIFT${randomBytes(6).toString("hex").toUpperCase()}`;
  await db.insert(giftCards).values({ orgId, id: randomUUID(), legacyId: 501n, codeSha256: sha256(giftCode), lastCharacters: giftCode.slice(-4), currency: "CAD", initialMinor: 5000n, balanceMinor: 5000n, issuedBy: "test" });
  // Governed requests as src/giftcards/admin.ts and src/events/routes.ts store them: a gift card's code digest and sealed code, a webhook destination.
  const sealed = `SEALED-${randomBytes(12).toString("hex")}`, govHookPass = `govpass${randomBytes(6).toString("hex")}`, govHookPath = `govpath${randomBytes(6).toString("hex")}`;
  const govRow = (action: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    orgId, id: randomUUID(), action, params, paramsSha256: sha256(JSON.stringify(params)), movesMoney: false, level: 1, requester: { kind: "person", id: "owner" },
    requesterId: "owner", idempotencyKey: randomUUID(), status: "executed" as const, executor: "commerce" as const, reason: "test", expiresAt: later, ...extra,
  });
  await db.insert(govRequests).values([
    govRow("cm.gift_card.issue", { plan: { codeSha256: sha256(giftCode), sealedCode: sealed, lastCharacters: giftCode.slice(-4), initialMinor: "5000" } },
      { outcome: { code: giftCode }, executionResult: { codeSha256: sha256(giftCode) } }),
    govRow("cm.webhook.subscribe", { webhookSubscription: { callbackUrl: `https://u:${govHookPass}@gov.${handle}.example/hooks/${govHookPath}?token=${govHookPass}` } }),
  ]);
  await db.insert(outbox).values({ orgId, id: randomUUID(), topic: "customers/create", payload: { login: `OUTBOX-${loginCode}` } });
  const hookUser = `hookuser${randomBytes(4).toString("hex")}`, hookPass = `hookpass${randomBytes(6).toString("hex")}`, hookToken = `hooktoken${randomBytes(6).toString("hex")}`;
  await db.insert(webhookSubscriptions).values({ orgId, id: randomUUID(), legacyId: 1n, topic: "orders/create", callbackUrl: `https://${hookUser}:${hookPass}@hooks.${handle}.example/in?token=${hookToken}#f` });

  return {
    orgId, handle, title, email,
    secrets: [oddSess, oddPay, oddInvoice, relSess, relUser, relPass, relToken, relSig, resetToken, resetCode, sfUser, sfPass, sfPath, sfQuery, sfFrag, compliancePath, sessCart, sessCheckout, sessOrder, sessTxn, sessObject, sessDraft, sessDraftUrl, sealed, govHookPass, govHookPath, cartKey, settingSecret, ciphertext, proposal, staff.key, hashKey(staff.key), appToken, sha256(appToken), clientSecret, sha256(clientSecret), access, sha256(access),
      refresh, sha256(refresh), sha256(loginCode), hookUser, hookPass, hookToken, `OUTBOX-${loginCode}`, cartToken, sha256(cartKey), giftCode, sha256(giftCode), storefront, sha256(storefront), sha256(`pvt${storefront}`)],
  };
}

const filesOf = (dir: string) => readdirSync(dir).sort();
const read = (dir: string) => Object.fromEntries(filesOf(dir).map((f) => [f, readFileSync(join(dir, f))]));
const manifestOf = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const snapshotOf = (dir: string) => Object.fromEntries(filesOf(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));

describe("two-shop export against Postgres", () => {
  test("exports only the shop's own rows, no secrets, byte-identical across runs and roles, with checked refusals", async (t) => {
    const { admin, app, role } = await restrictedTestDatabase(t, "tenant_export");
    const db = admin.db;
    // Test templates load migrations without the deploy ledger; give this database one, as scripts/lib/migrate.ts keeps it.
    await admin.pool.query(`create table if not exists base.cm__schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now());
      insert into base.cm__schema_migrations (name, checksum) values ('0846_platform_apps.sql', repeat('a', 64)), ('0847_apps_platform_app_ux.sql', repeat('b', 64)),
        ('loyalty/0003_reversals.sql', repeat('c', 64)) on conflict do nothing;
      grant select on base.cm__schema_migrations to ${role}`);
    const a = await seedTenant(db, "alpha");
    const b = await seedTenant(db, "bravo");
    const disabled = await seedTenant(db, "charlie");
    await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, disabled.orgId));

    const work = mkdtempSync(join(tmpdir(), "tenant-export-test-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const out = (name: string) => join(work, name);

    // As the owner (row-level security bypassed) and as the restricted login (forced policies): the same bytes.
    const policy = await app.pool.query("select row_security_active('base.cm__customers') as active, (select relforcerowsecurity from pg_class where oid = 'base.cm__customers'::regclass) as forced");
    assert.deepEqual(policy.rows, [{ active: true, forced: true }], "the restricted login is subject to forced row-level security");
    const owner = await exportTenant(db, { orgId: a.orgId, outDir: out("owner"), batchSize: 2 });
    const restricted = await exportTenant(app.db, { orgId: a.orgId, outDir: out("restricted") });
    const again = await exportTenant(app.db, { orgId: a.orgId, outDir: out("again"), now: () => new Date("2030-01-01T00:00:00Z") });
    const ndjson = (dir: string) => Object.fromEntries(Object.entries(read(dir)).filter(([f]) => f.endsWith(".ndjson")));
    assert.deepEqual(ndjson(out("restricted")), ndjson(out("owner")), "the restricted login sees exactly what the owner sees");
    assert.deepEqual(ndjson(out("again")), ndjson(out("restricted")), "an unchanged shop exports byte-identical files");
    assert.deepEqual(again.manifest.tables, restricted.manifest.tables, "and identical per-table digests");
    assert.deepEqual(owner.manifest.tables, restricted.manifest.tables);
    assert.equal(again.manifest.exportedAt, "2030-01-01T00:00:00.000Z");

    // The manifest describes the files on disk exactly.
    const dir = out("restricted");
    const manifest = manifestOf(dir);
    assert.equal(manifest.format, EXPORT_FORMAT);
    assert.equal(manifest.orgId, a.orgId);
    assert.equal(manifest.handle, a.handle);
    assert.equal(manifest.myshopifyDomain, `${a.handle}.myshopify.com`);
    assert.equal(manifest.disabled, false);
    assert.equal(manifest.schemaVersion, "0847_apps_platform_app_ux.sql", "the newest core migration in the ledger");
    assert.deepEqual(filesOf(dir), [...manifest.tables.map((x) => x.file), "manifest.json"].sort());
    for (const table of manifest.tables) {
      const bytes = readFileSync(join(dir, table.file));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), table.sha256, table.file);
      const lines = bytes.toString("utf8").split("\n");
      assert.equal(lines.pop(), "", `${table.file} ends with a newline or is empty`);
      assert.equal(lines.length, table.rowCount, table.file);
      for (const line of lines) {
        const row = JSON.parse(line) as Record<string, unknown>;
        assert.equal(row.org_id, a.orgId, `${table.file} holds only the exported shop's rows`);
        assert.equal(canonicalJson(parseExact(line)), line, `${table.file} rows are canonical`);
        for (const c of REDACTED_COLUMNS[table.name] ?? []) assert.ok(!(c in row), `${table.name}.${c} is redacted`);
      }
      // Every row of the shop in that table, and no other.
      const { rows } = await admin.pool.query(`select count(*)::int as n from base."${table.name}" where org_id = $1`, [a.orgId]);
      assert.equal(table.rowCount, rows[0].n, `${table.name} row count`);
    }
    const exportedNames = manifest.tables.map((x) => x.name);
    for (const name of EXPORT_TABLES) assert.ok(exportedNames.includes(name), `${name} has a file`);
    for (const name of MODULE_EXPORT_TABLES) assert.ok(exportedNames.includes(name), `${name} (installed module) has a file`);
    for (const name of Object.keys(EXCLUDED_TABLES)) assert.ok(!exportedNames.includes(name), `${name} is not exported`);
    assert.deepEqual(manifest.excludedTables.map((x) => x.name), Object.keys(EXCLUDED_TABLES).sort());
    const count = (name: string) => manifest.tables.find((x) => x.name === name)!.rowCount;
    assert.equal(count("cm__shops"), 1);
    assert.equal(count("cm__domains"), 2);
    assert.equal(count("cm__customers"), 1);
    assert.equal(count("cm__customer_segments"), 1);
    const segment = JSON.parse(readFileSync(join(dir, "cm__customer_segments.ndjson"), "utf8"));
    assert.deepEqual(segment.query_ast, { combinator: "all", predicates: [{ field: "tag", op: "has", value: "alpha" }] });
    assert.equal(count("cm__products"), 1);
    assert.equal(count("cm__variants"), 2);
    assert.equal(count("cm__apps"), 1);
    const shopRow = JSON.parse(readFileSync(join(dir, "cm__shops.ndjson"), "utf8"));
    assert.equal(shopRow.handle, a.handle);
    const settingsRow = JSON.parse(readFileSync(join(dir, "cm__shop_settings.ndjson"), "utf8"));
    assert.equal(settingsRow.settings["email.senderName"], "alpha sender", "public settings are exported");
    assert.ok(!("stripe.secretKey" in settingsRow.settings), "a secret name in the settings object is removed");
    const hook = JSON.parse(readFileSync(join(dir, "cm__webhook_subscriptions.ndjson"), "utf8"));
    assert.equal(hook.callback_url, `https://hooks.${a.handle}.example/`, "a callback URL keeps only its origin");
    assert.equal(settingsRow.settings["webhooks.storefrontUrl"], `https://sf.${a.handle}.example/`, "the storefront webhook keeps only its origin");
    const appRow = JSON.parse(readFileSync(join(dir, "cm__apps.ndjson"), "utf8"));
    assert.deepEqual(appRow.compliance_urls, { "customers/redact": `https://apps.${a.handle}.example/` });
    assert.deepEqual(manifest.redactedUrlParts, {
      "cm__apps.compliance_urls": ["userinfo", "path", "query", "fragment"],
      "cm__fulfillment_services.callback_url": ["userinfo", "path", "query", "fragment"],
      "cm__reverse_deliveries.label_url": ["userinfo", "path", "query", "fragment"],
      "cm__reverse_deliveries.tracking_url": ["userinfo", "path", "query", "fragment"],
      "cm__shipping_labels.label_url": ["userinfo", "path", "query", "fragment"],
      "cm__webhook_subscriptions.callback_url": ["userinfo", "path", "query", "fragment"],
    });
    assert.deepEqual(manifest.destinationJsonKeys, { "cm__checkout_blocks.blocks": ["endpointUrl"], "cm__shop_settings.settings": ["webhooks.storefrontUrl"] });
    assert.deepEqual(manifest.urlPolicy, URL_POLICY);
    // Session ids, payment links and governance payloads: the columns are gone, and nothing of them survives elsewhere.
    const rowsIn = (name: string) => readFileSync(join(dir, `${name}.ndjson`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(count("cm__orders"), 1);
    assert.equal(count("cm__payment_transactions"), 1);
    assert.equal(count("cm__checkouts"), 1);
    assert.equal(count("cm__draft_orders"), 1);
    assert.equal(count("cm__agent_checkouts"), 1);
    assert.equal(count("cm__gov_requests"), 2);
    for (const r of rowsIn("cm__gov_requests")) for (const c of ["params", "outcome", "execution_result"]) assert.ok(!(c in r), `cm__gov_requests.${c} is redacted`);
    assert.deepEqual(rowsIn("cm__gov_requests").map((r) => r.action).sort(), ["cm.gift_card.issue", "cm.webhook.subscribe"], "governance metadata is kept");
    assert.ok(!("stripe_object_id" in rowsIn("cm__payment_transactions")[0]));
    assert.deepEqual(rowsIn("cm__checkout_blocks")[0].blocks, [{ endpointUrl: "https://blocks.example", title: "Keep" }]);
    for (const name of ["cm__checkouts", "cm__customer_payment_methods", "cm__subscription_contracts"]) {
      assert.equal(count(name), 1);
      assert.doesNotMatch(JSON.stringify(rowsIn(name)), /checkout_handle|private-/);
    }
    const [agent] = rowsIn("cm__agent_checkouts");
    assert.equal(agent.status, "canceled");
    assert.match(JSON.stringify(agent.canceled_snapshot), /gid:\/\/shopify\/CartLine\/[0-9a-f-]{36}"/, "the snapshot keeps its line ids without the cart token");
    assert.equal((agent.metadata as { cart: string }).cart, "gid://shopify/Cart/redacted");
    assert.equal((rowsIn("cm__carts")[0].attributes as { value: string }[])[0].value, "paid with [redacted]");
    // Relative URLs: the Stripe page is gone, credentials are gone, and the parameters that are not credentials survive.
    const redirects = rowsIn("cm__url_redirects").map((r) => [r.path, r.target]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    assert.deepEqual(redirects, [
      ...[0, 1, 2, 3].map((i) => [`/odd-hook-${i}`, "//hooks.alpha.example/cb?name=a%20b"]),
      ...Array.from({ length: 12 }, (_, i) => [`/odd-pay-${String(i).padStart(2, "0")}`, null]),
      ["/old-hook", "//hooks.alpha.example/cb?ok=1"],
      ["/old-pay", null],
      ["/old-reset?page=2", "/account/reset?page=2"],
    ]);
    assert.deepEqual((agent.metadata as { links: unknown }).links, {
      nested: [null, "see //hooks.alpha.example/cb?ok=1 and (/account/reset?page=2"],
      odd: [...Array(12).fill(null), ...[0, 1, 2, 3].map((i) => (i % 2 ? "" : "see ") + "//hooks.alpha.example/cb?name=a%20b" + (i % 2 ? "" : " now"))],
    },
      "the fragment ran to the closing parenthesis and is dropped with it");

    // Nothing of the other shops, and no secret of any shop, anywhere in the export.
    const all = filesOf(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    for (const other of [b, disabled]) {
      for (const marker of [other.orgId, other.handle, other.title, other.email]) assert.ok(!all.includes(marker), `no trace of another shop (${marker})`);
    }
    for (const secret of [...a.secrets, ...b.secrets]) {
      const where = filesOf(dir).filter((f) => readFileSync(join(dir, f), "utf8").includes(secret));
      assert.deepEqual(where, [], `no secret, token, code or credential hash (${secret} found in ${where.join(", ")})`);
    }
    // No Checkout Session id or Stripe-hosted payment page of any shape in any row (the manifest's policy text names the shape).
    for (const marker of [/cs_(?:test|live)_/, /(?:checkout|pay|invoice)\.stripe\.com/i]) {
      assert.deepEqual(filesOf(dir).filter((f) => f.endsWith(".ndjson") && marker.test(readFileSync(join(dir, f), "utf8"))), [], String(marker));
    }
    assert.ok(all.includes(a.title) && all.includes(a.email), "the shop's own data is there");

    // Permissions.
    for (const d of [out("owner"), out("restricted"), out("again")]) {
      assert.equal(statSync(d).mode & 0o777, 0o700, d);
      for (const f of filesOf(d)) assert.equal(statSync(join(d, f)).mode & 0o777, 0o600, `${d}/${f}`);
    }

    // Refusals: each leaves nothing behind, neither the target nor a staging directory.
    const refuses = async (code: string, options: Parameters<typeof exportTenant>[1]) => {
      const before = filesOf(work);
      await assert.rejects(exportTenant(app.db, options), (e: unknown) => e instanceof TenantExportError && e.code === code);
      assert.deepEqual(filesOf(work), before, `${code} leaves no files`);
    };
    await refuses("shop_disabled", { orgId: disabled.orgId, outDir: out("disabled") });
    await refuses("shop_not_found", { orgId: randomUUID(), outDir: out("missing") });
    await refuses("invalid_org", { orgId: "not-a-uuid", outDir: out("invalid") });
    await refuses("invalid_org", { orgId: `${a.orgId}' or true --`, outDir: out("invalid") });
    const withDisabled = await exportTenant(app.db, { orgId: disabled.orgId, outDir: out("disabled"), includeDisabled: true });
    assert.equal(withDisabled.manifest.disabled, true);
    assert.equal(withDisabled.manifest.tables.find((x) => x.name === "cm__shops")!.rowCount, 1);

    // --force replaces only a verified earlier export's files; anything else that looks like one is someone else's and is refused.
    const busy = out("busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "keep.txt"), "operator notes");
    writeFileSync(join(busy, "cm__stale.ndjson"), "{}\n");
    const refusesIn = async (code: string, why: string) => {
      const before = snapshotOf(busy);
      const parentBefore = filesOf(work);
      await assert.rejects(exportTenant(app.db, { orgId: a.orgId, outDir: busy, force: true }), (e: unknown) => e instanceof TenantExportError && e.code === code, why);
      assert.deepEqual(snapshotOf(busy), before, `${why}: nothing in the directory changed`);
      assert.deepEqual(filesOf(work), parentBefore, `${why}: no staging or backup directory is left`);
    };
    await refuses("output_not_empty", { orgId: a.orgId, outDir: busy });
    await refusesIn("output_not_export", "a *.ndjson with no manifest.json");
    rmSync(join(busy, "cm__stale.ndjson"));
    writeFileSync(join(busy, "manifest.json"), JSON.stringify({ format: "someone.else.v1", tables: [] }));
    await refusesIn("output_not_export", "a manifest.json of another format");
    writeFileSync(join(busy, "manifest.json"), "not json");
    await refusesIn("output_not_export", "a manifest.json that is not JSON");
    writeFileSync(join(busy, "manifest.json"), JSON.stringify({ format: EXPORT_FORMAT, orgId: a.orgId, exportedAt: "2030-01-01T00:00:00.000Z",
      tables: [{ name: "cm__keep", file: "../keep.txt", rowCount: 0, sha256: sha256("") }] }));
    await refusesIn("output_not_export", "a manifest.json listing a path outside the export");
    writeFileSync(join(busy, "manifest.json"), JSON.stringify({ format: EXPORT_FORMAT, orgId: a.orgId, exportedAt: "2030-01-01T00:00:00.000Z",
      tables: [{ file: "cm__keep.ndjson" }] }));
    await refusesIn("output_not_export", "a manifest.json with a filename-only table descriptor");
    rmSync(join(busy, "manifest.json"));
    await exportTenant(app.db, { orgId: a.orgId, outDir: busy, force: true });
    assert.equal(readFileSync(join(busy, "keep.txt"), "utf8"), "operator notes", "--force keeps files that are not an export's");
    assert.deepEqual(ndjson(busy), ndjson(dir));
    assert.equal(statSync(busy).mode & 0o777, 0o700);
    // Over a verified earlier export: replaced in place.
    await exportTenant(app.db, { orgId: a.orgId, outDir: busy, force: true, now: () => new Date("2031-01-01T00:00:00Z") });
    assert.equal(manifestOf(busy).exportedAt, "2031-01-01T00:00:00.000Z");
    assert.deepEqual(filesOf(busy), [...filesOf(dir), "keep.txt"].sort());
    writeFileSync(join(busy, "cm__unlisted.ndjson"), "{}\n");
    await refusesIn("output_not_export", "a *.ndjson the earlier manifest does not list");
    rmSync(join(busy, "cm__unlisted.ndjson"));

    symlinkSync(out("owner"), out("link"));
    await refuses("unsafe_output", { orgId: a.orgId, outDir: out("link"), force: true });
    assert.ok(lstatSync(out("link")).isSymbolicLink());
    await assert.rejects(exportTenant(app.db, { orgId: a.orgId, outDir: "/", force: true }), (e: unknown) => e instanceof TenantExportError && e.code === "unsafe_output");
    await assert.rejects(exportTenant(app.db, { orgId: a.orgId, outDir: ROOT, force: true }), (e: unknown) => e instanceof TenantExportError && e.code === "unsafe_output");
    await refuses("unsafe_output", { orgId: a.orgId, outDir: join(work, "no-such-parent", "x") });

    // Schema drift in the live database stops the export before anything is written.
    await admin.pool.query("create table base.cm__zz_unclassified (org_id uuid not null, id uuid primary key, api_secret text)");
    await refuses("unclassified_schema", { orgId: a.orgId, outDir: out("drift") });
    await admin.pool.query("drop table base.cm__zz_unclassified");
    await admin.pool.query("alter table base.cm__pages add column webhook_secret text");
    await refuses("unclassified_schema", { orgId: a.orgId, outDir: out("drift") });
    await admin.pool.query("alter table base.cm__pages drop column webhook_secret");

    // The CLI: success, and a refusal with exit code 2 and no output directory.
    const cli = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, "scripts/export-tenant.ts"), ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: admin.url }, encoding: "utf8",
    });
    const ok = cli("--org", a.orgId, "--out", out("cli"));
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ndjson(out("cli")), ndjson(dir));
    const missing = cli("--org", randomUUID(), "--out", out("cli-missing"));
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /shop_not_found/);
    assert.ok(!filesOf(work).includes("cli-missing"));
    assert.equal(cli("--org", a.orgId).status, 2, "--out is required");
    assert.equal(cli("--org", a.orgId, "--out", out("x"), "--bogus").status, 2, "unknown flags are refused");
  });
});
