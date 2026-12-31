// The image naming scheme, the URL the seed stores and its way back. No network and no mapping file: a tiny hand-made snapshot and mapping.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { restoreSourceImageUrls } from "../../conformance/lib/image-urls.ts";
import { deliveryUrl, loadMapping, ORACLE_MAPPING, placeholderImageUrl, sourceUrlIndex, storedImageUrl } from "./cloudinary-map.ts";
import type { CloudinaryMapping, MappedImage } from "./cloudinary-map.ts";
import { collectImages, ROOT } from "./images.ts";
import type { Snapshot } from "./mockshop.ts";

const mapped = (handle: string): MappedImage => {
  const assetFolder = `demo-root/products/${handle}`;
  const publicId = `${assetFolder}/${handle}-00`;
  const secureUrl = `https://res.cloudinary.com/demo/image/upload/v1/${publicId}.jpg`;
  return { kind: "product-image", publicId, assetFolder, secureUrl, deliveryUrl: deliveryUrl(secureUrl), width: 10, height: 20, format: "jpg", bytes: 1 };
};
const SOURCE = "https://assets.example.com/a.jpg";
const MAPPING: CloudinaryMapping = { cloudName: "demo", root: "demo-root", images: { [SOURCE]: mapped("tee"), "https://assets.example.com/b.jpg": mapped("cap") } };

const img = (id: string, url: string) => ({ id: `gid://shopify/ProductImage/${id}`, url, altText: null, width: 10, height: 20 });
const product = (handle: string, media: ReturnType<typeof img>[]) => ({
  handle, title: handle.toUpperCase(), isGiftCard: false, options: [],
  media: { nodes: media.map((image, i) => ({ __typename: "MediaImage", id: `gid://shopify/MediaImage/${i + 1}`, mediaContentType: "IMAGE", alt: null, image })) },
});

test("public IDs, folders and tags derive from the entity, and a shared image has one owner", () => {
  const shared = img("111", "https://assets.example.com/a.jpg");
  const snap = {
    products: [product("tee-old", [shared]), product("tee", [shared, img("222", "https://assets.example.com/b.jpg")])],
    collections: [{ handle: "tops", title: "Tops", image: { ...img("333", "https://assets.example.com/c.jpg"), id: "gid://shopify/CollectionImage/333" } }],
    blogs: [],
  } as unknown as Snapshot;
  const byUrl = Object.fromEntries(collectImages(snap).map((a) => [a.sourceUrl, a]));
  assert.equal(Object.keys(byUrl).length, 3);
  assert.equal(byUrl["https://assets.example.com/a.jpg"].publicId, `${ROOT}/products/tee/tee-00-111`);
  assert.equal(byUrl["https://assets.example.com/b.jpg"].publicId, `${ROOT}/products/tee/tee-01-222`);
  assert.equal(byUrl["https://assets.example.com/c.jpg"].publicId, `${ROOT}/collections/tops/tops-333`);
  assert.deepEqual(byUrl["https://assets.example.com/a.jpg"].tags, ["archway-commerce", "env-dev", "catalog-demo", "source-mock-shop", "product-image", "product-tee", "product-tee-old"]);
  assert.equal(byUrl["https://assets.example.com/a.jpg"].context.also_used_by, "tee-old");
  assert.equal(byUrl["https://assets.example.com/c.jpg"].assetFolder, `${ROOT}/collections/tops`);
});

test("the delivery URL adds automatic format and quality before the version", () => {
  assert.equal(deliveryUrl("https://res.cloudinary.com/x/image/upload/v1/a/b.jpg"), "https://res.cloudinary.com/x/image/upload/f_auto,q_auto/v1/a/b.jpg");
  assert.throws(() => deliveryUrl("https://assets.example.com/a.jpg"));
});

test("a mapped image is stored at its delivery URL", () => {
  assert.equal(storedImageUrl(MAPPING, SOURCE), "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto/v1/demo-root/products/tee/tee-00.jpg");
});

test("without a mapping an image is stored at a placeholder: the same one each time, one per source URL, with the source's extension", () => {
  const savedPublicUrl = process.env.ARCHWAY_PUBLIC_URL;
  try {
    delete process.env.ARCHWAY_PUBLIC_URL;
    const empty: CloudinaryMapping = { cloudName: "demo", root: "archway-commerce/demo", images: {}, fromFile: false };
    const stored = (url: string) => storedImageUrl(empty, url);
    assert.match(stored(SOURCE), /^https:\/\/media\.archway\.example\/demo\/catalog\/[0-9a-f]{16}\.jpg$/);
    assert.equal(stored(SOURCE), stored(SOURCE));
    assert.notEqual(stored(SOURCE), stored("https://assets.example.com/b.jpg"));
    assert.match(stored("https://assets.example.com/a.png?v=1"), /\.png$/);
    assert.match(stored("https://assets.example.com/a.webp"), /\.webp$/);
    assert.match(stored("https://assets.example.com/a"), /\.jpg$/);
    assert.match(stored("https://cdn.shopify.com/s/files/1/a.jpg?v=1"), /^https:\/\/media\.archway\.example\/demo\/catalog\/[0-9a-f]{16}\.jpg$/, "the source host is never stored");
    assert.equal(placeholderImageUrl("products", "tee-1"), "https://media.archway.example/demo/products/tee-1.jpg");
  } finally {
    if (savedPublicUrl === undefined) delete process.env.ARCHWAY_PUBLIC_URL;
    else process.env.ARCHWAY_PUBLIC_URL = savedPublicUrl;
  }
});

test("when ARCHWAY_PUBLIC_URL is set, placeholders point to the engine's /media/demo/ SVG route", () => {
  const savedPublicUrl = process.env.ARCHWAY_PUBLIC_URL;
  const empty: CloudinaryMapping = { cloudName: "demo", root: "archway-commerce/demo", images: {}, fromFile: false };
  try {
    process.env.ARCHWAY_PUBLIC_URL = "http://127.0.0.1:4318/";
    assert.equal(placeholderImageUrl("products", "tee-1"), "http://127.0.0.1:4318/media/demo/products/tee-1.svg");
    assert.match(storedImageUrl(empty, SOURCE), /^http:\/\/127\.0\.0\.1:4318\/media\/demo\/catalog\/[0-9a-f]{16}\.svg$/);

    process.env.ARCHWAY_PUBLIC_URL = "https://shop.example/commerce///";
    assert.equal(placeholderImageUrl("content", "hero"), "https://shop.example/commerce/media/demo/content/hero.svg");

    process.env.ARCHWAY_PUBLIC_URL = "javascript:alert(1)";
    assert.equal(placeholderImageUrl("products", "tee-1"), "https://media.archway.example/demo/products/tee-1.jpg");
  } finally {
    if (savedPublicUrl === undefined) delete process.env.ARCHWAY_PUBLIC_URL;
    else process.env.ARCHWAY_PUBLIC_URL = savedPublicUrl;
  }
});

test("a mapping that does not list the image is stale and throws, even when it lists none", () => {
  const unmapped = "https://assets.example.com/unmapped.jpg";
  const stale = { message: `No hosted image mapping for ${unmapped} in demo-root` };
  assert.throws(() => storedImageUrl(MAPPING, unmapped), stale);
  assert.throws(() => storedImageUrl({ ...MAPPING, fromFile: true }, unmapped), stale);
  assert.throws(() => storedImageUrl({ ...MAPPING, images: {}, fromFile: true }, unmapped), stale);
});

test("the mapping file is CLOUDINARY_MAP_PATH, else the oracle checkout's, else an empty mapping", () => {
  const saved = { map: process.env.CLOUDINARY_MAP_PATH, oracle: process.env.ARCHWAY_ORACLE_DIR };
  const dir = mkdtempSync(join(tmpdir(), "image-mapping-"));
  try {
    delete process.env.CLOUDINARY_MAP_PATH;
    delete process.env.ARCHWAY_ORACLE_DIR;
    assert.deepEqual(loadMapping(), { cloudName: "demo", root: "archway-commerce/demo", images: {}, fromFile: false });
    process.env.ARCHWAY_ORACLE_DIR = dir;
    assert.deepEqual(loadMapping(), { cloudName: "demo", root: "archway-commerce/demo", images: {}, fromFile: false }, "an oracle checkout without a mapping");
    mkdirSync(dirname(join(dir, ORACLE_MAPPING)));
    writeFileSync(join(dir, ORACLE_MAPPING), JSON.stringify(MAPPING));
    assert.deepEqual(loadMapping(), { ...MAPPING, fromFile: true });
    assert.throws(() => storedImageUrl(loadMapping(), "https://assets.example.com/unmapped.jpg"), /No hosted image mapping/);
    const explicit = join(dir, "explicit.json");
    process.env.CLOUDINARY_MAP_PATH = explicit;
    assert.throws(() => loadMapping(), /CLOUDINARY_MAP_PATH names no file/);
    writeFileSync(explicit, JSON.stringify({ ...MAPPING, cloudName: "explicit" }));
    assert.equal(loadMapping().cloudName, "explicit");
    assert.equal(loadMapping().fromFile, true);
  } finally {
    for (const [name, value] of [["CLOUDINARY_MAP_PATH", saved.map], ["ARCHWAY_ORACLE_DIR", saved.oracle]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two source URLs cannot share one stored URL", () => {
  assert.equal(sourceUrlIndex(MAPPING).size, 2);
  assert.throws(() => sourceUrlIndex({ ...MAPPING, images: { [SOURCE]: mapped("tee"), "https://assets.example.com/c.jpg": mapped("tee") } }), /map to the same Cloudinary URL/);
});

test("conformance maps only a whole stored URL back to its source URL", () => {
  const [source, entry] = Object.entries(MAPPING.images)[0];
  const input = { whole: entry.deliveryUrl, nested: [{ url: entry.deliveryUrl }], embedded: `<img src="${entry.deliveryUrl}">`, other: "https://res.cloudinary.com/x/image/upload/v1/other.jpg", n: 3 };
  const { value, replaced } = restoreSourceImageUrls(input, MAPPING);
  assert.equal(replaced, 2);
  assert.deepEqual(value, { ...input, whole: source, nested: [{ url: source }] });
});
