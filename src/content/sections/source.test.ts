// Contract tests for the content port: the same behaviour from the Archway adapter (real tables) and the Studio stub (an in-memory Studio).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../test-support.ts";
import type { MockShop } from "../test-support.ts";
import { seedSections } from "./seed.ts";
import { archwayContentSource } from "./source.ts";
import type { ContentKind, ContentSource } from "./source.ts";
import { fakeStudio, studioContentSource, studioStatus, toArchwayArticle, toArchwayPage } from "./studio.ts";
import type { StudioPage, StudioPost } from "./studio.ts";

type Fixture = { source: ContentSource; ref: { kind: ContentKind; id: string }; version: () => Promise<number | null>; run: <T>(f: (tx: never) => Promise<T>) => Promise<T> };

/** What every adapter must do, for the kind it is handed. `ref` names a published item. */
function contract(label: string, make: () => Promise<Fixture>, cleanup: () => Promise<void>) {
  describe(`ContentSource contract: ${label}`, () => {
    let f: Fixture;
    before(async () => { f = await make(); });
    after(cleanup);

    test("list shows the item as published, and filters by kind and status", async () => {
      const all = await f.run((db) => f.source.list(db as never, "org"));
      assert.ok(all.some((i) => i.id === f.ref.id && i.status === "published"));
      assert.ok((await f.run((db) => f.source.list(db as never, "org", { kind: f.ref.kind }))).every((i) => i.kind === f.ref.kind));
      assert.equal((await f.run((db) => f.source.list(db as never, "org", { status: "draft" }))).some((i) => i.id === f.ref.id), false);
    });
    test("unpublish makes it a draft; a repeat is a no-op; publish brings it back", async () => {
      const off = await f.run(async (tx) => f.source.unpublish(tx as never, "org", f.ref, await f.version()));
      assert.equal(off.status, "draft");
      const again = await f.run(async (tx) => f.source.unpublish(tx as never, "org", f.ref, await f.version()));
      assert.equal(again.status, "draft");
      assert.equal(again.version, off.version);
      assert.ok((await f.run((db) => f.source.list(db as never, "org", { status: "draft" }))).some((i) => i.id === f.ref.id));
      const on = await f.run(async (tx) => f.source.publish(tx as never, "org", f.ref, await f.version()));
      assert.equal(on.status, "published");
    });
    test("an unknown item is refused", async () => {
      await assert.rejects(f.run((tx) => f.source.publish(tx as never, "org", { kind: f.ref.kind, id: f.ref.kind === "page" || f.ref.kind === "section" ? "00000000-0000-7000-8000-000000000000" : "no-such-doc" }, null)));
    });
  });
}

let shop: MockShop;
contract("archway (page)", async () => {
  shop = await mockShop("source");
  await seedSections(shop.db, shop.orgId);
  const row = await shop.one<{ id: string }>("select id from base.cm__pages where org_id = $1 and handle = 'demo-landing'", [shop.orgId]);
  const source = archwayContentSource();
  const org = shop.orgId;
  // The contract passes "org" as a placeholder; this adapter needs the real org id.
  const bound: ContentSource = {
    ...source,
    list: (db, _o, filter) => source.list(db, org, filter),
    publish: (tx, _o, ref, v) => source.publish(tx, org, ref, v),
    unpublish: (tx, _o, ref, v) => source.unpublish(tx, org, ref, v),
  };
  return {
    source: bound, ref: { kind: "page", id: row.id },
    version: async () => (await shop.one<{ version: number }>("select version from base.cm__pages where org_id = $1 and id = $2", [org, row.id])).version,
    run: (f) => shop.db.transaction((tx) => f(tx as never)) as never,
  };
}, async () => { await shop.dropAll(); });

const pages: StudioPage[] = [{ slug: "about", title: "About", description: "Who we are", date: "2026-01-01T00:00:00Z", draft: false, body: "We make things.\n\nWell." }];
const posts: StudioPost[] = [{ slug: "launch", title: "Launch", description: "We launched", date: "2026-02-01T00:00:00Z", draft: false, body: "Hello <world>", author: "Ada", image: { src: "https://cdn.example.com/a.jpg", alt: "A" } }];
contract("studio (page)", async () => ({
  source: studioContentSource(fakeStudio({ pages, posts })), ref: { kind: "page", id: "about" }, version: async () => null, run: (f) => f(undefined as never),
}), async () => {});
contract("studio (article)", async () => ({
  source: studioContentSource(fakeStudio({ pages, posts })), ref: { kind: "article", id: "launch" }, version: async () => null, run: (f) => f(undefined as never),
}), async () => {});

describe("studio mapping", () => {
  test("status follows draft and date; a Page and a Post map to Archway's page and article", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    assert.equal(studioStatus({ draft: false, date: "2026-01-01" }, now), "published");
    assert.equal(studioStatus({ draft: true, date: "2026-01-01" }, now), "draft");
    assert.equal(studioStatus({ draft: false, date: "2027-01-01" }, now), "draft", "a future date is not public yet");
    assert.deepEqual(toArchwayPage(pages[0]), { handle: "about", title: "About", bodyHtml: "<p>We make things.</p><p>Well.</p>", seoTitle: "About", seoDescription: "Who we are" });
    const article = toArchwayArticle(posts[0]);
    assert.equal(article.contentHtml, "<p>Hello &lt;world&gt;</p>", "markup in a body is escaped by the stub renderer");
    assert.equal(article.authorName, "Ada");
    assert.equal(article.imageUrl, "https://cdn.example.com/a.jpg");
  });
  test("the stub refuses a section (Studio has none) and a slug that is not a slug", async () => {
    const source = studioContentSource(fakeStudio({ pages, posts }));
    await assert.rejects(source.publish(undefined as never, "org", { kind: "section", id: "x" }, null), /does not publish sections/);
    await assert.rejects(source.publish(undefined as never, "org", { kind: "page", id: "../etc" }, null), /slug/);
  });
  test("an Archway source refuses an article", async () => {
    await assert.rejects(archwayContentSource().publish(undefined as never, "org", { kind: "article", id: "x" }, null), /does not publish articles/);
  });
});

describe("publishing a section while its definition is being changed", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("srclock"); await seedSections(s.db, s.orgId); });
  after(async () => { await s.dropAll(); });

  test("the section is not locked before its definition, so turning publishable off cannot deadlock with publishing", async () => {
    const hero = await s.one<{ id: string; definition_id: string; version: number }>(
      "select m.id, m.definition_id, m.version from base.cm__metaobjects m join base.cm__metaobject_definitions d on d.id = m.definition_id where m.org_id = $1 and d.type = 'section_hero' limit 1", [s.orgId]);
    assert.ok(hero, "the seed made a hero section");
    await s.ok("POST", `/sections/${hero.id}/unpublish`, { expectedVersion: hero.version });
    const version = (await s.one<{ version: number }>("select version from base.cm__metaobjects where id = $1", [hero.id])).version;
    // A change to the definition, held open, takes the definition row and then wants the entries (as turning publishable off does).
    const change = await s.pool.connect();
    try {
      await change.query("begin");
      await change.query("select id from base.cm__metaobject_definitions where id = $1 for no key update", [hero.definition_id]);
      const publish = s.admin("POST", `/sections/${hero.id}/publish`, { expectedVersion: version });
      await new Promise((r) => setTimeout(r, 300));
      // If the publish already held the entry, this would wait for it, which waits for the definition: a deadlock Postgres ends after a second.
      await change.query("select id from base.cm__metaobjects where id = $1 for update", [hero.id]);
      await change.query("commit");
      const res = await publish;
      assert.equal(res.status, 200, JSON.stringify(res.json));
    } finally { change.release(); }
    assert.equal((await s.one("select status from base.cm__metaobjects where id = $1", [hero.id])).status, "active");
  });
});
