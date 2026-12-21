// Self-check of the policy-body allowance (conformance/lib/policy-allowance.ts): it turns Shopify's recorded policy HTML into exactly
// what the engine serves for it, and it hides no other difference.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sanitizeHtml } from "../../src/admin/sanitize.ts";
import { firstDiff } from "./diff.ts";
import { oraclePath } from "./oracle.ts";
import { normaliseRecordedPolicyBody, POLICY_ALLOWANCE_FILES, POLICY_ALLOWANCE_REASONS, withPolicyBodyAllowance } from "./policy-allowance.ts";

type Policy = { body: string; handle: string; id: string; title: string; url: string } | null;
const fixturePath = (file: string) => oraclePath(`conformance/fixtures/${file}`) ?? fileURLToPath(new URL(`../fixtures/${file}`, import.meta.url));
const load = (file: string) => JSON.parse(readFileSync(fixturePath(file), "utf8")) as { response: { data: { shop: Record<string, Policy> } } };
const FILES = [...POLICY_ALLOWANCE_FILES];
const hasOracleFixtures = [...FILES, "getPage--1bdfe7a6e4.json"].every((file) => existsSync(fixturePath(file)));
/** What the engine serves for a fixture: the recording with each policy body sanitized (the seed and every write store it so). */
const served = (file: string) => {
  const want = structuredClone(load(file).response);
  for (const policy of Object.values(want.data.shop)) if (policy?.body) policy.body = sanitizeHtml(policy.body, "page");
  return want;
};

describe(
  "the getShopPolicies policy-body allowance (owner ruling 12 Dec: option 2)",
  { skip: hasOracleFixtures ? false : "requires ARCHWAY_ORACLE_DIR (recorded getShopPolicies/getPage fixtures)" },
  () => {
  test("it covers exactly the two getShopPolicies fixtures, and both still differ without it", () => {
    assert.deepEqual(FILES.sort(), ["getShopPolicies--0e8b433e8a.json", "getShopPolicies--a9b669f354.json"]);
    for (const file of FILES) assert.notEqual(firstDiff(load(file).response, served(file)), null, file);
  });

  test("normalising a recorded body gives byte for byte what the sanitizer serves, for every policy in both fixtures", () => {
    let bodies = 0;
    for (const file of FILES) for (const [field, policy] of Object.entries(load(file).response.data.shop)) {
      if (!policy?.body) continue;
      bodies++;
      assert.equal(normaliseRecordedPolicyBody(policy.body).body, sanitizeHtml(policy.body, "page"), `${file} ${field}`);
    }
    assert.ok(bodies >= 8, `${bodies} bodies`);
  });

  test("with the allowance both fixtures match what the engine serves, and each of the four reasons is used", () => {
    const used = new Set<string>();
    for (const file of FILES) {
      const { want, applied } = withPolicyBodyAllowance(file, load(file).response);
      assert.equal(firstDiff(want, served(file)), null, file);
      for (const reason of applied) used.add(reason);
    }
    assert.deepEqual([...used].sort(), Object.keys(POLICY_ALLOWANCE_REASONS).sort());
    assert.deepEqual(Object.keys(POLICY_ALLOWANCE_REASONS).sort(), ["data-mce", "rel", "relative-href", "table-border"]);
  });

  test("it does not mask any other difference in a body", () => {
    const file = FILES[0];
    const { want } = withPolicyBodyAllowance(file, load(file).response);
    const privacy = served(file).data.shop.privacyPolicy!.body;
    const MUTATIONS: [string, (s: string) => string][] = [
      ["one extra tag", (s) => s.replace("<h4>CCPA", "<p></p><h4>CCPA")],
      ["one tag dropped", (s) => s.replace("<strong>", "").replace("</strong>", "")],
      ["one character of text", (s) => s.replace("Privacy Policy", "Privacy policy")],
      ["rel missing on a link", (s) => s.replace(' rel="noopener noreferrer"', "")],
      ["target dropped", (s) => s.replace(' target="_blank"', "")],
      ["a relative href kept", (s) => s.replace("<a>", '<a href="www.allaboutcookies.org">')],
      ["an attribute added", (s) => s.replace("<h4>", '<h4 class="x">')],
      ["an entity form", (s) => s.replace("’", "&rsquo;")],
    ];
    for (const [what, mutate] of MUTATIONS) {
      const got = served(file);
      const changed = mutate(privacy);
      assert.notEqual(changed, privacy, `the mutation "${what}" changed nothing`);
      got.data.shop.privacyPolicy!.body = changed;
      assert.notEqual(firstDiff(want, got), null, what);
    }
  });

  test("it touches only the body: titles, handles, urls and ids are compared as recorded", () => {
    const file = FILES[0];
    const { want } = withPolicyBodyAllowance(file, load(file).response);
    for (const field of ["title", "handle", "url", "id"] as const) {
      const got = served(file);
      got.data.shop.refundPolicy![field] += "x";
      assert.notEqual(firstDiff(want, got), null, field);
    }
  });

  test("it applies to no other fixture, and leaves no difference outside its four reasons", () => {
    const page = JSON.parse(readFileSync(fixturePath("getPage--1bdfe7a6e4.json"), "utf8")).response;
    assert.deepEqual(withPolicyBodyAllowance("getPage--1bdfe7a6e4.json", page), { want: page, applied: [] });
    // An attribute outside the four (style) is not normalised: a recorded body with one still differs from what is served.
    const body = `<p style="color:red">x <a href="/a" target="_blank">y</a></p>`;
    assert.notEqual(normaliseRecordedPolicyBody(body).body, sanitizeHtml(body, "page"));
  });
});

// The tests above change the ENGINE side, so they show the comparison catches a difference; they do not limit the REWRITE. These call
// the allowance on a RECORDED-side object and require it to come back unchanged, so a widened rewrite fails here (S4-R4 mutations M1-M10).
describe("the allowance rewrites nothing on the recorded side beyond its four differences", () => {
  const LISTED = "getShopPolicies--0e8b433e8a.json";
  const recorded = (body: string, extra: Record<string, string> = {}) => ({
    data: { shop: { p: { body, title: "Privacy policy", handle: "privacy-policy", url: "https://x.test/policies/privacy-policy", id: "gid://shopify/ShopPolicy/1", ...extra } } },
  });
  const unchanged = (file: string, want: unknown, what: string) => {
    const before = structuredClone(want);
    const { want: after, applied } = withPolicyBodyAllowance(file, want);
    assert.deepEqual(after, before, what);
    assert.deepEqual(applied, [], `${what}: no reason used`);
    assert.deepEqual(want, before, `${what}: the input is not changed in place`);
  };

  test("an attribute or element outside the four comes through unchanged on a listed file", () => {
    const BODIES: [string, string][] = [
      ["border on a non-table element (M1)", `<td border="1">x</td><p border="1">y</p>`],
      ["a relative href with a slash keeps its href (M2)", `<p><a href="/x">x</a> <a href="/y" target="_blank">y</a></p>`],
      ["another data-* attribute (M3)", `<p data-foo="1">x</p><span data-mce-other="1">y</span>`],
      ["a link with any other attribute gets no rel (M5)", `<a href="/x" class="c">x</a><a href="https://x.test/a" class="c">a</a>` +
        `<a href="mailto:a@b.test" title="t">m</a><a href="https://x.test/b" target="_blank" class="c">b</a><a href="www.x.org" class="c">w</a>`],
      ["class on a link and on a table cell (M8)", `<table><tbody><tr><td class="c">x</td></tr></tbody></table><p class="c">y</p>`],
      ["an uppercase tag (M10)", `<A href="/x">x</A><A href="https://x.test/a">a</A><A href="mailto:a@b.test">m</A><A href="www.x.org">w</A>` +
        `<TABLE border="1"><tr><td>y</td></tr></TABLE>`],
      ["style (M6) and other attributes on a table (M7)", `<p style="color:red">x</p><table summary="s"><tr><td>y</td></tr></table>`],
    ];
    for (const [what, body] of BODIES) unchanged(LISTED, recorded(body), what);
    // A relative href that is not www.: dropped only if it is the www. form.
    unchanged(LISTED, recorded(`<a href="files/x.pdf">x</a>`), "a relative href without a slash that is not www. (M2)");
  });

  test("a file not on the list is not rewritten, though its shop has policy bodies and titles the rewrite would change (M4)", () => {
    for (const file of ["getShopPolicies--0000000000.json", "getPage--1bdfe7a6e4.json", "getShopPolicies--0e8b433e8a.json.bak"]) {
      unchanged(file, recorded(`<p data-mce-fragment="1"><a href="mailto:a@b.test">x</a></p>`, { title: `<a href="mailto:a@b.test">t</a>` }), file);
    }
  });

  test("only the body is rewritten: a title, handle or url that the rewrite would change is left as recorded (M9)", () => {
    const link = `<a href="mailto:a@b.test" data-mce-fragment="1">t</a>`;
    const want = recorded(`<p>x</p>`, { title: link, handle: link, url: link });
    unchanged(LISTED, want, "every field but body");
  });

  test("the four rewrites do happen, on both listed files, and only those", () => {
    for (const file of POLICY_ALLOWANCE_FILES) {
      const body = `<p data-mce-fragment="1">a <a href="https://x.test/a" target="_blank">x</a> <a href="mailto:a@b.test">m</a> ` +
        `<a href="www.allaboutcookies.org" target="_blank">c</a></p><table border="solid black" data-mce-fragment="1"><tbody><tr><td>t</td></tr></tbody></table>`;
      const { want, applied } = withPolicyBodyAllowance(file, recorded(body));
      assert.equal((want as ReturnType<typeof recorded>).data.shop.p.body,
        `<p>a <a href="https://x.test/a" target="_blank" rel="noopener noreferrer">x</a> <a href="mailto:a@b.test" rel="noopener noreferrer">m</a> ` +
        `<a>c</a></p><table><tbody><tr><td>t</td></tr></tbody></table>`, file);
      assert.deepEqual([...applied].sort(), ["data-mce", "rel", "relative-href", "table-border"], file);
      assert.equal((want as ReturnType<typeof recorded>).data.shop.p.title, "Privacy policy");
    }
  });
});
