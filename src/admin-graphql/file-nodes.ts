import { fileTypes, type fileReceipt } from "../content/file-batches.ts";
import type { FileRow } from "../content/data.ts";
import { gid, iso } from "../format.ts";

export function sourceFilename(url: string) {
  return url.split(/[?#]/)[0].split("/").at(-1)!;
}

export function fileNode(row: FileRow | ReturnType<typeof fileReceipt>) {
  const type = fileTypes[row.kind];
  const size = row.sizeBytes != null && BigInt(row.sizeBytes) <= 2147483647n ? Number(row.sizeBytes) : null;
  const image = row.kind === "image" ? {
    id: gid("Image", row.legacyId), url: row.url, altText: row.alt,
    width: row.width, height: row.height, createdAt: iso(row.createdAt),
  } : null;
  const base = {
    __typename: type, id: gid(type, row.legacyId), alt: row.alt, createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt ?? row.createdAt), fileErrors: [], fileStatus: "READY", mimeType: row.mimeType,
    preview: image ? { image, status: "READY" } : null,
  };
  if (row.kind === "generic_file") return { ...base, url: row.url, originalFileSize: size };
  const media = { ...base, mediaErrors: [], mediaWarnings: [], status: "READY" };
  if (image) return { ...media, mediaContentType: "IMAGE", image, originalSource: { url: row.url, fileSize: size } };
  const originalSource = {
    url: row.url, mimeType: row.mimeType ?? "application/octet-stream", width: row.width ?? 0,
    height: row.height ?? 0, format: row.mimeType?.split("/")[1] ?? "", fileSize: size,
  };
  return {
    ...media, mediaContentType: "VIDEO", filename: row.filename ?? sourceFilename(row.url),
    originalSource, sources: [originalSource],
  };
}
