import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SectionRichText } from "../../src/app/(admin)/content/section-rich-text.tsx";
import { expect, test } from "vitest";
import { updatedOn, contentStatus, contentWriteError, relativeUpdate, type ContentRecord } from "../../src/lib/cms.ts";

const clock = Date.parse("2026-12-07T12:00:00Z");
const page: ContentRecord = { id: "page", title: "Shipping", handle: "shipping", version: 1 };

test("a future publication date is scheduled, and a landing page uses its publication flag", () => {
  expect(contentStatus({ ...page, publishedAt: "2026-12-08T12:00:00Z", isPublished: false }, clock)).toBe("Scheduled");
  expect(contentStatus({ ...page, published: true }, clock)).toBe("Published");
  expect(contentStatus(page, clock)).toBe("Draft");
});

test("recent updates are readable across shop time zones", () => {
  expect(relativeUpdate("2026-12-07T11:53:00Z", clock)).toBe("7 minutes ago");
  expect(relativeUpdate(undefined, clock)).toBe("—");
});

test("a duplicate handle prompts correction and a stale edit prompts reload", () => {
  const message = "A record with that handle or name already exists";
  expect(contentWriteError(409, message, [{ message }])).toEqual({ kind: "error", text: message });
  expect(contentWriteError(409, "Version conflict. The current version is 2", [])).toEqual({
    kind: "conflict", text: "This item changed since you opened it.",
  });
});

test("stored rich text with unknown children still exposes its editable text", () => {
  const raw = JSON.stringify({ type: "root", children: [
    null, { type: "unknown", children: 42 }, { type: "text", bold: true },
    { type: "paragraph", children: [{ type: "text", value: "Kept" }] },
  ] });
  const html = renderToStaticMarkup(createElement(SectionRichText, { name: "Body", raw, required: true, onChange() {} }));
  expect(html).toContain(">Kept</textarea>");
});

test("updated day follows UTC even if the timestamp includes a local offset", () => {
  expect(updatedOn("2026-12-07T22:30:00-05:00", "2026-12-08")).toBe(true);
  expect(updatedOn("2026-12-07T22:30:00-05:00", "2026-12-07")).toBe(false);
  expect(updatedOn(undefined, "2026-12-07")).toBe(false);
  expect(updatedOn(undefined, "")).toBe(true);
});
