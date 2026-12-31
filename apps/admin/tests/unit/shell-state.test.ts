import { describe, expect, test } from "vitest";
import { storeSwitcherAction } from "../../src/lib/shell-state.ts";

describe("admin shell state helpers", () => {
  test("provides role-appropriate store switcher action", () => {
    expect(storeSwitcherAction("owner")).toEqual({
      label: "General settings",
      href: "/settings/general",
    });
    expect(storeSwitcherAction("staff")).toEqual({
      label: "Switch store key",
      href: "/sign-in?switch=1",
    });
    expect(storeSwitcherAction("agent")).toEqual({
      label: "Switch store key",
      href: "/sign-in?switch=1",
    });
  });
});
