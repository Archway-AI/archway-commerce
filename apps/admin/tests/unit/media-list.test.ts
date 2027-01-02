import { describe, expect, it } from "vitest";
import {
  addExternalVideo,
  addMediaUrl,
  commitProductMedia,
  createMediaCommitQueue,
  featuredIndex,
  isExternalVideoUrl,
  mediaPayload,
  mediaThumbUrl,
  mergePersistedMediaIds,
  mergeUploadedMediaIntoDraft,
  moveMedia,
  posterUrl,
  rebaseQueuedMediaList,
  setMediaAlt,
  setMediaPoster,
  uploadAndAttachMedia,
  uploadProblem,
  type MediaApiCaller,
  type MediaCommitOutcome,
  type MediaCommitResolution,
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

const video: ProductMediaItem = { id: "m-4", url: "https://cdn.example.com/spin.mp4", alt: "Spin", kind: "video", previewUrl: "https://cdn.example.com/p.jpg" };
const model: ProductMediaItem = { id: "m-5", url: "https://cdn.example.com/chair.glb", alt: "Chair", kind: "model_3d", previewUrl: null };

describe("videos, external videos and 3D models", () => {
  it("adds a YouTube or Vimeo link with an optional poster, and refuses any other host or a bad poster", () => {
    const link = "https://youtu.be/dQw4w9WgXcQ";
    expect(addExternalVideo([a], ` ${link} `, " https://cdn.example.com/p.jpg ", "Lamp")).toEqual({
      ok: true,
      items: [a, { url: link, alt: "Lamp", kind: "external_video", previewUrl: "https://cdn.example.com/p.jpg" }],
    });
    expect(addExternalVideo([], link, "", "Lamp")).toMatchObject({ ok: true, items: [{ previewUrl: null }] });
    expect(addExternalVideo([], link, "http://cdn.example.com/p.jpg", "Lamp").ok).toBe(false);
    for (const url of ["https://vimeo.com/76979871", "https://player.vimeo.com/video/76979871", "https://www.youtube.com/shorts/dQw4w9WgXcQ"]) expect(isExternalVideoUrl(url)).toBe(true);
    for (const url of ["http://youtu.be/dQw4w9WgXcQ", "javascript:alert(1)", "https://youtube.com.evil.example/embed/dQw4w9WgXcQ", "https://youtube.com@evil.example/embed/dQw4w9WgXcQ", "https://example.com/v"]) {
      expect(addExternalVideo([], url, "", "Lamp").ok).toBe(false);
    }
  });

  it("names an address's kind by its file, and a video link pasted as an image is an external video", () => {
    expect(addMediaUrl([], "https://cdn.example.com/spin.webm?v=1", "Lamp")).toMatchObject({ ok: true, items: [{ kind: "video" }] });
    expect(addMediaUrl([], "https://cdn.example.com/chair.USDZ", "Lamp")).toMatchObject({ ok: true, items: [{ kind: "model_3d" }] });
    expect(addMediaUrl([], "https://vimeo.com/76979871", "Lamp")).toMatchObject({ ok: true, items: [{ kind: "external_video" }] });
  });

  it("never shows a video or model file as an image, and features the first picture", () => {
    expect([a, video, model].map(mediaThumbUrl)).toEqual([a.url, video.previewUrl, null]);
    expect(featuredIndex([model, video, a])).toBe(2);
    expect(featuredIndex([model, video])).toBe(1);
    expect(featuredIndex([model])).toBe(-1);
  });

  it("sends the kind and preview of anything but an image", () => {
    const send = (item: ProductMediaItem) => mediaPayload([item], "Lamp").media[0];
    expect(send(video)).toEqual({ originalSource: video.url, alt: "Spin", kind: "video", previewUrl: video.previewUrl });
    expect(send(setMediaPoster([video], 0, "")[0]!)).toMatchObject({ previewUrl: null });
    expect(send({ ...video, previewUrl: "http://old.example.com/p.jpg" })).not.toHaveProperty("previewUrl");
    expect(send({ ...a, kind: "image", previewUrl: null })).toEqual({ originalSource: a.url, alt: "A" });
  });

  it("takes a poster over https or from this shop's own files", () => {
    const own = "/media/00000000-0000-4000-8000-0000000000a1/00000000-0000-4000-8000-0000000000b2.png";
    expect(posterUrl(own)).toBe(own);
    expect(posterUrl(`http://127.0.0.1:4700${own}`)).toBe(own);
    for (const bad of ["data:image/png;base64,AA", "javascript:alert(1)", "//evil.example/p.jpg", "/media/../admin", "https://cdn.example.com/spin.mp4"]) expect(posterUrl(bad)).toBeNull();
  });

  it("stops a file over its kind's limit before it is sent", () => {
    const mib = 1024 * 1024;
    expect(uploadProblem({ name: "a.png", size: 5 * mib + 1 })).toMatch(/image can be up to 5 MiB/);
    expect(uploadProblem({ name: "a.mp4", size: 25 * mib })).toBeNull();
    expect(uploadProblem({ name: "a.mp4", size: 25 * mib + 1 })).toMatch(/video can be up to 25 MiB/);
    expect(uploadProblem({ name: "a.glb", size: 20 * mib + 1 })).toMatch(/3D model can be up to 20 MiB/);
  });

  it("stages an uploaded model with its kind", async () => {
    const outcome = await uploadAndAttachMedia({
      files: [new File(["x"], "chair.glb")], savedItems: [], title: "Chair", mode: "create",
      upload: async () => ({ ok: true, url: model.url, mimeType: "model/gltf-binary" }),
      api: async () => { throw new Error("nothing is saved before the product is"); },
    });
    expect(outcome).toMatchObject({ kind: "ok", items: [{ url: model.url, kind: "model_3d" }], message: "Staged 1 file. Saves when you create this product." });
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

  it("serializes rapid add, alt-text edit, and reorder commits in FIFO order without clobbering newer edits", async () => {
    const queue = createMediaCommitQueue([a]);
    let uiItems: ProductMediaItem[] = [a];
    const settled: Array<{ outcome: MediaCommitOutcome; resolution: MediaCommitResolution }> = [];
    const sentAlts: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    // 1. Add image 2 with default alt text ("Dirty Title") -> in-flight
    const afterAdd = [a, { url: b.url, alt: "Dirty Title" }];
    uiItems = afterAdd;
    queue.noteLocalChange();
    const p1 = queue.enqueue(
      async () => {
        sentAlts.push(afterAdd[1]!.alt ?? "");
        await firstGate;
        const saved = [a, { id: "m-2", url: b.url, alt: "Dirty Title" }];
        return { kind: "ok", items: saved, savedItems: saved, message: "Saved product media." };
      },
      (outcome, resolution) => {
        settled.push({ outcome, resolution });
        if (resolution.isLatest) uiItems = outcome.items;
        else if (outcome.kind === "ok") uiItems = mergePersistedMediaIds(uiItems, outcome.savedItems);
      },
      () => {},
    );

    // 2. User edits alt text before commit #1 returns, then blurs -> queued commit #2
    const afterAlt = setMediaAlt(uiItems, 1, "Studio back view");
    uiItems = afterAlt;
    queue.noteLocalChange();
    const p2 = queue.enqueue(
      async () => {
        sentAlts.push(afterAlt[1]!.alt ?? "");
        const saved = [a, { id: "m-2", url: b.url, alt: "Studio back view" }];
        return { kind: "ok", items: saved, savedItems: saved, message: "Saved product media." };
      },
      (outcome, resolution) => {
        settled.push({ outcome, resolution });
        if (resolution.isLatest) uiItems = outcome.items;
        else if (outcome.kind === "ok") uiItems = mergePersistedMediaIds(uiItems, outcome.savedItems);
      },
      () => {},
    );

    // Release commit #1 -> must NOT overwrite "Studio back view" or mark latest
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(sentAlts).toEqual(["Dirty Title", "Studio back view"]);
    expect(settled).toHaveLength(2);
    expect(settled[0]?.resolution).toEqual({ isLatest: false, hasQueued: true });
    expect(settled[1]?.resolution).toEqual({ isLatest: true, hasQueued: false });
    expect(uiItems[1]?.alt).toBe("Studio back view");
    expect(uiItems[1]?.id).toBe("m-2");
    expect(queue.getSaved()[1]?.alt).toBe("Studio back view");
  });

  it("preserves an unblurred local alt edit while hydrating persisted ids from an earlier commit", async () => {
    const queue = createMediaCommitQueue([a]);
    let uiItems: ProductMediaItem[] = [a, { url: b.url, alt: "Dirty Title" }];
    let resolutionSeen: MediaCommitResolution | null = null;

    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });

    queue.noteLocalChange();
    const p1 = queue.enqueue(
      async () => {
        await addGate;
        const saved = [a, { id: "m-2", url: b.url, alt: "Dirty Title" }];
        return { kind: "ok", items: saved, savedItems: saved, message: "Saved product media." };
      },
      (outcome, resolution) => {
        resolutionSeen = resolution;
        if (resolution.isLatest) uiItems = outcome.items;
        else if (outcome.kind === "ok") uiItems = mergePersistedMediaIds(uiItems, outcome.savedItems);
      },
      () => {},
    );

    // User types alt text without blurring yet
    uiItems = setMediaAlt(uiItems, 1, "In-progress caption");
    queue.noteLocalChange();

    releaseAdd();
    await p1;

    expect(resolutionSeen).toEqual({ isLatest: false, hasQueued: false });
    expect(uiItems[1]).toEqual({ id: "m-2", url: b.url, alt: "In-progress caption" });
    expect(queue.hasPending()).toBe(false);
  });

  it("rebases queued caption edits onto uploaded attachments without restoring explicitly removed tiles", () => {
    const uploaded: ProductMediaItem = { id: "m-up", url: "https://cdn.example.com/uploaded.png", alt: "Lamp" };
    // Case 1: user edited caption of A while upload U was in flight -> U is preserved on rebase
    const knownDuringEdit = new Set([a.url]);
    const editedA: ProductMediaItem = { ...a, alt: "Edited A" };
    expect(rebaseQueuedMediaList(knownDuringEdit, [editedA], [a, uploaded])).toEqual([editedA, uploaded]);

    // Case 2: user removed B from [A, B] while upload U was in flight -> B stays removed, U is preserved
    const knownDuringRemoval = new Set([a.url, b.url]);
    expect(rebaseQueuedMediaList(knownDuringRemoval, [a], [a, b, uploaded])).toEqual([a, uploaded]);
  });

  it("merges newly uploaded tiles into a newer local draft without restoring removed tiles", () => {
    const uploaded: ProductMediaItem = { id: "m-up", url: "https://cdn.example.com/uploaded.png", alt: "Lamp" };
    // Before upload: [a, b]; user edited a's alt and removed b while upload added `uploaded`
    const currentDraft: ProductMediaItem[] = [{ url: a.url, alt: "New caption" }];
    const merged = mergeUploadedMediaIntoDraft(currentDraft, [a, b], [a, b, uploaded]);
    expect(merged).toEqual([{ id: "m-1", url: a.url, alt: "New caption" }, uploaded]);
  });
});
