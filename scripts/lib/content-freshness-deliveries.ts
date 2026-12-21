import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { sql } from "drizzle-orm";
import type { TestContext } from "node:test";
import { adminDepsFromEnv } from "../../src/admin/routes.ts";
import type { Db } from "../../src/db/client.ts";
import { emailDepsFromEnv } from "../../src/email/config.ts";
import { API_VERSION } from "../../src/http/api-version.ts";
import { createApp } from "../../src/server.ts";

type Saved = { id: string; version: number; legacyId: number };
type Delivery = { topic: string; body: Record<string, unknown> };

export async function checkContentDeliveries(t: TestContext, db: Db, orgId: string, ownerKey: string, token: string) {
  const storefrontSecret = randomBytes(32).toString("hex");
  const secrets = new Map([["/storefront", storefrontSecret]]);
  const received = new Map<string, Delivery[]>();
  const receiver = createServer(async (req, res) => {
    const path = req.url!;
    const secret = secrets.get(path);
    const body = await buffer(req);
    if (!secret || createHmac("sha256", secret).update(body).digest("base64") !== req.headers["x-shopify-hmac-sha256"]) {
      res.writeHead(401).end();
      return;
    }
    const deliveries = received.get(path) ?? [];
    deliveries.push({ topic: String(req.headers["x-shopify-topic"]), body: JSON.parse(body.toString()) });
    received.set(path, deliveries);
    res.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((done) => receiver.close(() => done())));
  await once(receiver, "listening");
  const address = receiver.address();
  assert(address && typeof address !== "string");
  const destination = `http://127.0.0.1:${address.port}`;
  const app = await createApp(db, undefined, {
    admin: adminDepsFromEnv({}), email: emailDepsFromEnv({}),
    outbox: { cronSecret: storefrontSecret, config: { url: destination + "/storefront", secret: storefrontSecret, shopDomain: "replay.example", fetch, onlyOrgId: orgId } },
    events: { key: randomBytes(32).toString("hex"), onlyOrgId: orgId, inline: false, allowInsecure: true, fetch },
  });

  async function admin<T = Saved>(method: string, path: string, body?: unknown, status = 200) {
    const response = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return response.json() as Promise<T>;
  }

  async function subscribe(token: string, path: string, topic: string) {
    const res = await app.request(`/admin/api/${API_VERSION}/webhooks.json`, {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
      body: JSON.stringify({ webhook: { topic, address: destination + path, format: "json" } }),
    });
    assert.equal(res.status, 201, `subscribe to ${topic}`);
  }

  const topics = ["blogs/create", "blogs/delete", "articles/create", "articles/update", "articles/delete", "pages/create", "pages/update", "pages/delete"];
  for (const [path, scopes] of [["/content", ["read_content"]], ["/customers", ["read_content", "read_customers"]]] as const) {
    const made = await admin<{ app: { id: string }; clientSecret: string }>("POST", "/apps", { title: `Delivery replay ${path.slice(1)}`, kind: "custom", scopes }, 201);
    secrets.set(path, made.clientSecret);
    const { accessToken } = await admin<{ accessToken: string }>("POST", `/apps/${made.app.id}/install`, {});
    for (const topic of topics) await subscribe(accessToken, path, topic);
    if (path === "/content") {
      secrets.set("/filtered", made.clientSecret);
      await subscribe(accessToken, "/filtered", "articles/update");
      const filtered = await db.execute(sql`
        update base.cm__webhook_subscriptions set filter = '-handle:*'
        where org_id = ${orgId} and callback_url = ${destination + "/filtered"}`);
      assert.equal(filtered.rowCount, 1);
    }
  }

  const blogFields = { title: "Private parent", handle: "private-parent", isPublished: false, seo: { title: "Private SEO" } };
  const blog = await admin("POST", "/blogs", blogFields, 201);
  const articleFields = { title: "Scheduled post", handle: "future-post", body: "<p>Private body</p>", seo: { description: "Private metadata" } };
  const article = await admin("POST", "/articles", { ...articleFields, blogId: blog.id, publishDate: new Date(Date.now() + 3600_000).toISOString() }, 201);
  await admin("PATCH", `/articles/${article.id}`, { expectedVersion: article.version, isPublished: false });
  await admin("DELETE", `/blogs/${blog.id}?expectedVersion=${blog.version}`);
  const pageFields = { title: "Previously public", handle: "hide-this-page" };
  const page = await admin("POST", "/pages", { ...pageFields, isPublished: true }, 201);
  const hidden = await admin("PATCH", `/pages/${page.id}`, { expectedVersion: page.version, title: "Private revision", isPublished: false });
  await admin("DELETE", `/pages/${hidden.id}?expectedVersion=${hidden.version}`);

  async function runJob(path: string) {
    const response = await app.request(`/internal/${path}`, { headers: { authorization: `Bearer ${storefrontSecret}` } });
    assert.equal(response.status, 200);
    const result = await response.json() as { failed: number; announced?: number };
    assert.equal(result.failed, 0, path);
    return result;
  }
  const deliver = (job: "outbox" | "webhooks") => runJob(`${job}/deliver`);
  await deliver("outbox");
  await deliver("webhooks");

  const expected = topics.map((topic) => {
    const row = topic.startsWith("blogs/") ? blog : topic.startsWith("articles/") ? article : page;
    return { topic, body: { id: row.legacyId } };
  }).sort((a, b) => a.topic.localeCompare(b.topic));

  await t.test("storefront receives only the identity of hidden, scheduled and deleted content", () => {
    const wire = received.get("/storefront") ?? [];
    const notices = wire.map(({ topic, body }) => ({ topic: topic.replace(/^archway\//, ""), body })).sort((a, b) => a.topic.localeCompare(b.topic));
    assert.deepEqual(notices, expected);
  });
  for (const path of ["/content", "/customers"]) {
    await t.test(`subscribed app ${path} receives only the identity of private content`, () => {
      const deliveries = received.get(path) ?? [];
      assert.deepEqual(deliveries.sort((a, b) => a.topic.localeCompare(b.topic)), expected);
    });
  }
  await t.test("withholding a private handle does not cause a negative filter to match", () => {
    assert.deepEqual(received.get("/filtered") ?? [], []);
  });
  await t.test("an article retry saved before upgrade omits private metadata", async () => {
    const path = "/content";
    const retry = await db.execute(sql`
      update base.cm__webhook_deliveries d
      set delivered_at = null, next_attempt_at = clock_timestamp(),
          body = jsonb_set(d.body::jsonb, '{blog_handle}', to_jsonb(${blogFields.handle}::text))::text
      from base.cm__webhook_subscriptions s
      where d.org_id = ${orgId} and s.org_id = d.org_id and s.id = d.subscription_id
        and s.callback_url = ${destination + path} and s.topic = 'articles/create'`);
    assert.equal(retry.rowCount, 1);
    received.delete(path);
    await deliver("webhooks");
    assert.deepEqual(received.get(path), expected.filter(({ topic }) => topic === "articles/create"));
  });

  const privateParent = await admin("POST", "/blogs", { title: "Private schedule parent", handle: "private-schedule-parent", isPublished: false }, 201);
  const publicParent = await admin("POST", "/blogs", { title: "Public parent", handle: "public-parent" }, 201);
  const publishDate = new Date(Date.now() + 3600_000).toISOString();
  const upcoming = (blogId: string, title: string, handle: string) => admin("POST", "/articles", { blogId, title, handle, publishDate }, 201);
  const privateArticle = await upcoming(privateParent.id, "Private article fixture", "private-article-fixture");
  const publicArticle = await upcoming(publicParent.id, "Public article fixture", "public-article-fixture");
  const publicPage = await admin("POST", "/pages", { title: "Draft page", handle: "draft-page", isPublished: false }, 201);
  await admin("PATCH", `/pages/${publicPage.id}`, { expectedVersion: publicPage.version, title: "Public page edit", handle: "public-page", isPublished: true });
  await db.execute(sql`
    update base.cm__articles set published_at = now() - interval '1 second', created_at = now() - interval '2 seconds', updated_at = now() - interval '2 seconds'
    where org_id = ${orgId} and id in (${privateArticle.id}, ${publicArticle.id})`);
  const read = await app.request(`/api/${API_VERSION}/graphql.json`, {
    method: "POST", headers: { "x-shopify-storefront-access-token": token, "content-type": "application/json" },
    body: JSON.stringify({ query: `{
      hidden: blog(handle: "private-schedule-parent") { handle }
      live: blog(handle: "public-parent") { articleByHandle(handle: "public-article-fixture") { handle } }
    }` }),
  });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { data: { hidden: null, live: { articleByHandle: { handle: "public-article-fixture" } } } });
  received.clear();
  const cron = await runJob("cron/publish-scheduled");
  await deliver("outbox");
  await deliver("webhooks");
  const bodyOf = (path: string, topic: string, id: number) => received.get(path)?.find((delivery) => delivery.topic === topic && delivery.body.id === id)?.body;

  await t.test("an article whose parent is private produces no scheduled app callback", () => {
    assert.equal(bodyOf("/content", "articles/update", privateArticle.legacyId), undefined);
    assert.equal(bodyOf("/customers", "articles/update", privateArticle.legacyId), undefined);
    assert.equal(cron.announced, 1);
  });
  await t.test("scheduled public article callbacks include the public parent handle", () => {
    for (const path of ["/customers", "/content"]) {
      const body = bodyOf(path, "articles/update", publicArticle.legacyId);
      assert.equal(body?.title, "Public article fixture", path);
      assert.equal(body?.handle, "public-article-fixture", path);
      assert.equal(body?.blog_handle, "public-parent", path);
    }
  });
  await t.test("legacy storefront topics include the public item handle", () => {
    assert.deepEqual(bodyOf("/storefront", "articles/update", publicArticle.legacyId), { id: publicArticle.legacyId, handle: "public-article-fixture" });
    for (const topic of ["pages/create", "pages/update"]) {
      assert.deepEqual(bodyOf("/storefront", topic, publicPage.legacyId), { id: publicPage.legacyId, handle: "public-page" });
    }
  });

  await t.test("a queued draft page callback carries the page's current public fields", () => {
    assert.deepEqual(bodyOf("/content", "pages/create", publicPage.legacyId), {
      id: publicPage.legacyId, title: "Public page edit", handle: "public-page",
      admin_graphql_api_id: `gid://shopify/Page/${publicPage.legacyId}`,
    });
  });

  await t.test("storefront and app retries recheck the parent and ignore saved private fields", async () => {
    await admin("PATCH", `/articles/${publicArticle.id}`, { expectedVersion: publicArticle.version, title: "Public article edit" });
    await deliver("outbox");
    await deliver("webhooks");
    await admin("PATCH", `/blogs/${publicParent.id}`, { expectedVersion: publicParent.version, isPublished: false });

    const saved = { id: publicArticle.legacyId, title: "Public article edit", handle: "public-article-fixture", seo_title: "Saved draft", body_html: "Saved text" };
    await db.execute(sql`
      update base.cm__webhook_deliveries d
      set delivered_at = null, next_attempt_at = clock_timestamp(), body = ${JSON.stringify(saved)}
      from base.cm__outbox o where o.org_id = d.org_id and o.id = d.outbox_id
        and o.org_id = ${orgId} and o.topic = 'articles/update' and o.payload->>'id' = ${String(publicArticle.legacyId)}`);
    await db.execute(sql`
      update base.cm__outbox set delivered_at = null, next_attempt_at = clock_timestamp()
      where org_id = ${orgId} and topic = 'articles/update' and payload->>'id' = ${String(publicArticle.legacyId)}`);
    received.clear();
    await deliver("outbox");
    await deliver("webhooks");
    const notice = { topic: "articles/update", body: { id: publicArticle.legacyId } };
    const articleUpdates = (path: string) => received.get(path)?.filter(({ topic }) => topic === notice.topic);
    assert.deepEqual(articleUpdates("/storefront"), [notice, notice]);
    for (const path of ["/content", "/customers"]) assert.deepEqual(articleUpdates(path), [notice]);
  });
}
