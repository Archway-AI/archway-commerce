import { describe, expect, it } from "vitest";
import type { MenuDraftItem } from "../../src/lib/menu.ts";
import { addMenuItem, moveMenuItem, removeMenuItem, replaceMenuItem } from "../../src/lib/menu-tree.ts";

function item(id: string, ...items: MenuDraftItem[]): MenuDraftItem {
  return { id, title: id, type: "FRONTPAGE", url: null, resourceId: null, resourceTitle: null, tags: [], items };
}

describe("editing a menu tree", () => {
  it("moves a branch both ways and keeps its children in order", () => {
    const branch = item("about", item("visit"), item("careers"));
    const tree = [item("home"), branch];
    const nested = moveMenuItem(tree, "about", "home", "inside");
    expect(nested).toEqual([item("home", branch)]);
    expect(moveMenuItem(nested, "about", "home", "after")).toEqual(tree);
    expect(tree).toEqual([item("home"), branch]);
  });

  it("reorders siblings before and after one another", () => {
    const tree = [item("one"), item("two"), item("three")];
    expect(moveMenuItem(tree, "one", "two", "after")).toEqual([item("two"), item("one"), item("three")]);
    expect(moveMenuItem(tree, "three", "one", "before")).toEqual([item("three"), item("one"), item("two")]);
  });

  it("rejects a fourth level even when the moved item itself would fit", () => {
    const tree = [item("one", item("two")), item("branch", item("leaf"))];
    expect(() => moveMenuItem(tree, "branch", "two", "inside")).toThrow(/three levels/i);
    expect(moveMenuItem(tree, "leaf", "two", "inside")).toEqual([item("one", item("two", item("leaf"))), item("branch")]);
  });

  it("refuses to put a branch inside itself or next to its descendant", () => {
    const tree = [item("parent", item("child"))];
    expect(() => moveMenuItem(tree, "parent", "parent", "inside")).toThrow();
    expect(() => moveMenuItem(tree, "parent", "child", "after")).toThrow();
  });

  it("counts descendants toward the 250-item limit", () => {
    const children = Array.from({ length: 248 }, (_, n) => item(String(n)));
    const full = addMenuItem([item("parent", ...children)], item("last"));
    expect(full.at(-1)?.title).toBe("last");
    expect(() => addMenuItem(full, item("extra"))).toThrow(/250/);
  });

  it("edits a nested item and removes its entire branch", () => {
    const tree = [item("parent", item("child", item("leaf"))), item("other")];
    const edit = { ...tree[0]!.items[0]!, title: "New label" };
    expect(replaceMenuItem(tree, edit)).toEqual([item("parent", edit), item("other")]);
    expect(removeMenuItem(tree, "child")).toEqual([item("parent"), item("other")]);
  });
});
