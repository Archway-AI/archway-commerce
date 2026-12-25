// Digital downloads on the product page: what the engine's /variants/:id/digital-assets routes answer, and the form checks the card makes before it uploads.
// The engine checks everything again (src/digital/routes.ts); these checks only save a round trip and say what is wrong in the merchant's words.

/** The engine's cap on a digital file (src/storage/port.ts MAX_DIGITAL_BYTES). */
export const MAX_DIGITAL_BYTES = 50 * 1024 * 1024;

export type DigitalAssetView = {
  id: string;
  variantId: string;
  filename: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  maxDownloads: number | null;
  linkTtlDays: number | null;
  createdAt: string;
};

export type DigitalForm = { maxDownloads: string; linkTtlDays: string };

export const blankDigitalForm = (): DigitalForm => ({ maxDownloads: "", linkTtlDays: "30" });

/** "12.4 MB", "340 KB", "20 B". */
export function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const wholeNumber = (text: string): number | null => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null);

/** What is wrong with the download cap, the link lifetime or the file, or null when the upload may go. An empty cap means unlimited. */
export function digitalProblem(form: DigitalForm, file: { name: string; size: number } | null): string | null {
  if (!file) return "Choose a file to attach.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_DIGITAL_BYTES) return `That file is ${fileSize(file.size)}; the limit is ${fileSize(MAX_DIGITAL_BYTES)}.`;
  const cap = form.maxDownloads.trim();
  if (cap !== "") {
    const n = wholeNumber(cap);
    if (n === null || n < 1 || n > 1_000_000) return "Downloads per buyer must be a whole number from 1 to 1,000,000, or empty for no limit.";
  }
  const ttl = wholeNumber(form.linkTtlDays);
  if (ttl === null || ttl < 1 || ttl > 3650) return "Link expiry must be a whole number of days from 1 to 3,650.";
  return null;
}

/** The multipart body the engine's attach route takes: the file, the optional cap and the link lifetime in days. */
export function digitalBody(form: DigitalForm, file: File): FormData {
  const body = new FormData();
  body.append("file", file);
  if (form.maxDownloads.trim() !== "") body.append("maxDownloads", form.maxDownloads.trim());
  body.append("linkTtlDays", form.linkTtlDays.trim());
  return body;
}

/** One line under a file: its size, the cap and the lifetime. */
export function assetSummary(a: Pick<DigitalAssetView, "byteSize" | "maxDownloads" | "linkTtlDays">): string {
  const cap = a.maxDownloads === null ? "unlimited downloads" : `${a.maxDownloads} download${a.maxDownloads === 1 ? "" : "s"} per buyer`;
  const ttl = a.linkTtlDays === null ? "links never expire" : `links last ${a.linkTtlDays} day${a.linkTtlDays === 1 ? "" : "s"}`;
  return `${fileSize(a.byteSize)} · ${cap} · ${ttl}`;
}
