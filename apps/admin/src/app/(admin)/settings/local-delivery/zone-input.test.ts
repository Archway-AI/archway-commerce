import { expect, it } from "vitest";
import { pastedPostcodes } from "./zone-input.ts";

it("keeps separate postcodes when pasted into one line", () => {
  expect(pastedPostcodes("M5V*\nM5J 1A1\r\nLS10, LS11")).toBe("M5V*, M5J 1A1, LS10, LS11");
});
