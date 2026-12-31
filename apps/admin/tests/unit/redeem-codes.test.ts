// The unique-code helpers (generator, parser, engine readers) and the redeem codes card as a merchant sees it.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  CODE_CHARSET, MAX_BATCH, cryptoRandom, seededRandom, exportPath, generateCodes, normalizePrefix, parseCodes, previewCodes, readAddOutcome, readPage, settingsErrors,
} from "../../src/lib/redeem-codes.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));
const { RedeemCodesCard } = await import("../../src/app/(admin)/discounts/[id]/redeem-codes-card.tsx");

/** A fixed source: the same seed gives the same numbers on every run. */
const counter = () => seededRandom(42);

describe("generateCodes", () => {
  it("makes the asked count of distinct codes, each the prefix and the asked length", () => {
    const codes = generateCodes({ prefix: "vip-", count: 250, length: 8 }, counter());
    expect(codes).toHaveLength(250);
    expect(new Set(codes).size).toBe(250);
    for (const code of codes) {
      expect(code.startsWith("VIP-")).toBe(true);
      expect(code).toHaveLength(12);
    }
  });

  it("uses only upper-case letters and digits that can't be mistaken for each other", () => {
    expect(CODE_CHARSET).toMatch(/^[A-Z2-9]+$/);
    for (const banned of ["0", "O", "1", "I", "L"]) expect(CODE_CHARSET).not.toContain(banned);
    const codes = generateCodes({ prefix: "", count: 250, length: 16 }, cryptoRandom());
    for (const code of codes) expect(code).toMatch(new RegExp(`^[${CODE_CHARSET}]{16}$`));
  });

  it("seeded examples repeat for one seed and differ for another", () => {
    const settings = { prefix: "", count: 3, length: 8 };
    expect(generateCodes(settings, seededRandom(7))).toEqual(generateCodes(settings, seededRandom(7)));
    expect(generateCodes(settings, seededRandom(7))).not.toEqual(generateCodes(settings, seededRandom(8)));
  });

  it("is the same for the same random source", () => {
    const a = generateCodes({ prefix: "A", count: 5, length: 6 }, counter());
    const b = generateCodes({ prefix: "A", count: 5, length: 6 }, counter());
    expect(a).toEqual(b);
  });

  it("walks the charset from a source of known values", () => {
    const values = [0, 0.999999, 0.5, 0, 0, 0, 0.1, 0.2, 0.3, 0, 0, 0];
    let i = 0;
    const codes = generateCodes({ prefix: "", count: 2, length: 6 }, () => values[i++ % values.length] ?? 0);
    expect(codes[0]).toBe(`A${CODE_CHARSET.at(-1)}${CODE_CHARSET[15]}AAA`);
  });

  it("skips codes already taken and refuses what it can't make", () => {
    const first = generateCodes({ prefix: "X", count: 3, length: 6 }, counter());
    const second = generateCodes({ prefix: "X", count: 3, length: 6 }, counter(), new Set(first));
    expect(second.some((c) => first.includes(c))).toBe(false);
    expect(() => generateCodes({ prefix: "", count: 5, length: 6 }, () => 0)).toThrow(/different codes/);
  });

  it("checks the bounds of the count, the length and the prefix", () => {
    const ok = { prefix: "", count: 1, length: 6 };
    expect(settingsErrors(ok)).toEqual([]);
    expect(settingsErrors({ ...ok, count: 0 })[0]?.field).toBe("count");
    expect(settingsErrors({ ...ok, count: MAX_BATCH + 1 })[0]?.field).toBe("count");
    expect(settingsErrors({ ...ok, count: 1.5 })[0]?.field).toBe("count");
    expect(settingsErrors({ ...ok, length: 5 })[0]?.field).toBe("length");
    expect(settingsErrors({ ...ok, length: 17 })[0]?.field).toBe("length");
    expect(settingsErrors({ ...ok, prefix: "VIP 1" })[0]?.field).toBe("prefix");
    expect(settingsErrors({ ...ok, prefix: "A".repeat(33) })[0]?.field).toBe("prefix");
    expect(settingsErrors({ ...ok, count: MAX_BATCH, length: 16, prefix: " vip_ " })).toEqual([]);
    expect(normalizePrefix(" vip_ ")).toBe("VIP_");
    expect(() => generateCodes({ ...ok, count: 251 }, counter())).toThrow(RangeError);
  });
});

describe("parseCodes", () => {
  it("separates unusual codes from ready codes without dropping accepted ASCII from submission", () => {
    const parsed = parseCodes("GOOD,INVALID CODE!,ÉTÉ,GOOD,TAKEN");
    expect(previewCodes(parsed.codes, new Set(["TAKEN"]))).toEqual({
      ready: ["GOOD"], check: ["INVALID CODE!"], alreadyThere: ["TAKEN"],
    });
    expect(parsed.codes).toEqual(["GOOD", "INVALID CODE!", "TAKEN"]);
    expect(parsed.invalid).toEqual([{ code: "ÉTÉ", reason: "Invalid characters. Use ASCII only." }]);
  });

  it("splits pasted text on lines, commas, semicolons and tabs, upper-cases and counts repeats once", () => {
    const parsed = parseCodes("spring-1, spring-2\nSPRING-1;spring-3\t spring-4\r\n\r\n");
    expect(parsed.codes).toEqual(["SPRING-1", "SPRING-2", "SPRING-3", "SPRING-4"]);
    expect(parsed.duplicates).toEqual(["SPRING-1"]);
    expect(parsed.invalid).toEqual([]);
    expect(parsed.overflow).toBe(0);
  });

  it("reads a file's first column, skips a Code header and takes quoted cells", () => {
    const parsed = parseCodes('﻿Code,Times used,Created at\r\nAAA,2,2026-01-01\r\n"B,B",0,\r\nCCC\r\n', { file: true });
    expect(parsed.codes).toEqual(["AAA", "B,B", "CCC"]);
    expect(parseCodes("one\ntwo", { file: true }).codes).toEqual(["ONE", "TWO"]);
  });

  it("reads back a code the export wrote behind an apostrophe", () => {
    expect(parseCodes("Code,Times used,Created at\r\n'-10OFF,0,\r\n'=SUM,0,\r\n'+5,0,\r\n'PLAIN,0,\r\n", { file: true }).codes).toEqual(["-10OFF", "=SUM", "'+5", "'PLAIN"]);
  });

  it("flags codes the engine would refuse, and what is beyond one batch", () => {
    const parsed = parseCodes(`good\nmaße-é\n${"x".repeat(256)}`);
    expect(parsed.codes).toEqual(["GOOD"]);
    expect(parsed.invalid.map((i) => i.code)).toEqual(["MASSE-É", "X".repeat(256)]);
    const many = parseCodes(Array.from({ length: 260 }, (_, i) => `c${i}`).join("\n"));
    expect(many.codes).toHaveLength(MAX_BATCH);
    expect(many.overflow).toBe(10);
  });
});

describe("the engine's answers", () => {
  it("reads a page and refuses a shape that isn't one", () => {
    const page = readPage({ codes: [{ id: "1", code: "A", usedCount: 1, createdAt: "x" }, { nope: true }], totalCount: 3, totalUsed: 4, matchCount: 2, pageInfo: { hasNextPage: true, nextCursor: "c" } });
    expect(page).toEqual({ codes: [{ id: "1", code: "A", usedCount: 1, createdAt: "x" }], totalCount: 3, totalUsed: 4, matchCount: 2, pageInfo: { hasNextPage: true, nextCursor: "c" } });
    expect(readPage({ codes: [] })).toBeNull();
    expect(readPage(null)).toBeNull();
  });

  it("reads what an add did, with each refused code's reason", () => {
    expect(readAddOutcome({ importedCount: 1, failedCount: 1, codes: [{ code: "A", errors: [] }, { code: "B", errors: [{ message: "Code must be unique." }] }] }))
      .toEqual({ imported: 1, failed: 1, failures: [{ code: "B", message: "Code must be unique." }] });
    expect(readAddOutcome({})).toBeNull();
  });

  it("names the export through the Admin proxy", () => {
    expect(exportPath("abc")).toBe("/api/admin/discounts/abc/redeem-codes/export.csv");
  });
});

describe("RedeemCodesCard", () => {
  const html = renderToString(createElement(RedeemCodesCard, { discountId: "01950000-0000-7000-8000-0000000000aa", primaryCode: "VIP" }))
    .replace(/<!-- -->/g, "");

  it("shows the card with its actions before the codes load", () => {
    expect(html).toContain("Unique codes");
    expect(html).toContain("Generate codes");
    expect(html).toContain("Import codes");
    expect(html).toContain("Export CSV");
    expect(html).toContain("Search codes");
  });
});
