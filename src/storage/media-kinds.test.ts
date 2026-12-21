// Videos and 3D models in the storage port: each kind has its own cap, a file must be what its type and name say, and each storage keeps it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { cloudinaryStorage } from "./cloudinary.ts";
import { memoryStorage } from "./memory.ts";
import { fileKindOf, isSafeStoredPath, MAX_IMAGE_BYTES, MAX_MODEL_BYTES, MAX_VIDEO_BYTES, uploadContentType } from "./port.ts";
import { GLB, MP4, PNG, USDZ, WEBM, zipEntry } from "./test-support.ts";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const TYPES = [
  { filename: "clip.mp4", contentType: "video/mp4", bytes: MP4, ext: "mp4" },
  { filename: "clip.webm", contentType: "video/webm", bytes: WEBM, ext: "webm" },
  { filename: "chair.glb", contentType: "model/gltf-binary", bytes: GLB, ext: "glb" },
  { filename: "chair.usdz", contentType: "model/vnd.usdz+zip", bytes: USDZ, ext: "usdz" },
];
const refused = (message: RegExp) => (error: unknown) => error instanceof WriteError && error.status === 400 && message.test(error.message);
const put = (filename: string, contentType: string, bytes: Uint8Array) => memoryStorage().put({ orgId: ORG, filename, contentType, bytes });

describe("video and 3D model uploads", () => {
  for (const { filename, contentType, bytes, ext } of TYPES) {
    test(`${ext} is stored under a safe name and read back with its type`, async () => {
      const port = memoryStorage();
      const stored = await port.put({ orgId: ORG, filename, contentType, bytes });
      const name = stored.key.split("/")[1];
      assert.ok(name.endsWith(`.${ext}`) && isSafeStoredPath(ORG, name));
      assert.deepEqual(await port.read!(ORG, name), { bytes, contentType });
    });
  }

  test("each kind has its own cap, checked before the contents", async () => {
    const over = (limit: number) => new Uint8Array(limit + 1);
    await assert.rejects(put("a.png", "image/png", over(MAX_IMAGE_BYTES)), refused(/^Image exceeds maximum size of 5 MiB/));
    await assert.rejects(put("a.mp4", "video/mp4", over(MAX_VIDEO_BYTES)), refused(/^Video exceeds maximum size of 25 MiB/));
    await assert.rejects(put("a.glb", "model/gltf-binary", over(MAX_MODEL_BYTES)), refused(/^3D model exceeds maximum size of 20 MiB/));
    const large = new Uint8Array(MAX_IMAGE_BYTES + 1);
    large.set(MP4);
    assert.equal((await put("a.mp4", "video/mp4", large)).sizeBytes, large.byteLength);
  });

  test("a file whose contents are not its type is refused", async () => {
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    for (const { filename, contentType } of [...TYPES, { filename: "a.png", contentType: "image/png" }]) {
      await assert.rejects(put(filename, contentType, html), refused(/contents are not/), contentType);
    }
    await assert.rejects(put("a.mp4", "video/mp4", WEBM), refused(/contents are not/));
    await assert.rejects(put("a.usdz", "model/vnd.usdz+zip", zipEntry("word/document.xml")), refused(/contents are not/), "any other zip");
    await assert.rejects(put("a.glb", "model/gltf-binary", GLB.subarray(0, GLB.byteLength - 1)), refused(/contents are not/), "a cut off model");
  });

  test("a video or model must carry its own extension", async () => {
    await assert.rejects(put("clip.html", "video/mp4", MP4), refused(/must be named \.mp4 or \.m4v/));
    await assert.rejects(put("chair.usdz", "model/gltf-binary", GLB), refused(/must be named \.glb/));
  });

  test("a type a browser does not know comes from the extension; an unknown one is refused", () => {
    assert.equal(uploadContentType("chair.GLB", ""), "model/gltf-binary");
    assert.equal(uploadContentType("chair.usdz", "application/octet-stream"), "model/vnd.usdz+zip");
    assert.throws(() => uploadContentType("page.html", ""), refused(/Unsupported media type/));
    assert.throws(() => uploadContentType("clip.mp4", "text/html"), refused(/Unsupported media type/));
  });

  test("a model is a generic file in cm__files", () => {
    assert.deepEqual(["image/png", "video/webm", "model/gltf-binary", "model/vnd.usdz+zip", "text/html"].map(fileKindOf), ["image", "video", "generic_file", "generic_file", null]);
  });

  test("Cloudinary takes each kind at its own resource type, for the upload and the delete", async () => {
    const calls: { path: string; publicId: string }[] = [];
    const port = cloudinaryStorage({
      cloudName: "demo", apiKey: "key", apiSecret: "secret",
      fetchImpl: async (url, init) => {
        const publicId = String((init!.body as FormData).get("public_id"));
        calls.push({ path: new URL(String(url)).pathname, publicId });
        return Response.json({ secure_url: `https://res.cloudinary.com/demo/${publicId}` });
      },
    });
    for (const [filename, contentType, bytes, type] of [["a.png", "image/png", PNG, "image"], ["a.mp4", "video/mp4", MP4, "video"], ["a.glb", "model/gltf-binary", GLB, "raw"]] as const) {
      calls.length = 0;
      const { key } = await port.put({ orgId: ORG, filename, contentType, bytes });
      await port.delete!(key);
      const publicId = type === "raw" ? key : key.replace(/\.\w+$/, "");
      assert.deepEqual(calls, [{ path: `/v1_1/demo/${type}/upload`, publicId }, { path: `/v1_1/demo/${type}/destroy`, publicId }]);
    }
  });
});
