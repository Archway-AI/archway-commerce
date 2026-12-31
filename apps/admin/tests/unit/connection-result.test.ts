import { expect, it } from "vitest";
import { checkResult } from "../../src/app/(admin)/settings/archway/[page]/check-button.tsx";

it("requires a confirmed transport result and recipient before reporting a send", () => {
  expect(checkResult("email", { sent: true, to: "a***@example.org" }).message).toContain("a***@example.org");
  expect(checkResult("email", { sent: false, provider: "log" }).message).toContain("nothing was sent");
  expect(checkResult("email", {}).message).toContain("Check the inbox");
  expect(checkResult("media", {}).kind).toBe("error");
});
