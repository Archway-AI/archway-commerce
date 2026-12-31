import { describe, expect, it } from "vitest";
import {
  boostBody, boostProblem, createSynonymBody, moveItem, normalizeText, parseTerms, pinNote, termsProblem, updateSynonymBody,
} from "./search-merchandising.ts";
import { ALLOWED_PREFIXES, proxyPathProblem } from "./proxy-prefixes.ts";

describe("terms", () => {
  it("are read one per line or comma, normalized, deduplicated", () => {
    expect(parseTerms("  Sneakers, TRAINERS\nrunning   shoes,, sneakers \n")).toEqual(["sneakers", "trainers", "running shoes"]);
    expect(parseTerms("")).toEqual([]);
    expect(normalizeText("  Running   SHOES ")).toBe("running shoes");
  });

  it("are refused as the engine refuses them: 2 to 20 terms of 64 characters, each with a letter or digit", () => {
    expect(termsProblem(["sneakers", "trainers"])).toBeNull();
    expect(termsProblem(parseTerms("bowl, Bowl"))).toBe("Enter at least two different words.");
    expect(termsProblem(Array.from({ length: 21 }, (_, i) => `t${i}`))).toMatch(/at most 20/);
    expect(termsProblem(Array.from({ length: 20 }, (_, i) => `t${i}`))).toBeNull();
    expect(termsProblem(["ok", "x".repeat(65)])).toMatch(/longer than 64/);
    expect(termsProblem(["ok", "x".repeat(64)])).toBeNull();
    expect(termsProblem(["ok", "!!!"])).toMatch(/no letter or digit/);
  });

  it("build the payloads the engine takes", () => {
    expect(createSynonymBody("  ", ["a", "b"])).toEqual({ terms: ["a", "b"] });
    expect(createSynonymBody(" Footwear ", ["a", "b"])).toEqual({ name: "Footwear", terms: ["a", "b"] });
    expect(updateSynonymBody("", ["a", "b", "c", "d"])).toEqual({ name: "a / b / c", terms: ["a", "b", "c", "d"] });
  });
});

describe("boost rules", () => {
  const id = "01a28aef-b71b-7f1f-809c-abc369bd8c44";
  it("need a query with a letter or digit and 1 to 20 products", () => {
    expect(boostProblem("Running", [id])).toBeNull();
    expect(boostProblem("   ", [id])).toMatch(/Enter the search query/);
    expect(boostProblem("!!", [id])).toMatch(/letter or a digit/);
    expect(boostProblem("x".repeat(129), [id])).toMatch(/at most 128/);
    expect(boostProblem("running", [])).toMatch(/at least one/);
    expect(boostProblem("running", Array.from({ length: 21 }, (_, i) => `${i}`))).toMatch(/at most 20/);
  });

  it("send the normalized query and the products in order", () => {
    expect(boostBody("  RUNNING  gear ", [id])).toEqual({ query: "running gear", productIds: [id], enabled: true });
    expect(boostBody("running", [id], false).enabled).toBe(false);
  });

  it("move a pinned product up or down, and leave the list alone for a move that is none", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b"], 0, 5)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });

  it("say why a pinned product is not listed", () => {
    expect(pinNote({ id, title: "Tee", handle: "tee", status: "active" })).toBeNull();
    expect(pinNote({ id, title: "Tee", handle: "tee", status: "draft" })).toBe("Not listed (draft)");
    expect(pinNote({ id, title: null, handle: null, status: "deleted" })).toBe("Deleted");
  });
});

describe("proxy", () => {
  it("reaches the engine's /search routes: reads and the governed writes", () => {
    expect(ALLOWED_PREFIXES.has("search")).toBe(true);
    for (const [path, method] of [[["search", "synonyms"], "GET"], [["search", "synonyms"], "POST"], [["search", "synonyms", "01a28aef-b71b-7f1f-809c-abc369bd8c44"], "PATCH"],
      [["search", "synonyms", "01a28aef-b71b-7f1f-809c-abc369bd8c44"], "DELETE"], [["search", "boosts"], "GET"], [["search", "boosts"], "POST"],
      [["search", "boosts", "01a28aef-b71b-7f1f-809c-abc369bd8c44"], "DELETE"]] as const) {
      expect(proxyPathProblem(path, method, "owner")).toBeNull();
      expect(proxyPathProblem(path, method, "staff")).toBeNull();
    }
  });
});
