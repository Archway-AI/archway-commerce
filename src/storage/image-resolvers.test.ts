// The shared Image URL resolvers, with the transform port handed in: what the Storefront, Admin and Customer Account APIs answer for
// url(transform:) and transformedSrc(...), without a database. The wiring through each API with a shop's real settings is tested in
// src/storage/media-shop.test.ts (Storefront, Admin) and src/customer/account.test.ts (Customer Account).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GraphQLError, isObjectType } from "graphql";
import { adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { customerAccountSchema } from "../customer/graphql.ts";
import { imageUrlResolvers } from "./image-resolvers.ts";
import { cloudflareTransform, imgproxyTransform, noTransform } from "./transform.ts";
import type { ImageTransformPort } from "./transform.ts";

const IMAGE = { url: "https://cdn.example.com/media/a.jpg" };
const B64 = "aHR0cHM6Ly9jZG4uZXhhbXBsZS5jb20vbWVkaWEvYS5qcGc";
type Ctx = { id: number };

function counted(port: ImageTransformPort) {
  const calls: Ctx[] = [];
  const resolvers = imageUrlResolvers<Ctx>(async (ctx) => { calls.push(ctx); return port; });
  return { resolvers, calls };
}

describe("imageUrlResolvers", () => {
  test("no transform asked: the stored URL, and the shop's settings are never read", async () => {
    const { resolvers, calls } = counted(imgproxyTransform({ baseUrl: "https://img.example.com" }));
    const ctx = { id: 1 };
    assert.equal(await resolvers.url(IMAGE, {}, ctx), IMAGE.url);
    assert.equal(await resolvers.url(IMAGE, { transform: null }, ctx), IMAGE.url);
    assert.equal(await resolvers.url(IMAGE, { transform: {} }, ctx), IMAGE.url);
    assert.equal(await resolvers.url(IMAGE, { transform: { scale: 2, crop: "TOP" } }, ctx), IMAGE.url, "scale or crop alone ask for nothing");
    assert.equal(await resolvers.transformedSrc(IMAGE, {}, ctx), IMAGE.url);
    assert.equal(await resolvers.src(IMAGE, {}, ctx), IMAGE.url);
    assert.equal(await resolvers.originalSrc(IMAGE, {}, ctx), IMAGE.url);
    assert.equal(calls.length, 0);
  });

  test("noTransform: the stored URL whatever is asked", async () => {
    const { resolvers } = counted(noTransform());
    assert.equal(await resolvers.url(IMAGE, { transform: { maxWidth: 100, maxHeight: 50, crop: "TOP", scale: 2, preferredContentType: "WEBP" } }, { id: 1 }), IMAGE.url);
    assert.equal(await resolvers.transformedSrc(IMAGE, { maxWidth: 100 }, { id: 1 }), IMAGE.url);
  });

  test("imgproxy: url(transform:) and transformedSrc(...) build the same URL, extensionless unless a type is asked", async () => {
    const { resolvers } = counted(imgproxyTransform({ baseUrl: "https://img.example.com" }));
    const ctx = { id: 1 };
    assert.equal(await resolvers.url(IMAGE, { transform: { maxWidth: 100, scale: 2 } }, ctx), `https://img.example.com/insecure/rs:fit:200:0:0/${B64}`);
    assert.equal(await resolvers.transformedSrc(IMAGE, { maxWidth: 100, scale: 2 }, ctx), `https://img.example.com/insecure/rs:fit:200:0:0/${B64}`);
    assert.equal(await resolvers.url(IMAGE, { transform: { maxWidth: 100, maxHeight: 50, crop: "TOP", preferredContentType: "WEBP" } }, ctx), `https://img.example.com/insecure/rs:fill:100:50:0/g:no/${B64}.webp`);
  });

  test("cloudflare with the delivery options on", async () => {
    const { resolvers } = counted(cloudflareTransform({ zoneUrl: "https://shop.example.com", autoFormat: true, snapWidths: [320, 640] }));
    assert.equal(await resolvers.url(IMAGE, { transform: { maxWidth: 300 } }, { id: 1 }), `https://shop.example.com/cdn-cgi/image/width=320,fit=scale-down,format=auto/${IMAGE.url}`);
    assert.equal(await resolvers.url(IMAGE, { transform: { maxWidth: 300, preferredContentType: "JPG" } }, { id: 1 }), `https://shop.example.com/cdn-cgi/image/width=320,fit=scale-down,format=jpeg/${IMAGE.url}`);
  });

  test("the port is loaded once per request, however many images ask", async () => {
    const { resolvers, calls } = counted(noTransform());
    const one = { id: 1 };
    const two = { id: 2 };
    await Promise.all([resolvers.url(IMAGE, { transform: { maxWidth: 1 } }, one), resolvers.url(IMAGE, { transform: { maxWidth: 2 } }, one), resolvers.transformedSrc(IMAGE, { maxWidth: 3 }, one)]);
    await resolvers.url(IMAGE, { transform: { maxWidth: 1 } }, two);
    assert.deepEqual(calls, [one, two]);
  });

  test("an out-of-range maxWidth, maxHeight or scale is a BAD_USER_INPUT GraphQL error, before any settings are read", async () => {
    const { resolvers, calls } = counted(imgproxyTransform({ baseUrl: "https://img.example.com" }));
    for (const [transform, message] of [
      [{ maxWidth: 6000 }, /maxWidth must be an integer between 1 and 5760/],
      [{ maxWidth: 0 }, /maxWidth must be an integer between 1 and 5760/],
      [{ maxHeight: 5761 }, /maxHeight must be an integer between 1 and 5760/],
      [{ maxWidth: 100, scale: 4 }, /scale must be an integer between 1 and 3/],
      [{ maxWidth: 100, scale: 0 }, /scale must be an integer between 1 and 3/],
    ] as const) {
      await assert.rejects(resolvers.url(IMAGE, { transform }, { id: 1 }) as Promise<string>, (e: unknown) => e instanceof GraphQLError && e.extensions.code === "BAD_USER_INPUT" && message.test(e.message), JSON.stringify(transform));
    }
    await assert.rejects(resolvers.transformedSrc(IMAGE, { scale: 9 }, { id: 1 }) as Promise<string>, GraphQLError);
    assert.equal(calls.length, 0);
  });

  test("an error that is not the input's goes through unchanged", async () => {
    const resolvers = imageUrlResolvers<Ctx>(async () => { throw new Error("settings unavailable"); });
    await assert.rejects(resolvers.url(IMAGE, { transform: { maxWidth: 100 } }, { id: 1 }) as Promise<string>, /settings unavailable/);
  });
});

describe("every GraphQL API resolves Image's URL fields", () => {
  test("Admin GraphQL: Image.url(transform:), src and originalSrc", async () => {
    const image = (await adminGraphqlSchema()).getType("Image");
    assert.ok(isObjectType(image));
    const fields = image.getFields();
    assert.deepEqual(fields.url.args.map((a) => a.name), ["transform"]);
    for (const name of ["url", "src", "originalSrc"]) assert.equal(typeof fields[name].resolve, "function", name);
  });

  test("Customer Account: Image.url(transform:), transformedSrc(...), src and originalSrc", async () => {
    const image = (await customerAccountSchema()).getType("Image");
    assert.ok(isObjectType(image));
    const fields = image.getFields();
    assert.deepEqual(fields.url.args.map((a) => a.name), ["transform"]);
    for (const name of ["url", "transformedSrc", "src", "originalSrc"]) assert.equal(typeof fields[name].resolve, "function", name);
  });
});
