// GET /api/media/:orgId/:filename: serves the engine's stored files, passes a video player's byte range on, and serves no other name.
import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../src/app/api/media/[orgId]/[filename]/route.ts";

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
