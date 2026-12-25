import { describe, expect, it } from "vitest";
import { assetSummary, blankDigitalForm, digitalBody, digitalProblem, fileSize, MAX_DIGITAL_BYTES } from "./digital-assets.ts";

const file = (size = 1000, name = "book.pdf") => ({ name, size });

describe("digital file form", () => {
  it("formats sizes", () => {
    expect([fileSize(20), fileSize(2048), fileSize(5 * 1024 * 1024)]).toEqual(["20 B", "2 KB", "5.0 MB"]);
  });

  it("accepts the defaults and a cap, and refuses what the engine would", () => {
    expect(digitalProblem(blankDigitalForm(), file())).toBeNull();
    expect(digitalProblem({ maxDownloads: "3", linkTtlDays: "7" }, file())).toBeNull();
    expect(digitalProblem(blankDigitalForm(), null)).toMatch(/Choose a file/);
    expect(digitalProblem(blankDigitalForm(), file(0))).toMatch(/empty/);
    expect(digitalProblem(blankDigitalForm(), file(MAX_DIGITAL_BYTES + 1))).toMatch(/limit/);
    for (const bad of ["0", "-1", "1.5", "abc", "1000001"]) expect(digitalProblem({ maxDownloads: bad, linkTtlDays: "30" }, file()), bad).toMatch(/Downloads per buyer/);
    for (const bad of ["", "0", "3651", "x"]) expect(digitalProblem({ maxDownloads: "", linkTtlDays: bad }, file()), bad).toMatch(/Link expiry/);
  });

  it("sends the cap only when there is one, and always the lifetime", () => {
    const f = new File(["x"], "book.pdf", { type: "application/pdf" });
    const unlimited = digitalBody({ maxDownloads: "", linkTtlDays: "30" }, f);
    expect([unlimited.get("maxDownloads"), unlimited.get("linkTtlDays")]).toEqual([null, "30"]);
    const capped = digitalBody({ maxDownloads: " 2 ", linkTtlDays: "7" }, f);
    expect([capped.get("maxDownloads"), capped.get("linkTtlDays")]).toEqual(["2", "7"]);
    expect((capped.get("file") as File).name).toBe("book.pdf");
  });

  it("summarises a file's cap and lifetime", () => {
    expect(assetSummary({ byteSize: 2048, maxDownloads: null, linkTtlDays: 30 })).toBe("2 KB · unlimited downloads · links last 30 days");
    expect(assetSummary({ byteSize: 100, maxDownloads: 1, linkTtlDays: 1 })).toBe("100 B · 1 download per buyer · links last 1 day");
    expect(assetSummary({ byteSize: 100, maxDownloads: 5, linkTtlDays: null })).toBe("100 B · 5 downloads per buyer · links never expire");
  });
});
