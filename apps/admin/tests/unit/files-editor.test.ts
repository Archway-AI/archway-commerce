import { describe, expect, it } from "vitest";
import {
  clampFocalPoint,
  computeCropRect,
  computeResizedDimensions,
  fileNameFromUrl,
  copyFileText,
  filePreviewSrc,
  filterFiles,
  formatFileSize,
  fileType,
  sortFiles,
  type AdminFileItem,
} from "../../src/lib/files-editor.ts";

const FILES: AdminFileItem[] = [
  {
    id: "f1",
    kind: "image",
    url: "https://shop.example/media/org1/hero.png",
    alt: "Hero banner",
    mimeType: "image/png",
    width: 1600,
    height: 900,
    sizeBytes: 245_760,
    createdAt: "2026-12-20T10:00:00Z",
  },
  {
    id: "f2",
    kind: "video",
    url: "https://cdn.example/clips/unboxing.mp4?v=1",
    alt: null,
    mimeType: "video/mp4",
    sizeBytes: 4_194_304,
    createdAt: "2026-12-21T10:00:00Z",
  },
  {
    id: "f3",
    kind: "generic_file",
    url: "https://cdn.example/docs/care-guide.pdf",
    alt: "Care instructions",
    mimeType: "application/pdf",
    sizeBytes: 512,
    createdAt: "2026-12-19T10:00:00Z",
  },
];

describe("files manager and image editor helpers", () => {
  it("formats file names, preview URLs, and sizes", () => {
    expect(fileNameFromUrl("https://cdn.example/clips/unboxing.mp4?v=1")).toBe("unboxing.mp4");
    expect(filePreviewSrc("https://shop.example/media/org1/hero.png")).toBe("/api/media/org1/hero.png");
    expect(filePreviewSrc("https://cdn.example/img.webp")).toBe("https://cdn.example/img.webp");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(245_760)).toBe("240.0 KB");
    expect(formatFileSize(4_194_304)).toBe("4.00 MB");
    expect(formatFileSize(null)).toBe("Unknown");
  });

  it("filters and sorts files cleanly", () => {
    expect(filterFiles(FILES, { kind: "image" }).map((f) => f.id)).toEqual(["f1"]);
    expect(filterFiles(FILES, { kind: "video" }).map((f) => f.id)).toEqual(["f2"]);
    expect(filterFiles(FILES, { kind: "other" }).map((f) => f.id)).toEqual(["f3"]);
    expect(filterFiles(FILES, { q: "care" }).map((f) => f.id)).toEqual(["f3"]);

    expect(sortFiles(FILES, "newest").map((f) => f.id)).toEqual(["f2", "f1", "f3"]);
    expect(sortFiles(FILES, "oldest").map((f) => f.id)).toEqual(["f3", "f1", "f2"]);
    expect(sortFiles(FILES, "largest").map((f) => f.id)).toEqual(["f2", "f1", "f3"]);
    expect(sortFiles(FILES, "name").map((f) => f.id)).toEqual(["f3", "f1", "f2"]);
  });

  it("computes aspect-ratio crop rectangles around the focal point", () => {
    expect(computeCropRect(1600, 900, "free")).toEqual({ sx: 0, sy: 0, sw: 1600, sh: 900 });
    expect(computeCropRect(1600, 900, "1:1", "landscape", { x: 50, y: 50 })).toEqual({
      sx: 350,
      sy: 0,
      sw: 900,
      sh: 900,
    });
    // Focal point near left edge clamps sx to 0.
    expect(computeCropRect(1600, 900, "1:1", "landscape", { x: 5, y: 50 })).toEqual({
      sx: 0,
      sy: 0,
      sw: 900,
      sh: 900,
    });
    // Portrait orientation flips 4:3 to 3:4.
    expect(computeCropRect(1200, 1200, "4:3", "portrait", { x: 50, y: 50 })).toEqual({
      sx: 150,
      sy: 0,
      sw: 900,
      sh: 1200,
    });
  });

  it("clamps focal point and scales resize dimensions with aspect lock", () => {
    expect(clampFocalPoint(-10, 120.4)).toEqual({ x: 0, y: 100 });
    expect(computeResizedDimensions(1600, 900, "width", 800, true)).toEqual({ width: 800, height: 450 });
    expect(computeResizedDimensions(1600, 900, "height", 450, true)).toEqual({ width: 800, height: 450 });
    expect(computeResizedDimensions(1600, 900, "width", 800, false)).toEqual({ width: 800, height: 900 });
  });
});

it("only confirms file text copied after clipboard success", async () => {
  expect(await copyFileText("address", undefined)).toBe(false);
  expect(await copyFileText("address", { writeText: async () => { throw new Error("Denied"); } })).toBe(false);
  expect(await copyFileText("address", { writeText: async () => {} })).toBe(true);
});

it("shows the actual file format or a known kind", () => {
  expect(fileType({ mimeType: "image/jpeg", kind: "image" })).toBe("JPEG");
  expect(fileType({ mimeType: "image/png", kind: "image" })).toBe("PNG");
  expect(fileType({ mimeType: null, kind: "video" })).toBe("Video");
  expect(fileType(undefined)).toBe("—");
});
