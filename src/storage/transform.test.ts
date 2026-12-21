// Image transform port: Shopify's ImageTransformInput in, URLs out, for each adapter. Pure URL builders, so no fakes are needed.
// Expected URLs are written out in full. The imgproxy signatures were computed with openssl, not with the code under test.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CANONICAL_WIDTHS,
  ImageTransformError,
  cloudflareTransform,
  cloudinaryTransform,
  imgproxyTransform,
  noTransform,
  parseImageTransform,
  signImgproxyPath,
  snapResize,
  snapWidth,
  transformedUrl,
} from "./transform.ts";
import type { CropRegion } from "./transform.ts";

const SOURCE = "https://cdn.example.com/media/a.jpg";
const SOURCE_B64 = "aHR0cHM6Ly9jZG4uZXhhbXBsZS5jb20vbWVkaWEvYS5qcGc";
const REGIONS: CropRegion[] = ["CENTER", "TOP", "BOTTOM", "LEFT", "RIGHT"];

describe("parseImageTransform", () => {
  test("nothing asked gives null", () => {
    assert.equal(parseImageTransform(null), null);
    assert.equal(parseImageTransform(undefined), null);
    assert.equal(parseImageTransform({}), null);
    assert.equal(parseImageTransform({ maxWidth: null, maxHeight: null, crop: null, scale: null, preferredContentType: null }), null);
  });

  test("scale multiplies both sides and defaults to 1", () => {
    assert.deepEqual(parseImageTransform({ maxWidth: 300, maxHeight: 200 }), { width: 300, height: 200 });
    assert.deepEqual(parseImageTransform({ maxWidth: 300, maxHeight: 200, scale: 2 }), { width: 600, height: 400 });
    assert.deepEqual(parseImageTransform({ maxWidth: 100, scale: 3 }), { width: 300 });
  });

  test("scale or crop alone ask for nothing", () => {
    assert.equal(parseImageTransform({ scale: 2 }), null);
    assert.equal(parseImageTransform({ crop: "CENTER" }), null);
  });

  test("a format alone is a transform", () => {
    assert.deepEqual(parseImageTransform({ preferredContentType: "WEBP" }), { format: "WEBP" });
  });

  test("bounds are 1..5760 for sizes and 1..3 for scale", () => {
    assert.deepEqual(parseImageTransform({ maxWidth: 1, maxHeight: 5760 }), { width: 1, height: 5760 });
    for (const bad of [{ maxWidth: 0 }, { maxWidth: 5761 }, { maxHeight: 0 }, { maxHeight: -4 }, { maxHeight: 5761 }, { maxWidth: 1.5 }, { maxWidth: Number.NaN }, { scale: 0 }, { scale: 4 }, { scale: 1.5 }]) {
      assert.throws(() => parseImageTransform(bad), ImageTransformError, JSON.stringify(bad));
    }
  });

  test("crop needs both sides and is dropped with one", () => {
    assert.deepEqual(parseImageTransform({ maxWidth: 300, maxHeight: 200, crop: "TOP" }), { width: 300, height: 200, crop: "TOP" });
    assert.deepEqual(parseImageTransform({ maxWidth: 300, maxHeight: 200, crop: "CENTER" }), { width: 300, height: 200, crop: "CENTER" });
    assert.deepEqual(parseImageTransform({ maxWidth: 300, crop: "TOP" }), { width: 300 });
    assert.deepEqual(parseImageTransform({ maxHeight: 200, crop: "LEFT" }), { height: 200 });
  });

  test("an unknown crop or content type is ignored, not an error", () => {
    assert.deepEqual(parseImageTransform({ maxWidth: 300, maxHeight: 200, crop: "DIAGONAL", preferredContentType: "GIF" }), { width: 300, height: 200 });
  });
});

describe("transformedUrl", () => {
  test("returns the source untouched when nothing is asked, for every adapter", () => {
    const ports = [noTransform(), cloudflareTransform({ zoneUrl: "https://shop.example.com" }), cloudinaryTransform({ cloudName: "demo" }), imgproxyTransform({ baseUrl: "https://img.example.com" })];
    for (const port of ports) assert.equal(transformedUrl(port, SOURCE, parseImageTransform({})), SOURCE, port.kind);
  });

  test("goes from Shopify's input to a URL", () => {
    const port = cloudflareTransform({ zoneUrl: "https://shop.example.com" });
    const resize = parseImageTransform({ maxWidth: 150, maxHeight: 100, scale: 2, crop: "BOTTOM", preferredContentType: "WEBP" });
    assert.equal(transformedUrl(port, SOURCE, resize), `https://shop.example.com/cdn-cgi/image/width=300,height=200,fit=cover,gravity=bottom,format=webp/${SOURCE}`);
  });
});

describe("none", () => {
  test("returns the source whatever is asked", () => {
    assert.equal(noTransform().kind, "none");
    assert.equal(noTransform().url(SOURCE, { width: 300, height: 200, crop: "TOP", format: "WEBP" }), SOURCE);
  });
});

describe("cloudflare", () => {
  const port = cloudflareTransform({ zoneUrl: "https://shop.example.com/" });

  test("fit never enlarges", () => {
    assert.equal(port.kind, "cloudflare");
    assert.equal(port.url(SOURCE, { width: 300 }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/${SOURCE}`);
    assert.equal(port.url(SOURCE, { height: 200 }), `https://shop.example.com/cdn-cgi/image/height=200,fit=scale-down/${SOURCE}`);
    assert.equal(port.url(SOURCE, { width: 300, height: 200 }), `https://shop.example.com/cdn-cgi/image/width=300,height=200,fit=scale-down/${SOURCE}`);
  });

  test("crop covers the box and keeps the named region", () => {
    const expected: Record<CropRegion, string> = {
      CENTER: "width=300,height=200,fit=cover",
      TOP: "width=300,height=200,fit=cover,gravity=top",
      BOTTOM: "width=300,height=200,fit=cover,gravity=bottom",
      LEFT: "width=300,height=200,fit=cover,gravity=left",
      RIGHT: "width=300,height=200,fit=cover,gravity=right",
    };
    for (const crop of REGIONS) assert.equal(port.url(SOURCE, { width: 300, height: 200, crop }), `https://shop.example.com/cdn-cgi/image/${expected[crop]}/${SOURCE}`, crop);
  });

  test("converts to WEBP and JPEG", () => {
    assert.equal(port.url(SOURCE, { width: 300, format: "WEBP" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down,format=webp/${SOURCE}`);
    assert.equal(port.url(SOURCE, { width: 300, format: "JPG" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down,format=jpeg/${SOURCE}`);
    assert.equal(port.url(SOURCE, { format: "WEBP" }), `https://shop.example.com/cdn-cgi/image/format=webp/${SOURCE}`);
  });

  test("ignores PNG, which Cloudflare cannot output", () => {
    assert.equal(port.url(SOURCE, { width: 300, format: "PNG" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/${SOURCE}`);
    assert.equal(port.url(SOURCE, { format: "PNG" }), SOURCE);
  });

  test("a source on the zone's own origin is sent as a path and query", () => {
    assert.equal(port.url("https://shop.example.com/uploads/a.jpg?v=3", { width: 300 }), "https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/uploads/a.jpg?v=3");
    assert.equal(port.url("/uploads/a.jpg", { width: 300 }), "https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/uploads/a.jpg");
  });

  test("leaves a source Cloudflare cannot fetch alone", () => {
    assert.equal(port.url("data:image/png;base64,AAAA", { width: 300 }), "data:image/png;base64,AAAA");
  });

  test("rejects a zone URL that is not http(s)", () => {
    assert.throws(() => cloudflareTransform({ zoneUrl: "shop.example.com" }), ImageTransformError);
  });
});

describe("cloudinary", () => {
  const port = cloudinaryTransform({ cloudName: "demo" });
  const upload = "https://res.cloudinary.com/demo/image/upload";

  test("adds a component to an upload URL after the existing transformations and before the version", () => {
    assert.equal(port.kind, "cloudinary");
    assert.equal(port.url(`${upload}/f_auto,q_auto/v1/archway-commerce/x.jpg`, { width: 300 }), `${upload}/f_auto,q_auto/c_limit,w_300/v1/archway-commerce/x.jpg`);
    assert.equal(port.url(`${upload}/f_auto,q_auto/w_800/v1/x.jpg`, { width: 300 }), `${upload}/f_auto,q_auto/w_800/c_limit,w_300/v1/x.jpg`);
  });

  test("adds a component to an upload URL with no transformations", () => {
    assert.equal(port.url(`${upload}/v1/archway-commerce/x.jpg`, { width: 300, height: 200 }), `${upload}/c_limit,h_200,w_300/v1/archway-commerce/x.jpg`);
    assert.equal(port.url(`${upload}/x.jpg`, { height: 200 }), `${upload}/c_limit,h_200/x.jpg`);
  });

  test("tells existing transformations from folders when there is no version", () => {
    assert.equal(port.url(`${upload}/f_auto,q_auto/archway/x.jpg`, { width: 300 }), `${upload}/f_auto,q_auto/c_limit,w_300/archway/x.jpg`);
    assert.equal(port.url(`${upload}/my_folder/x.jpg`, { width: 300 }), `${upload}/c_limit,w_300/my_folder/x.jpg`);
  });

  test("keeps the query string of an upload URL", () => {
    assert.equal(port.url(`${upload}/v1/x.jpg?_a=abc`, { width: 300 }), `${upload}/c_limit,w_300/v1/x.jpg?_a=abc`);
  });

  test("crops with c_fill and a compass gravity for each region", () => {
    const expected: Record<CropRegion, string> = {
      CENTER: "c_fill,g_center,h_200,w_300",
      TOP: "c_fill,g_north,h_200,w_300",
      BOTTOM: "c_fill,g_south,h_200,w_300",
      LEFT: "c_fill,g_west,h_200,w_300",
      RIGHT: "c_fill,g_east,h_200,w_300",
    };
    for (const crop of REGIONS) assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, height: 200, crop }), `${upload}/${expected[crop]}/v1/x.jpg`, crop);
  });

  test("converts formats", () => {
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, format: "JPG" }), `${upload}/c_limit,f_jpg,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, format: "PNG" }), `${upload}/c_limit,f_png,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, format: "WEBP" }), `${upload}/c_limit,f_webp,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { format: "WEBP" }), `${upload}/f_webp/v1/x.jpg`);
  });

  test("fetches a foreign URL with the whole URL escaped", () => {
    assert.equal(port.url("https://cdn.example.com/media/a.jpg", { width: 300 }), "https://res.cloudinary.com/demo/image/fetch/c_limit,w_300/https%3A%2F%2Fcdn.example.com%2Fmedia%2Fa.jpg");
    assert.equal(port.url("https://cdn.example.com/a b.jpg?x=1&y=2", { width: 300, height: 200, crop: "LEFT" }), "https://res.cloudinary.com/demo/image/fetch/c_fill,g_west,h_200,w_300/https%3A%2F%2Fcdn.example.com%2Fa%20b.jpg%3Fx%3D1%26y%3D2");
  });

  test("fetches an upload URL of another cloud", () => {
    assert.equal(port.url("https://res.cloudinary.com/other/image/upload/v1/x.jpg", { width: 300 }), "https://res.cloudinary.com/demo/image/fetch/c_limit,w_300/https%3A%2F%2Fres.cloudinary.com%2Fother%2Fimage%2Fupload%2Fv1%2Fx.jpg");
  });

  test("leaves a source that is not an absolute http(s) URL alone", () => {
    assert.equal(port.url("/uploads/a.jpg", { width: 300 }), "/uploads/a.jpg");
  });
});

describe("imgproxy", () => {
  const KEY = "736563726574";
  const SALT = "68656C6C6F";
  const signed = imgproxyTransform({ baseUrl: "https://img.example.com/", key: KEY, salt: SALT });
  const insecure = imgproxyTransform({ baseUrl: "https://img.example.com" });

  test("signs the path with the key and salt", () => {
    assert.equal(signed.kind, "imgproxy");
    assert.equal(signed.url(SOURCE, { width: 300 }), `https://img.example.com/qEaqDkeWgbExqA8f0H1ioZg6AIvhNJvB2a2YgEyJgzU/rs:fit:300:0:0/${SOURCE_B64}`);
    assert.equal(signed.url(SOURCE, { width: 300, height: 200, crop: "BOTTOM", format: "WEBP" }), `https://img.example.com/Sou85WBm3a8DlJ0568kSLIX3wfTQMYJGNyl_pR3fz0A/rs:fill:300:200:0/g:so/${SOURCE_B64}.webp`);
  });

  test("without a key and salt the signature segment is insecure", () => {
    assert.equal(insecure.url(SOURCE, { width: 300 }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}`);
    assert.equal(imgproxyTransform({ baseUrl: "https://img.example.com", key: "", salt: "" }).url(SOURCE, { width: 300 }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}`);
  });

  test("fit leaves a missing side at 0", () => {
    assert.equal(insecure.url(SOURCE, { height: 200 }), `https://img.example.com/insecure/rs:fit:0:200:0/${SOURCE_B64}`);
    assert.equal(insecure.url(SOURCE, { width: 300, height: 200 }), `https://img.example.com/insecure/rs:fit:300:200:0/${SOURCE_B64}`);
  });

  test("crops with fill and a gravity for each region", () => {
    const expected: Record<CropRegion, string> = { CENTER: "ce", TOP: "no", BOTTOM: "so", LEFT: "we", RIGHT: "ea" };
    for (const crop of REGIONS) assert.equal(insecure.url(SOURCE, { width: 300, height: 200, crop }), `https://img.example.com/insecure/rs:fill:300:200:0/g:${expected[crop]}/${SOURCE_B64}`, crop);
  });

  test("converts formats with the file extension", () => {
    assert.equal(insecure.url(SOURCE, { width: 300, format: "JPG" }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}.jpg`);
    assert.equal(insecure.url(SOURCE, { width: 300, format: "PNG" }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}.png`);
    assert.equal(insecure.url(SOURCE, { width: 300, format: "WEBP" }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}.webp`);
    assert.equal(insecure.url(SOURCE, { format: "WEBP" }), `https://img.example.com/insecure/rs:fit:0:0:0/${SOURCE_B64}.webp`);
  });

  test("signs imgproxy's documented example to the documented signature", () => {
    const path = "/rs:fill:300:400:0/g:sm/aHR0cDovL2V4YW1w/bGUuY29tL2ltYWdl/cy9jdXJpb3NpdHku/anBn.png";
    assert.equal(signImgproxyPath(KEY, SALT, path), "oKfUtW34Dvo2BGQehJFR4Nr0_rIjOtdtzJ3QFsUcXH8");
  });

  test("a key without a salt, or a key that is not hex, fails at construction", () => {
    assert.throws(() => imgproxyTransform({ baseUrl: "https://img.example.com", key: KEY }), ImageTransformError);
    assert.throws(() => imgproxyTransform({ baseUrl: "https://img.example.com", salt: SALT }), ImageTransformError);
    assert.throws(() => imgproxyTransform({ baseUrl: "https://img.example.com", key: "secret", salt: SALT }), ImageTransformError);
  });

  test("leaves a source with no scheme alone", () => {
    assert.equal(insecure.url("/uploads/a.jpg", { width: 300 }), "/uploads/a.jpg");
  });
});

describe("auto-format (opt-in)", () => {
  const upload = "https://res.cloudinary.com/demo/image/upload";

  test("off by default: no adapter adds a format the caller did not ask for", () => {
    assert.equal(cloudflareTransform({ zoneUrl: "https://shop.example.com" }).url(SOURCE, { width: 300 }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/${SOURCE}`);
    assert.equal(cloudinaryTransform({ cloudName: "demo" }).url(`${upload}/v1/x.jpg`, { width: 300 }), `${upload}/c_limit,w_300/v1/x.jpg`);
  });

  test("cloudflare lets the CDN pick AVIF/WebP with format=auto", () => {
    const port = cloudflareTransform({ zoneUrl: "https://shop.example.com", autoFormat: true });
    assert.equal(port.url(SOURCE, { width: 300 }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down,format=auto/${SOURCE}`);
    assert.equal(port.url(SOURCE, { width: 300, height: 200, crop: "TOP" }), `https://shop.example.com/cdn-cgi/image/width=300,height=200,fit=cover,gravity=top,format=auto/${SOURCE}`);
  });

  test("cloudflare keeps an asked content type exact, and an asked PNG still keeps the source format", () => {
    const port = cloudflareTransform({ zoneUrl: "https://shop.example.com", autoFormat: true });
    assert.equal(port.url(SOURCE, { width: 300, format: "WEBP" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down,format=webp/${SOURCE}`);
    assert.equal(port.url(SOURCE, { width: 300, format: "JPG" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down,format=jpeg/${SOURCE}`);
    assert.equal(port.url(SOURCE, { width: 300, format: "PNG" }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/${SOURCE}`);
    assert.equal(port.url(SOURCE, { format: "PNG" }), SOURCE);
  });

  test("cloudinary adds f_auto,q_auto when no content type is asked", () => {
    const port = cloudinaryTransform({ cloudName: "demo", autoFormat: true });
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300 }), `${upload}/c_limit,f_auto,q_auto,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, height: 200, crop: "TOP" }), `${upload}/c_fill,f_auto,g_north,h_200,q_auto,w_300/v1/x.jpg`);
    assert.equal(port.url(SOURCE, { height: 200 }), `https://res.cloudinary.com/demo/image/fetch/c_limit,f_auto,h_200,q_auto/${encodeURIComponent(SOURCE)}`);
  });

  test("cloudinary keeps an asked JPG, PNG or WEBP exact", () => {
    const port = cloudinaryTransform({ cloudName: "demo", autoFormat: true });
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, format: "JPG" }), `${upload}/c_limit,f_jpg,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { width: 300, format: "PNG" }), `${upload}/c_limit,f_png,w_300/v1/x.jpg`);
    assert.equal(port.url(`${upload}/v1/x.jpg`, { format: "WEBP" }), `${upload}/f_webp/v1/x.jpg`);
  });

  test("imgproxy stays extensionless, so its Accept-header detection answers AVIF or WebP; an asked type keeps its extension", () => {
    const port = imgproxyTransform({ baseUrl: "https://img.example.com", key: "736563726574", salt: "68656C6C6F", autoFormat: true });
    // The same URL and signature as without autoFormat: imgproxy negotiates on its own.
    assert.equal(port.url(SOURCE, { width: 300 }), `https://img.example.com/qEaqDkeWgbExqA8f0H1ioZg6AIvhNJvB2a2YgEyJgzU/rs:fit:300:0:0/${SOURCE_B64}`);
    const insecure = imgproxyTransform({ baseUrl: "https://img.example.com", autoFormat: true });
    assert.equal(insecure.url(SOURCE, { width: 300, height: 200, crop: "CENTER" }), `https://img.example.com/insecure/rs:fill:300:200:0/g:ce/${SOURCE_B64}`);
    assert.equal(insecure.url(SOURCE, { width: 300, format: "PNG" }), `https://img.example.com/insecure/rs:fit:300:0:0/${SOURCE_B64}.png`);
  });

  test("nothing asked still returns the source untouched", () => {
    for (const port of [cloudflareTransform({ zoneUrl: "https://shop.example.com", autoFormat: true }), cloudinaryTransform({ cloudName: "demo", autoFormat: true }), imgproxyTransform({ baseUrl: "https://img.example.com", autoFormat: true })]) {
      assert.equal(transformedUrl(port, SOURCE, parseImageTransform({ scale: 2 })), SOURCE, port.kind);
    }
  });
});

describe("width-bucket snapping (opt-in)", () => {
  test("the canonical buckets", () => {
    assert.deepEqual(CANONICAL_WIDTHS, [160, 320, 480, 640, 800, 1024, 1280, 1600, 1920, 2400]);
    assert.ok(Object.isFrozen(CANONICAL_WIDTHS));
  });

  test("snaps up to the next bucket and never below the request", () => {
    assert.equal(snapWidth(1), 160);
    assert.equal(snapWidth(160), 160);
    assert.equal(snapWidth(320), 320, "an exact bucket stays");
    assert.equal(snapWidth(321), 480, "between buckets goes up");
    assert.equal(snapWidth(1025), 1280);
    assert.equal(snapWidth(2400), 2400);
    assert.equal(snapWidth(2401), 2401, "above every bucket: as asked");
    assert.equal(snapWidth(5760), 5760);
    assert.equal(snapWidth(6000), 6000, "maxWidth times scale past 5760 is never shrunk");
  });

  test("custom buckets: unsorted, non-integers ignored, a bucket past 5760 caps at 5760", () => {
    assert.equal(snapWidth(500, [1000, 600, 800]), 600);
    assert.equal(snapWidth(500, [550.5, 700]), 700);
    assert.equal(snapWidth(5000, [8000]), 5760);
    assert.equal(snapWidth(500, []), 500);
  });

  test("with both sides the height follows, so a crop keeps its aspect ratio", () => {
    assert.deepEqual(snapResize({ width: 300, height: 200, crop: "CENTER" }, CANONICAL_WIDTHS), { width: 320, height: 213, crop: "CENTER" });
    assert.deepEqual(snapResize({ width: 300, height: 200 }, CANONICAL_WIDTHS), { width: 320, height: 213 });
    assert.deepEqual(snapResize({ width: 2000, height: 5000 }, CANONICAL_WIDTHS), { width: 2400, height: 5760 }, "height capped at 5760");
    assert.deepEqual(snapResize({ width: 300, height: 5760 }, CANONICAL_WIDTHS), { width: 320, height: 5760 }, "never below the asked height");
  });

  test("leaves a height-only, format-only or already-bucketed resize, and an unset list, alone", () => {
    const heightOnly = { height: 333 };
    assert.equal(snapResize(heightOnly, CANONICAL_WIDTHS), heightOnly);
    const formatOnly = { format: "WEBP" as const };
    assert.equal(snapResize(formatOnly, CANONICAL_WIDTHS), formatOnly);
    const exact = { width: 640 };
    assert.equal(snapResize(exact, CANONICAL_WIDTHS), exact);
    assert.deepEqual(snapResize({ width: 300 }, undefined), { width: 300 });
    assert.deepEqual(snapResize({ width: 300 }, []), { width: 300 });
  });

  test("every adapter snaps when asked and builds the exact width otherwise", () => {
    const upload = "https://res.cloudinary.com/demo/image/upload";
    const cf = cloudflareTransform({ zoneUrl: "https://shop.example.com", snapWidths: CANONICAL_WIDTHS });
    assert.equal(cf.url(SOURCE, { width: 300 }), `https://shop.example.com/cdn-cgi/image/width=320,fit=scale-down/${SOURCE}`);
    assert.equal(cf.url(SOURCE, { width: 300, height: 200, crop: "TOP" }), `https://shop.example.com/cdn-cgi/image/width=320,height=213,fit=cover,gravity=top/${SOURCE}`);
    const cl = cloudinaryTransform({ cloudName: "demo", snapWidths: CANONICAL_WIDTHS });
    assert.equal(cl.url(`${upload}/v1/x.jpg`, { width: 1 }), `${upload}/c_limit,w_160/v1/x.jpg`);
    const ip = imgproxyTransform({ baseUrl: "https://img.example.com", snapWidths: CANONICAL_WIDTHS });
    assert.equal(ip.url(SOURCE, { width: 2500 }), `https://img.example.com/insecure/rs:fit:2500:0:0/${SOURCE_B64}`);
    assert.equal(ip.url(SOURCE, { width: 700, format: "WEBP" }), `https://img.example.com/insecure/rs:fit:800:0:0/${SOURCE_B64}.webp`);
    assert.equal(cloudflareTransform({ zoneUrl: "https://shop.example.com" }).url(SOURCE, { width: 300 }), `https://shop.example.com/cdn-cgi/image/width=300,fit=scale-down/${SOURCE}`);
  });

  test("both options together, from Shopify's input", () => {
    const port = cloudflareTransform({ zoneUrl: "https://shop.example.com", autoFormat: true, snapWidths: CANONICAL_WIDTHS });
    const resize = parseImageTransform({ maxWidth: 150, maxHeight: 100, scale: 2, crop: "BOTTOM" });
    assert.equal(transformedUrl(port, SOURCE, resize), `https://shop.example.com/cdn-cgi/image/width=320,height=213,fit=cover,gravity=bottom,format=auto/${SOURCE}`);
    assert.equal(transformedUrl(port, SOURCE, parseImageTransform({ maxWidth: 5760 })), `https://shop.example.com/cdn-cgi/image/width=5760,fit=scale-down,format=auto/${SOURCE}`);
  });
});
