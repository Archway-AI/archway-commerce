import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { redirectInput } from "./redirects.ts";
import { mockShop, type MockShop } from "./test-support.ts";

const csv = (...rows: string[]) => ({ csv: ["Redirect from,Redirect to", ...rows].join("\r\n") });

test("a source with dot segments is accepted, as m1/v1 accepted it", () => {
  for (const path of ["/old/../sale", "/old/./sale", "/old/%2e./sale", "/old/.%2E/sale", "/old/%2e%2e/sale", "/old/.../sale?from=../old"]) {
    assert.equal(redirectInput({ path, target: "/" }).path, path);
  }
});

test("MyShopify suffix restrictions apply to that storefront domain", () => {
  for (const path of ["/archive/shop", "/archive/services"]) {
    assert.throws(() => redirectInput({ path, target: "/" }, new Set(["test.myshopify.com"])), /reserved/i);
    assert.equal(redirectInput({ path, target: "/" }, new Set(["shop.example.com"])).path, path);
  }
  assert.throws(() => redirectInput({ path: "/old", target: "https://shop.example.com/old" }, new Set(["shop.example.com"])), /loop/i);
});

describe("redirect management", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("redirect_csv"); });
  after(async () => { await shop?.dropAll(); });

  test("governed creates and edits enforce Shopify's source paths", async () => {
    for (const path of ["/apps", "/application/old", "/cart/add", "/carts", "/orders/archive", "/services/ping", "/shop-name",
      "/products", "/collections/", "/collections/all?sort=asc", "/collections/vendors", "/collections/types",
      "/a/proxy", "/community/post", "/tools/search", "/collections/summer/red"]) {
      const result = await shop.admin("POST", "/redirects", { path, target: "/new" });
      assert.equal(result.status, 400, path);
    }
    for (const path of ["/products/old", "/collections/old", "/pages/shop-history", "/en-ca/old?ref=one"]) {
      await shop.ok("POST", "/redirects", { path, target: "/cart" }, 201);
    }
    const r = await shop.ok("POST", "/redirects", { path: "/old.html", target: "/" }, 201);
    assert.equal((await shop.admin("PATCH", `/redirects/${r.id}`, { path: "/products", expectedVersion: 1 })).status, 400);
    assert.equal((await shop.admin("PATCH", `/redirects/${r.id}`, { target: "/old", expectedVersion: 1 })).status, 400);
  });

  test("partial edits and indirect loops use the actual URL fields", async () => {
    const edited = await shop.ok("POST", "/redirects", { path: "/former", target: "/other" }, 201);
    await shop.ok("PATCH", `/redirects/${edited.id}`, { expectedVersion: 1, target: "/__redirect_input__" });
    assert.equal((await shop.admin("POST", "/redirects", { path: "/round", target: "/old/../round#again" })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/landing.html", target: "/next" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/next", target: "/landing" })).status, 400);
    const preview = await shop.ok("POST", "/redirects/preview", csv("/next,/landing"));
    assert.match(preview.rows[0].error, /loop/i);
  });

  test("an existing reserved path still resolves, is flagged, and can be repaired", async () => {
    const r = await shop.ok("POST", "/redirects", { path: "/legacy", target: "/destination" }, 201);
    await shop.pool.query("update base.cm__url_redirects set path = '/apps/legacy' where org_id = $1 and id = $2", [shop.orgId, r.id]);
    const list = await shop.ok("GET", `/redirects?id=${r.id}`);
    assert.match(list.redirects[0].warning, /reserved/i);
    const hit = await shop.gql('{ urlRedirects(first:1, query:"path:/apps/legacy") { nodes { target } } }');
    assert.deepEqual(hit.data.urlRedirects.nodes, [{ target: "/destination" }]);
    await shop.ok("PATCH", `/redirects/${r.id}`, { path: "/repaired", target: "/destination", expectedVersion: 1 });
    assert.equal((await shop.ok("GET", `/redirects?id=${r.id}`)).redirects[0].warning, null);
  });

  test("preview validates the whole file, writes nothing, and valid rows resolve after governed creation", async () => {
    await shop.ok("POST", "/redirects", { path: "/existing", target: "/one" }, 201);
    const batch = csv("/one,/two", "/two,/existing", "/ONE,/other", "relative,/x", "/cart,/x", "/existing,/x", '"/old,three",/four', "/wrong/shape,/target,extra");
    const before = (await shop.ok("GET", "/redirects")).redirects.length;
    const { rows } = await shop.ok("POST", "/redirects/preview", batch);
    assert.deepEqual(rows.map((r: { error: unknown }) => r.error === null), [true, false, false, false, false, false, true, false]);
    assert.match(rows[1].error, /loop/i);
    assert.match(rows[2].error, /duplicate/i);
    assert.match(rows[5].error, /duplicate/i);
    assert.equal((await shop.ok("GET", "/redirects")).redirects.length, before);
    for (const row of rows.filter((r: { error: unknown }) => r.error === null)) {
      await shop.ok("POST", "/redirects", { path: row.path, target: row.target }, 201);
    }
    const hit = await shop.gql('{ urlRedirects(first:1, query:"path:/old,three") { nodes { target } } }');
    assert.deepEqual(hit.data.urlRedirects.nodes, [{ target: "/four" }]);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/two", target: "/existing" })).status, 400);
  });

  test("a thousand new rows have a read-only preview with a loop beyond 32 hops", async () => {
    const batch = Array.from({ length: 1000 }, (_, i) => `/chain-${i},/chain-${(i + 1) % 1000}`);
    const { rows } = await shop.ok("POST", "/redirects/preview", csv(...batch));
    assert.equal(rows.length, 1000);
    assert.ok(rows.slice(0, -1).every((r: { error: unknown }) => r.error === null));
    assert.match(rows.at(-1).error, /loop/i);
    assert.deepEqual((await shop.ok("GET", "/redirects?q=chain-")).redirects, []);
  });

  test("search and inclusive UTC dates are applied before pagination", async () => {
    for (const [path, date] of [["/dated-1", "2025-01-02T00:00Z"], ["/dated-2", "2025-01-02T23:59:59.99Z"], ["/dated-3", "2025-01-03T00:00Z"]]) {
      const row = await shop.ok("POST", "/redirects", { path, target: "/date-target" }, 201);
      await shop.pool.query("update base.cm__url_redirects set created_at=$1 where org_id=$2 and id=$3", [date, shop.orgId, row.id]);
    }
    const url = "/redirects?q=DATE-TARGET&createdFrom=2025-01-02&createdTo=2025-01-02&limit=1";
    const first = await shop.ok("GET", url);
    assert.deepEqual(first.redirects.map((r: { path: string }) => r.path), ["/dated-1"]);
    const last = await shop.ok("GET", url + "&after=" + first.nextCursor);
    assert.deepEqual(last.redirects.map((r: { path: string }) => r.path), ["/dated-2"]);
    assert.equal(last.nextCursor, null);
    assert.equal((await shop.admin("GET", "/redirects?createdFrom=2025-02-31")).status, 400);
  });

  test("simultaneous governed creates cannot complete a cycle", async () => {
    const results = await Promise.all([
      shop.admin("POST", "/redirects", { path: "/race-a", target: "/race-b" }),
      shop.admin("POST", "/redirects", { path: "/race-b", target: "/race-a" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);
  });

  test("non-ASCII redirect loops are refused sequentially, on edit, and in CSV preview", async () => {
    await shop.ok("POST", "/redirects", { path: "/café", target: "/été" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/été", target: "/café" })).status, 400);
    const hit = await shop.gql('{ urlRedirects(first:1, query:"path:/café") { nodes { target } } }');
    assert.deepEqual(hit.data.urlRedirects.nodes, [{ target: "/été" }]);

    assert.equal((await shop.admin("POST", "/redirects", { path: "/été", target: "/caf%C3%A9" })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/cr%C3%A8me", target: "/br%C3%BBl%C3%A9e" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/brûlée", target: "/crème" })).status, 400);

    const open = await shop.ok("POST", "/redirects", { path: "/été", target: "/somewhere" }, 201);
    assert.equal((await shop.admin("PATCH", `/redirects/${open.id}`, { expectedVersion: 1, target: "/café" })).status, 400);

    assert.equal((await shop.admin("POST", "/redirects", { path: "/CAFÉ", target: "/café" })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/CAFÉ-A", target: "/été-a" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/été-a", target: "/café-a" })).status, 400);

    await shop.ok("POST", "/redirects", { path: "/caf%C3%A9/été", target: "/mixed-dest" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/mixed-dest", target: "/café/été" })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/%61bc-encoded", target: "/enc-dest" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/enc-dest", target: "/abc-encoded" })).status, 400);

    await shop.ok("POST", "/redirects", { path: "/coexist-é", target: "/coexist-x" }, 201);
    await shop.ok("POST", "/redirects", { path: "/coexist-%C3%A9", target: "/coexist-y" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/coexist-x", target: "/coexist-é" })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/branch-%C3%A9", target: "/branch-page.html" }, 201);
    await shop.ok("POST", "/redirects", { path: "/branch-é", target: "/branch-page" }, 201);
    await shop.ok("POST", "/redirects", { path: "/branch-page", target: "/branch-done" }, 201);
    await shop.ok("POST", "/redirects", { path: "/branch-page.html", target: "/branch-start" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/branch-start", target: "/branch-é" })).status, 400);
    const preview = await shop.ok("POST", "/redirects/preview", csv("/pâté,/goût", "/goût,/pâté", "/brûlée,/crème", "/coexist-x,/coexist-é", "/branch-start,/branch-é"));
    assert.equal(preview.rows[0].error, null);
    assert.match(preview.rows[1].error, /loop/i);
    assert.match(preview.rows[2].error, /loop/i);
    assert.match(preview.rows[3].error, /loop/i);
    assert.match(preview.rows[4].error, /loop/i);
  });

  test("simultaneous non-ASCII governed creates cannot complete a cycle", async () => {
    const concurrent = await Promise.all([
      shop.admin("POST", "/redirects", { path: "/élan", target: "/hôtel" }),
      shop.admin("POST", "/redirects", { path: "/hôtel", target: "/élan" }),
    ]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [201, 400]);
  });

  test("Liquid tags are accepted in paths and targets while keeping reserved-prefix and loop checks", async () => {
    const liquidPath = "/archive/liquid-{{ product.handle }}";
    const created = await shop.ok("POST", "/redirects", { path: liquidPath, target: "/new" }, 201);
    assert.equal((await shop.ok("GET", `/redirects?id=${created.id}`)).redirects[0].warning, null);

    for (const [path, target] of [
      ["/archive/{% if shop.locale == 'fr' %}ancien{% endif %}", "/new"],
      ["/products/{{ product.handle }}", "/collections/all"],
      ["/collections/{{ collection.handle }}", "/collections/all"],
      ["/a{{ suffix }}", "/new"],
      ["/liquid-target-rel", "/products/{{ product.handle }}"],
      ["/liquid-target-abs", "https://example.com/products/{{ product.handle }}"],
      ["/liquid-target-host", "https://{{ shop.domain }}/new"],
      ["/liquid-target-only", "{{ shop.url }}/new"],
    ]) {
      await shop.ok("POST", "/redirects", { path, target }, 201);
    }

    for (const [path, target] of [
      ["/apps/{{ product.handle }}", "/new"],
      ["/cart/{{ id }}", "/new"],
      ["/shop-{{ handle }}", "/new"],
      ["/a/{{ proxy }}", "/new"],
      ["/community/{{ post }}", "/new"],
      ["/tools/{{ tool }}", "/new"],
      ["/a?q={{ x }}", "/new"],
      ["/products?sort={{ x }}", "/new"],
      ["/bad-liquid-target-js", "javascript:{{ x }}"],
    ]) {
      const res = await shop.admin("POST", "/redirects", { path, target });
      assert.equal(res.status, 400, `${path} -> ${target}`);
    }

    assert.equal((await shop.admin("POST", "/redirects", { path: "/self-{{ x }}", target: "/self-{{ x }}" })).status, 400);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/new", target: liquidPath })).status, 400);
    const logicPath = "/logic/{%case x%}{%endcase%}";
    await shop.ok("POST", "/redirects", { path: logicPath, target: "/logic-next" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/logic-next", target: logicPath })).status, 400);
    await shop.ok("POST", "/redirects", { path: "/archive/a/../b/{{ x }}", target: "/dot-liquid-next" }, 201);
    assert.equal((await shop.admin("POST", "/redirects", { path: "/dot-liquid-next", target: "/archive/b/{{ x }}" })).status, 400);

    const preview = await shop.ok("POST", "/redirects/preview", csv("/promo/{{ handle }},/new", "/apps/{{ handle }},/new"));
    assert.equal(preview.rows[0].error, null);
    assert.match(preview.rows[1].error, /reserved/i);
  });

  test("inputs Shopify does not forbid are written with a list warning, and the reserved check reads the stored path", async () => {
    const cases: [path: string, target: string, warning: RegExp | null][] = [
      ["/100%-off", "/sale", /not a UTF-8 escape/],
      ["/caf%E9", "/sale", /not a UTF-8 escape/],
      ["/old page", "/new", /space/],
      ["/archive/{{ unclosed", "/new", /space/],
      ["/space-target", "/new page", /space, backslash or control character/],
      ["/a\\b", "/x", /backslash/],
      ["/\\apps/{{ x }}", "/new", /backslash/],
      ["/backslash-target", "/\\evil.example/{{ x }}", /space, backslash or control character/],
      ["/a\tb", "/x", /control character/],
      ["/trailing ", "/x", /space/],
      ["//foreign/old", "/x", /starts with \/\//],
      ["//evil.example/{{ x }}", "/new", /starts with \/\//],
      ["/old/../sale", "/x", /dot segments\. Browsers open \/sale instead/],
      ["/foo/../apps/{{ x }}", "/new", /dot segments/],
      ["/old/../sale?q={{ x }}", "/new", /dot segments/],
      ["/abs-space", "https://exa mple.com/x", /not a valid URL/],
      ["/abs-empty", "https://", /not a valid URL/],
      ["/proto-relative", "//cdn.example.com/x", /Use a full URL/],
      ["/proto-liquid", "//cdn.example/{{ x }}", /Use a full URL/],
      ["/a%2Fb", "/x", null],
      ["/%61pps/{{ x }}", "/new", null],
    ];
    for (const [path, target, warning] of cases) {
      const created = await shop.ok("POST", "/redirects", { path, target }, 201);
      const [row] = (await shop.ok("GET", `/redirects?id=${created.id}`)).redirects;
      if (warning) assert.match(row.warning, warning, path);
      else assert.equal(row.warning, null, path);
    }

    // The loop check reads these spellings without throwing, and still finds the loops they close.
    for (const [path, target] of [["/sale", "/100%-off"], ["/new", "/old page"], ["/x", "/a\\b"], ["/x", "/a/b"]]) {
      const res = await shop.admin("POST", "/redirects", { path, target });
      assert.equal(res.status, 400, `${path} -> ${target}`);
      assert.match(res.json.error, /loop/i);
    }

    const preview = await shop.ok("POST", "/redirects/preview", csv("/200%-off,/sale", "/spaced path,/new", "/apps/x,/new"));
    assert.deepEqual(preview.rows.map((r: { error: string | null }) => r.error === null), [true, true, false]);
    assert.match(preview.rows[0].warning, /not a UTF-8 escape/);
    assert.match(preview.rows[1].warning, /space/);
    assert.match(preview.rows[2].error, /reserved/);
  });

  test("listing redirects keeps m1/v1 limit handling including zero and large values", async () => {
    await shop.ok("POST", "/redirects", { path: "/limit-check", target: "/dest" }, 201);
    for (const query of ["limit=0", "limit=", "limit=-0"]) {
      const page = await shop.ok("GET", `/redirects?${query}`);
      assert.deepEqual(page, { redirects: [], nextCursor: null }, query);
    }
    for (const query of ["limit=5000", "limit=99999999999999999999", "limit=Infinity", "limit=1000.5"]) {
      const page = await shop.ok("GET", `/redirects?${query}`);
      assert.ok(page.redirects.length >= 1, query);
    }
    for (const query of ["limit=10.5", "limit=0&createdFrom=2025-02-31"]) {
      assert.equal((await shop.admin("GET", `/redirects?${query}`)).status, 400, query);
    }
  });
});
