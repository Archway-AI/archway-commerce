// GET /api/media/:orgId/:filename: serves the engine's stored files, passes a video player's byte range on, and serves no other name.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../src/app/api/media/[orgId]/[filename]/route.ts";
import { GET as getDemo } from "../../src/app/api/media/demo/[folder]/[slug]/route.ts";
import { ProductThumb } from "../../src/components/inv-ui/product-thumb.tsx";
import { SettingsImageInput } from "../../src/components/settings-image-input.tsx";

afterEach(() => vi.unstubAllGlobals());

const ORG = "00000000-0000-4000-8000-0000000000a1";
const FILE = "00000000-0000-4000-8000-0000000000b2";
const get = (filename: string, headers: Record<string, string> = {}) =>
  GET(new Request(`https://admin.example.test/api/media/${ORG}/${filename}`, { headers }), { params: Promise.resolve({ orgId: ORG, filename }) });

test("a range request reaches the engine and its partial answer comes back", async () => {
  const upstream = vi.fn<typeof fetch>(async () => new Response("ftyp", { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 4-7/20" } }));
  vi.stubGlobal("fetch", upstream);
  const res = await get(`${FILE}.mp4`, { range: "bytes=4-7" });
  expect(new Headers(upstream.mock.calls[0]![1]!.headers).get("range")).toBe("bytes=4-7");
  expect([res.status, res.headers.get("content-type"), res.headers.get("content-range"), res.headers.get("x-content-type-options"), await res.text()])
    .toEqual([206, "video/mp4", "bytes 4-7/20", "nosniff", "ftyp"]);
});

test("a range past the end stays a 416", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 416, headers: { "content-range": "bytes */20" } })));
  const res = await get(`${FILE}.webm`, { range: "bytes=99-" });
  expect([res.status, res.headers.get("content-range")]).toEqual([416, "bytes */20"]);
});

test("models are served, any other file name is not", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("glTF", { headers: { "content-type": "model/gltf-binary" } })));
  expect((await get(`${FILE}.glb`)).status).toBe(200);
  expect((await get(`${FILE}.usdz`)).status).toBe(200);
  for (const name of [`${FILE}.html`, `${FILE}.svg`, "..%2Fx.mp4"]) expect((await get(name)).status).toBe(404);
});

test("demo placeholder proxy serves validated SVG paths with strict headers and rejects invalid names", async () => {
  const upstream = vi.fn<typeof fetch>(async () => new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml; charset=utf-8" } }));
  vi.stubGlobal("fetch", upstream);
  const res = await getDemo(new Request("https://admin.example.test/api/media/demo/catalog/abc123.svg"), { params: Promise.resolve({ folder: "catalog", slug: "abc123.svg" }) });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
  expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await res.text()).toBe("<svg/>");
  for (const [folder, slug] of [["../secret", "a.svg"], ["catalog", "bad.html"], ["catalog", "../x.svg"]] as const) {
    const bad = await getDemo(new Request("https://admin.example.test/api/media/demo/bad"), { params: Promise.resolve({ folder, slug }) });
    expect(bad.status).toBe(404);
  }
});

test("ProductThumb proxies demo and local media URLs through same-origin /api/media/ for strict Admin CSP", () => {
  const demo = renderToStaticMarkup(createElement(ProductThumb, { url: "http://127.0.0.1:4318/media/demo/catalog/ceramic-mug.svg", alt: "Mug" }));
  expect(demo).toContain('src="/api/media/demo/catalog/ceramic-mug.svg"');

  const alreadyProxied = renderToStaticMarkup(createElement(ProductThumb, { url: "/api/media/demo/catalog/ceramic-mug.svg", alt: "Mug" }));
  expect(alreadyProxied).toContain('src="/api/media/demo/catalog/ceramic-mug.svg"');

  const external = renderToStaticMarkup(createElement(ProductThumb, { url: "https://cdn.example.com/images/mug.jpg", alt: "Mug" }));
  expect(external).toContain('src="https://cdn.example.com/images/mug.jpg"');
});

test("SettingsImageInput proxies local demo placeholder URLs through /api/media/demo/ while keeping external URLs intact", () => {
  const demo = renderToStaticMarkup(
    createElement(SettingsImageInput, {
      label: "Logo",
      help: "Store logo",
      value: "http://127.0.0.1:4318/media/demo/brand/logo.svg",
      onChange: () => {},
      shape: "wide",
    }),
  );
  expect(demo).toContain('src="/api/media/demo/brand/logo.svg"');

  const relativeDemo = renderToStaticMarkup(
    createElement(SettingsImageInput, {
      label: "Logo",
      help: "Store logo",
      value: "/media/demo/brand/logo.svg",
      onChange: () => {},
      shape: "square",
    }),
  );
  expect(relativeDemo).toContain('src="/api/media/demo/brand/logo.svg"');

  const external = renderToStaticMarkup(
    createElement(SettingsImageInput, {
      label: "Logo",
      help: "Store logo",
      value: "https://cdn.example.com/media/demo/brand/logo.svg",
      onChange: () => {},
      shape: "cover",
    }),
  );
  expect(external).toContain('src="https://cdn.example.com/media/demo/brand/logo.svg"');
});
