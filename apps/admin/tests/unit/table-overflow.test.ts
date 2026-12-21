// A wide table must scroll inside its own wrapper, never widen the page on a phone. Every raw <table> needs a scroll container as its direct parent.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const OTHER_ROUTES = /^app\/\(admin\)\/(reports|products)\//;

const tagName = (node: ts.JsxElement) => node.openingElement.tagName.getText();
function classesOf(node: ts.JsxElement): string[] {
  const attribute = node.openingElement.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "className");
  return attribute?.initializer && ts.isStringLiteral(attribute.initializer) ? attribute.initializer.text.split(/\s+/) : [];
}

/** Line numbers of the tables in a source file, and of those without a scroll wrapper. */
function scan(file: string, text: string): { tables: number[]; bare: number[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: { tables: number[]; bare: number[] } = { tables: [], bare: [] };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && tagName(node) === "table") {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const wrapper = ts.isJsxElement(node.parent) ? classesOf(node.parent) : [];
      out.tables.push(line);
      const scrolls = wrapper.includes("overflow-x-auto") || wrapper.includes("overflow-auto");
      if (!scrolls || !wrapper.includes("min-w-0") || !wrapper.includes("max-w-full")) out.bare.push(line);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe("table overflow", () => {
  it("wraps every raw table outside reports and products in a horizontal scroll container", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx") && !OTHER_ROUTES.test(f));
    const results = files.map((file) => ({ file, ...scan(file, readFileSync(`${SRC}${file}`, "utf8")) }));
    expect(results.filter((r) => r.tables.length).length).toBeGreaterThan(25);
    expect(results.flatMap((r) => r.bare.map((line) => `${r.file}:${line}`))).toEqual([]);
  });

  it("rejects a clipped or unwrapped table", () => {
    expect(scan("a.tsx", 'const a = <div className="overflow-hidden"><table /><table></table></div>;').bare).toHaveLength(1);
    expect(scan("b.tsx", "const b = <><table></table></>;").bare).toHaveLength(1);
    expect(scan("c.tsx", 'const c = <div className="min-w-0 max-w-full overflow-x-auto"><table></table></div>;').bare).toEqual([]);
  });
});
