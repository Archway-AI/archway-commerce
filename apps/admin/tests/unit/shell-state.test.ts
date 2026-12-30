import { describe, expect, test } from "vitest";
import { storeSwitcherAction } from "../../src/lib/shell-state.ts";

describe("admin shell state helpers", () => {
  test("does not offer a sign-in loop for standalone keys", () => {
    expect(storeSwitcherAction("owner")).toEqual({
      label: "General settings",
      href: "/settings/general",
    });
    expect(storeSwitcherAction("staff")).toBeNull();
    expect(storeSwitcherAction("agent")).toBeNull();
  });
});
