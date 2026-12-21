import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer as httpsServer } from "node:https";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { serve } from "@hono/node-server";
import pg from "pg";
import { checkContentDeliveries } from "./lib/content-freshness-deliveries.ts";
import { checkContentUpgrade } from "./lib/check-content-upgrade.ts";
import { databaseAt, loadMigrations } from "./lib/test-templates.ts";
import { adminDepsFromEnv } from "../src/admin/routes.ts";
import { seedShop } from "../src/checkout/test-support.ts";
import { seedSections } from "../src/content/sections/seed.ts";
import { createDb } from "../src/db/client.ts";
import { emailDepsFromEnv } from "../src/email/config.ts";
import { seedKey, testKey } from "../src/governance/test-support.ts";
import { setLogSink } from "../src/ops/log.ts";
import { createApp } from "../src/server.ts";
import { signBody } from "../src/webhooks/outbox.ts";

type Saved = { id: string; version: number; legacyId: number };
const host = "127.0.0.1";

async function availablePort() {
  const socket = createServer().listen(0, host);
  await once(socket, "listening");
  const address = socket.address();
  assert(address && typeof address !== "string");
  await new Promise<void>((done) => socket.close(() => done()));
  return address.port;
}

test("content freshness through a production storefront and signed engine delivery", async (t) => {
  const signedOnly = process.argv[2] === "--signed-only";
  assert(process.argv[2], "Pass --signed-only or a shop checkout with frozen dependencies installed");
  const database = URL.parse(process.env.DATABASE_URL ?? "");
  const lane = database?.pathname.match(/^\/(commerce_t_contentfresh\d+_)\w+$/)?.[1];
  assert(database?.host === "127.0.0.1:5432" && lane);
  const secret = randomBytes(32).toString("hex");
  const token = randomBytes(32).toString("hex");
  const adminKey = testKey(token);
  const dbName = `${lane}route_${randomBytes(6).toString("hex")}`;
  const dbAdmin = new pg.Client({ connectionString: databaseAt(database.href, "postgres") });
  await dbAdmin.connect();
  const dbIdentifier = dbAdmin.escapeIdentifier(dbName);
  try {
    await dbAdmin.query(`create database ${dbIdentifier}`);
  } catch (error) {
    await dbAdmin.end();
    throw error;
  }
  const { db, pool } = createDb(databaseAt(database.href, dbName));
  t.after(async () => {
    try {
      await pool.end();
      await dbAdmin.query(`drop database ${dbIdentifier}`);
    } finally {
      await dbAdmin.end();
    }
  });
  await loadMigrations(database.href, dbName);
  const restoreLog = setLogSink(() => {});
  t.after(restoreLog);
  const { orgId } = await seedShop(db);
  await seedKey(db, orgId, adminKey);
  await pool.query("update base.cm__shops set storefront_token_sha256 = $1 where org_id = $2", [createHash("sha256").update(token).digest("hex"), orgId]);
  await t.test("signed editorial webhook metadata", (t) => checkContentDeliveries(t, db, orgId, adminKey, token));
  await t.test("m1/v1 publication upgrade", () => checkContentUpgrade(database.href));
  if (signedOnly) return;

  const shopDir = resolve(process.argv[2]);
  execFileSync(process.execPath, [resolve(shopDir, "e2e/engine/cert.ts")], { stdio: "ignore" });
  const tlsDir = resolve(shopDir, "e2e/engine/.tls");
  await seedSections(db, orgId);

  const shopPort = await availablePort();
  const shopUrl = `http://${host}:${shopPort}`;
  const config = { url: `${shopUrl}/api/webhooks/shopify`, secret, shopDomain: "contentfresh2.example", fetch };
  const app = await createApp(db, undefined, {
    admin: adminDepsFromEnv({}),
    outbox: { config, cronSecret: secret },
    email: emailDepsFromEnv({}),
    hydrogen: { orgId },
  });
  const menuItem = (title: string) => [{ title, type: "HTTP", url: "https://example.com" }];
  const startingMenu = await admin("POST", "/menus", { title: "Main menu", handle: "main-menu", items: menuItem("Before menu edit") }, 201);
  const queries: string[] = [];
  const server = serve({
    createServer: httpsServer,
    serverOptions: { key: readFileSync(resolve(tlsDir, "key.pem")), cert: readFileSync(resolve(tlsDir, "cert.pem")) },
    fetch: async (request) => {
      if (new URL(request.url).pathname.endsWith("/graphql.json")) {
        const body = await request.clone().json() as { query?: string };
        queries.push(body.query ?? "");
      }
      return app.fetch(request);
    },
    hostname: host,
    port: 0,
  });
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  await once(server, "listening");
  const engine = server.address();
  assert(engine && typeof engine !== "string");
  const env = {
    ...process.env,
    NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN: `${host}:${engine.port}`,
    NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN: token,
    NEXT_PUBLIC_SHOPIFY_SHOP_ID: "123456789",
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_EXTRA_CA_CERTS: resolve(tlsDir, "cert.pem"),
    SHOPIFY_WEBHOOK_SECRET: secret,
    VERCEL_PROJECT_PRODUCTION_URL: `${host}:${shopPort}`,
  };
  const next = (args: string[]) => spawn(process.execPath, [resolve(shopDir, "node_modules/next/dist/bin/next"), ...args], {
    cwd: shopDir, env, stdio: ["ignore", "inherit", "inherit"],
  });
  const build = next(["build"]);
  assert.deepEqual(await once(build, "exit"), [0, null], "storefront build");
  const child = next(["start", "-p", String(shopPort), "-H", host]);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  for (let tries = 0; ; tries++) {
    try {
      await fetch(shopUrl + "/robots.txt");
      break;
    } catch {
      assert(tries < 100 && child.exitCode === null, "storefront did not start");
      await setTimeout(100);
    }
  }

  await t.test("shop accepts both body shapes and spellings of the three legacy content topics", async () => {
    for (const [topic, tags] of [
      ["pages/create", ["menus", "pages"]],
      ["pages/update", ["menus", "pages"]],
      ["articles/update", ["articles", "articles-index", "menus"]],
    ] as const) {
      for (const wireTopic of [topic, `archway/${topic}`]) {
        for (const payload of [{ id: 1 }, { id: 1, handle: "public-handle" }]) {
          const body = JSON.stringify(payload);
          const response = await fetch(config.url, {
            method: "POST",
            headers: { "x-shopify-topic": wireTopic, "x-shopify-hmac-sha256": signBody(body, secret) },
            body,
          });
          assert.equal(response.status, 200, wireTopic);
          const result = await response.json() as { tagsInvalidated: string[] };
          assert.deepEqual(result.tagsInvalidated.sort(), tags, wireTopic);
        }
      }
    }
  });

  async function admin<T = Saved>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
    const result = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      method,
    });
    assert.equal(result.status, status, `${method} ${path}: ${result.status}`);
    return result.json() as Promise<T>;
  }
  async function runJob(path: string) {
    const result = await app.request(path, { headers: { authorization: `Bearer ${secret}` } });
    assert.equal(result.status, 200);
    return result.json();
  }
  async function deliver() {
    const result = await runJob("/internal/outbox/deliver") as { failed: number };
    assert.equal(result.failed, 0, "signed webhook delivery");
  }
  async function read(path: string) {
    const response = await fetch(shopUrl + path);
    assert(response.ok || response.status === 404, `${path} returned ${response.status}`);
    return response.text();
  }
  async function contains(path: string, value: string) {
    assert((await read(path)).includes(value), `${path} should contain ${value}`);
  }
  async function misses(path: string, value: string) {
    assert(!(await read(path)).includes(value), `${path} should omit ${value}`);
  }
  async function prime(path: string, value: string, operation: string) {
    await contains(path, value);
    const before = queries.filter((q) => q.includes(operation)).length;
    assert(before > 0, `${operation} ran`);
    await contains(path, value);
    assert.equal(queries.filter((q) => q.includes(operation)).length, before, `${operation} cache was warm`);
  }
  const patch = (resource: string, row: Saved, fields: object) => admin("PATCH", `/${resource}/${row.id}`, { ...fields, expectedVersion: row.version });
  const remove = (resource: string, row: Saved) => admin("DELETE", `/${resource}/${row.id}?expectedVersion=${row.version}`);

  let page = await admin("POST", "/pages", { title: "Before page edit", handle: "test-page", isPublished: true }, 201);
  const section = await admin("POST", "/metaobjects", {
    fields: { heading: "Before section edit", body: JSON.stringify({ type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "Section body" }] }] }) },
    type: "section_rich_text", handle: "test-section", status: "active",
  }, 201);
  page = await admin("PUT", `/landing-pages/${page.id}/sections`, {
    expectedVersion: page.version, sections: [`gid://shopify/Metaobject/${section.legacyId}`],
  });
  const pagePath = "/pages/test-page";
  await deliver();
  await t.test("page edit", async () => {
    await prime(pagePath, "Before page edit", "query getPage");
    page = await patch("pages", page, { title: "After page edit" });
    await deliver();
    await contains(pagePath, "After page edit");
  });
  await t.test("referenced section edit, visibility and delete", async () => {
    await prime(pagePath, "Before section edit", "query getPage");
    let changed = await patch("metaobjects", section, { fields: { heading: "After section edit" } });
    await deliver();
    await contains(pagePath, "After section edit");
    changed = await patch("metaobjects", changed, { status: "draft" });
    await deliver();
    await misses(pagePath, "After section edit");
    changed = await patch("metaobjects", changed, { status: "active" });
    await deliver();
    await contains(pagePath, "After section edit");
    await remove("metaobjects", changed);
    await deliver();
    await misses(pagePath, "After section edit");
  });

  await t.test("blog list, article edit, rename, move and delete", async () => {
    const blog = await admin("POST", "/blogs", { title: "Fresh news", handle: "fresh-news" }, 201);
    const secondBlog = await admin("POST", "/blogs", { title: "Other news", handle: "other-news" }, 201);
    let article = await admin("POST", "/articles", { blogId: blog.id, title: "Before post edit", handle: "old-post", body: "<p>Post body</p>" }, 201);
    await deliver();
    const list = "/blogs/fresh-news";
    const articlePath = `${list}/old-post`;
    await prime(articlePath, "Before post edit", "query getBlogArticle");
    await prime(list, "Before post edit", "query getBlog(");
    await contains("/sitemap/articles-1.xml", articlePath);
    article = await patch("articles", article, { title: "After post edit" });
    await deliver();
    await contains(articlePath, "After post edit");
    await contains(list, "After post edit");

    const newPath = "/blogs/other-news/new-post";
    await misses(newPath, "After post edit");
    article = await patch("articles", article, { handle: "new-post", blogId: secondBlog.id });
    await deliver();
    await misses(articlePath, "After post edit");
    await misses(list, "After post edit");
    await contains(newPath, "After post edit");
    await misses("/sitemap/articles-1.xml", articlePath);
    await contains("/sitemap/articles-1.xml", newPath);

    await remove("articles", article);
    await deliver();
    await misses(newPath, "After post edit");
    await misses("/sitemap.xml", "articles-1.xml");
  });

  await t.test("blog rename and delete refresh the list, its posts and both sitemap shards", async () => {
    let blog = await admin("POST", "/blogs", { title: "Before blog rename", handle: "old-blog" }, 201);
    await admin("POST", "/articles", { blogId: blog.id, title: "Blog child", handle: "child" }, 201);
    await deliver();
    await contains("/blogs/old-blog", "Before blog rename");
    await contains("/blogs/old-blog/child", "Blog child");
    await misses("/blogs/new-blog/child", "Blog child");
    await contains("/sitemap/blogs-1.xml", "/blogs/old-blog");
    await contains("/sitemap/articles-1.xml", "/blogs/old-blog/child");

    blog = await patch("blogs", blog, { handle: "new-blog", title: "After blog rename" });
    await deliver();
    await misses("/blogs/old-blog", "Before blog rename");
    await misses("/blogs/old-blog/child", "Blog child");
    await contains("/blogs/new-blog", "After blog rename");
    await contains("/blogs/new-blog/child", "Blog child");
    await contains("/sitemap/blogs-1.xml", "/blogs/new-blog");
    await contains("/sitemap/articles-1.xml", "/blogs/new-blog/child");

    await remove("blogs", blog);
    await deliver();
    await misses("/blogs/new-blog", "After blog rename");
    await misses("/blogs/new-blog/child", "Blog child");
    await misses("/sitemap/blogs-1.xml", "/blogs/new-blog");
    await misses("/sitemap.xml", "articles-1.xml");
  });

  await t.test("menu edit, rename and delete in navigation", async () => {
    await prime(pagePath, "Before menu edit", "query getMenu");
    let menu = await patch("menus", startingMenu, { title: "Main menu", handle: "main-menu", items: menuItem("After menu edit") });
    await deliver();
    await contains(pagePath, "After menu edit");
    menu = await patch("menus", menu, { title: "Main menu", handle: "renamed-menu", items: menuItem("After menu edit") });
    await deliver();
    await misses(pagePath, "After menu edit");
    menu = await patch("menus", menu, { title: "Main menu", handle: "main-menu", items: menuItem("After menu rename") });
    await deliver();
    await contains(pagePath, "After menu rename");
    await remove("menus", menu);
    await deliver();
    await misses(pagePath, "After menu rename");
  });

  await t.test("policy edit and removal from its route and sitemap", async () => {
    const policy = (body: string) => admin("PUT", "/policies", { type: "PRIVACY_POLICY", body });
    const path = "/policies/privacy-policy";
    await policy("<p>Before policy edit</p>");
    await deliver();
    await prime(path, "Before policy edit", "query getShopPolicies");
    await contains("/sitemap/static.xml", path);
    await policy("<p>After policy edit</p>");
    await deliver();
    await contains(path, "After policy edit");
    await policy("");
    await deliver();
    await misses(path, "After policy edit");
    await misses("/sitemap/static.xml", path);
  });

  await t.test("page visibility, rename and delete update routes and sitemap", async () => {
    const newPath = "/pages/renamed-page";
    const sitemap = "/sitemap/pages-1.xml";
    const title = "After page edit";
    await contains(sitemap, pagePath);
    page = await patch("pages", page, { isPublished: false });
    await deliver();
    await misses(pagePath, title);
    await misses(sitemap, pagePath);
    page = await patch("pages", page, { isPublished: true });
    await deliver();
    await contains(pagePath, title);
    await misses(newPath, title);
    page = await patch("pages", page, { handle: "renamed-page" });
    await deliver();
    await contains(newPath, title);
    await misses(pagePath, title);
    await contains(sitemap, newPath);
    await misses(sitemap, pagePath);
    await remove("pages", page);
    await deliver();
    await misses(newPath, title);
    await misses("/sitemap.xml", "pages-1.xml");
  });

  await t.test("scheduled page, blog and article refresh cached misses", async () => {
    const blog = await admin("POST", "/blogs", { title: "Scheduled blog", handle: "scheduled-blog" }, 201);
    const publishDate = new Date(Date.now() + 3600_000).toISOString();
    const pending = [
      ["pages", await admin("POST", "/pages", { title: "Scheduled page", handle: "scheduled-page", isPublished: true, publishDate }, 201), "/pages/scheduled-page", "Scheduled page"],
      ["blogs", await patch("blogs", blog, { publishDate }), "/blogs/scheduled-blog", "Scheduled blog"],
      ["articles", await admin("POST", "/articles", { blogId: blog.id, title: "Scheduled article", handle: "scheduled-article", publishDate }, 201), "/blogs/scheduled-blog/scheduled-article", "Scheduled article"],
    ] as const;
    await deliver();
    for (const [, , path, title] of pending) await misses(path, title);
    await misses("/sitemap.xml", "pages-1.xml");
    for (const [resource, row] of pending) {
      await pool.query(`update base.cm__${resource} set published_at = now() - interval '1 second', created_at = now() - interval '2 seconds', updated_at = now() - interval '2 seconds' where id = $1`, [row.id]);
    }
    assert.deepEqual(await runJob("/internal/cron/publish-scheduled"), { announced: 3, failed: 0 });
    await deliver();
    for (const [, , path, title] of pending) await contains(path, title);
    await contains("/sitemap/pages-1.xml", "/pages/scheduled-page");
    await contains("/sitemap/articles-1.xml", "/blogs/scheduled-blog/scheduled-article");
    assert.deepEqual(await runJob("/internal/cron/publish-scheduled"), { announced: 0, failed: 0 });
  });
});
