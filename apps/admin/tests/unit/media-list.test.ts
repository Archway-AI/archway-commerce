import { describe, expect, it } from "vitest";
import {
  addMediaUrl,
  commitProductMedia,
  mediaPayload,
  moveMedia,
  setMediaAlt,
  uploadAndAttachMedia,
  type MediaApiCaller,
} from "../../src/lib/media-list.ts";
import type { AdminApiResult } from "../../src/lib/product-save.ts";
import type { ProductMediaItem } from "../../src/lib/engine-types.ts";

const a: ProductMediaItem = { id: "m-1", url: "https://cdn.example.com/a.png", alt: "A" };
const b: ProductMediaItem = { id: "m-2", url: "https://cdn.example.com/b.png", alt: "B" };
const c: ProductMediaItem = { id: "m-3", url: "https://cdn.example.com/c.png", alt: "C" };

describe("product media list", () => {
  it("adds an image by URL with alt text defaulting to the title, and refuses a bad or repeated URL", () => {
    expect(addMediaUrl([a], " https://cdn.example.com/b.png ", "Lamp")).toEqual({
      ok: true,
      items: [a, { url: "https://cdn.example.com/b.png", alt: "Lamp" }],
    });
    expect(addMediaUrl([a], "ftp://x/y.png", "Lamp")).toEqual({
      ok: false,
      error: "Enter a web address that starts with http:// or https://.",
    });
    expect(addMediaUrl([a], "not a url", "Lamp").ok).toBe(false);
    expect(addMediaUrl([a], a.url, "Lamp")).toEqual({
      ok: false,
      error: "That image is already on this product.",
    });
  });

  it("moves an image one place and stops at the ends", () => {
    expect(moveMedia([a, b, c], 2, -1)).toEqual([a, c, b]);
    expect(moveMedia([a, b, c], 0, -1)).toEqual([a, b, c]);
    expect(moveMedia([a, b, c], 2, 1)).toEqual([a, b, c]);
    expect(moveMedia([a, b, c], 0, 1)).toEqual([b, a, c]);
  });

  it("changes one image's alt text", () => {
    expect(setMediaAlt([a, b], 1, "Back view")).toEqual([a, { ...b, alt: "Back view" }]);
  });

  it("sends the list in order as originalSource and alt, the title standing in for a blank alt", () => {
    expect(mediaPayload([a, { url: b.url, alt: "" }], "Lamp")).toEqual({
      media: [
        { originalSource: a.url, alt: "A" },
        { originalSource: b.url, alt: "Lamp" },
      ],
      replace: true,
    });
  });
});

describe("product media immediate commit & upload error handling", () => {
  it("reverts items to saved state and surfaces attachment error when PUT /products/:id/media fails", async () => {
    const api: MediaApiCaller = async <T,>() =>
      ({ ok: false, status: 500, data: null, pending: null, error: "Media attach failed" }) as AdminApiResult<T>;
    const outcome = await commitProductMedia(api, "prod-1", [a, b], [a], "Lamp");
    expect(outcome).toEqual({
      kind: "error",
      items: [a],
      savedItems: [a],
      message: "Media attach failed",
    });
  });

  it("reverts items to saved state when attachment is pending owner approval", async () => {
    const api: MediaApiCaller = async <T,>() =>
      ({
        ok: true,
        status: 202,
        data: null,
        pending: { requestId: "req-1", reason: "Needs approval" },
        error: null,
      }) as AdminApiResult<T>;
    const outcome = await commitProductMedia(api, "prod-1", [a, b], [a], "Lamp");
    expect(outcome).toEqual({
      kind: "pending",
      items: [a],
      savedItems: [a],
      requestId: "req-1",
      reason: "Needs approval",
    });
  });

  it("never clobbers an attachment error with an upload-success message and reverts tiles", async () => {
    const upload = async () => ({
      ok: true as const,
      fileId: "file-uuid-not-media-id",
      url: "https://cdn.example.com/new.png",
      mimeType: "image/png",
    });
    const api: MediaApiCaller = async <T,>(path: string, init: { method: string }) => {
      if (init.method === "PUT" && path === "/products/prod-1/media") {
        return { ok: false, status: 400, data: null, pending: null, error: "Image host rejected" } as AdminApiResult<T>;
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected" } as AdminApiResult<T>;
    };
    const file = new File(["png"], "new.png", { type: "image/png" });
    const outcome = await uploadAndAttachMedia({
      files: [file],
      savedItems: [a],
      title: "Lamp",
      mode: "edit",
      productId: "prod-1",
      upload,
      api,
    });
    expect(outcome.kind).toBe("error");
    expect(outcome.items).toEqual([a]);
    expect(outcome.savedItems).toEqual([a]);
    if (outcome.kind === "error") {
      expect(outcome.message).toContain("Image host rejected");
      expect(outcome.message).not.toMatch(/^Uploaded \d+ image/);
    }
  });

  it("hydrates persisted cm__media ids (not cm__files id) when upload and attach succeed", async () => {
    const upload = async () => ({
      ok: true as const,
      fileId: "file-uuid-not-media-id",
      url: "https://cdn.example.com/new.png",
      mimeType: "image/png",
    });
    const api: MediaApiCaller = async <T,>(path: string, init: { method: string }) => {
      if (init.method === "PUT" && path === "/products/prod-1/media") {
        return { ok: true, status: 200, data: { id: "prod-1", added: 1 } as T, pending: null, error: null };
      }
      if (init.method === "GET" && path === "/products/prod-1") {
        return {
          ok: true,
          status: 200,
          data: {
            media: [
              a,
              { id: "real-media-uuid", url: "https://cdn.example.com/new.png", alt: "Lamp", position: 1, mimeType: "image/png" },
            ],
          } as T,
          pending: null,
          error: null,
        };
      }
      return { ok: false, status: 500, data: null, pending: null, error: "unexpected" } as AdminApiResult<T>;
    };
    const file = new File(["png"], "new.png", { type: "image/png" });
    const outcome = await uploadAndAttachMedia({
      files: [file],
      savedItems: [a],
      title: "Lamp",
      mode: "edit",
      productId: "prod-1",
      upload,
      api,
    });
    expect(outcome.kind).toBe("ok");
    expect(outcome.items[1]?.id).toBe("real-media-uuid");
    expect(outcome.savedItems[1]?.id).toBe("real-media-uuid");
  });

  it("surfaces partial upload errors even when another file attaches successfully", async () => {
    let calls = 0;
    const upload = async (file: File) => {
      calls += 1;
      if (calls === 1) return { ok: false as const, error: `Could not upload ${file.name}.` };
      return { ok: true as const, fileId: "f-2", url: "https://cdn.example.com/ok.png", mimeType: "image/png" };
    };
    const api: MediaApiCaller = async <T,>(path: string, init: { method: string }) => {
      if (init.method === "PUT" && path === "/products/prod-1/media") {
        return { ok: true, status: 200, data: { id: "prod-1", added: 1 } as T, pending: null, error: null };
      }
      return { ok: false, status: 404, data: null, pending: null, error: "not found" } as AdminApiResult<T>;
    };
    const bad = new File(["bad"], "bad.png", { type: "image/png" });
    const ok = new File(["ok"], "ok.png", { type: "image/png" });
    const outcome = await uploadAndAttachMedia({
      files: [bad, ok],
      savedItems: [a],
      title: "Lamp",
      mode: "edit",
      productId: "prod-1",
      upload,
      api,
    });
    expect(outcome.kind).toBe("error");
    expect(outcome.savedItems).toHaveLength(2);
    if (outcome.kind === "error") {
      expect(outcome.message).toContain("Could not upload bad.png.");
    }
  });
});
