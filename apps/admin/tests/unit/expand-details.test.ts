import { expect, it } from "vitest";
import { expandDetails } from "../../src/components/expand-details.ts";

it("reveals matches and leaves an opened group alone when the filter clears", () => {
  const group = { open: false };
  expandDetails(true)(group);
  expect(group.open).toBe(true);
  expandDetails(false)(group);
  expect(group.open).toBe(true);
});
