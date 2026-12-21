// Reject empty sender names and flag saves whose responses never arrive.
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSettings } from "../../src/components/settings-kit.tsx";
import { senderProblems } from "../../src/lib/general-form.ts";
import { appRequest } from "../../src/app/(admin)/settings/apps/apps-ui.tsx";

afterEach(() => { vi.unstubAllGlobals(); });

describe("the sender fields", () => {
  const opened = { senderName: "Archway Goods", senderAddress: "orders@archwaygoods.example" };

  it("refuses a sender name or address that was cleared, with a message under the field", () => {
    expect(senderProblems({ ...opened, senderName: "" }, ["senderName"])).toEqual({ "email.senderName": "Enter a sender name." });
    expect(senderProblems({ ...opened, senderName: "   " }, ["senderName"])).toEqual({ "email.senderName": "Enter a sender name." });
    expect(senderProblems({ ...opened, senderAddress: "" }, ["senderAddress"])).toEqual({ "email.senderAddress": "Enter a sender email." });
  });

  it("says nothing about a field that did not change, or that has a value", () => {
    expect(senderProblems({ ...opened, senderName: "" }, ["senderAddress"])).toEqual({});
    expect(senderProblems({ ...opened, senderName: "Shop" }, ["senderName"])).toEqual({});
  });
});

describe("a lost reply to a write", () => {
  it("saveSettings says the change may have been saved, not that the store could not be reached", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("Connection lost"); });
    const outcome = await saveSettings("/shop", "PATCH", { name: "X" });
    expect(outcome.kind).toBe("error");
    if (outcome.kind !== "error") return;
    expect(outcome.message).toMatch(/may have been saved/);
    expect(outcome.message).not.toMatch(/could not be reached/);
  });

  it("appRequest says it for a write and keeps the plain reach message for a read", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("Connection lost"); });
    const write = await appRequest("/apps/1/uninstall", { method: "POST", body: {} });
    expect(write.ok).toBe(false);
    if (write.ok || write.notice.kind !== "error") throw new Error("expected an error notice");
    expect(write.notice.message).toMatch(/may have been saved/);
    const read = await appRequest("/apps/1/secret");
    if (read.ok || read.notice.kind !== "error") throw new Error("expected an error notice");
    expect(read.notice.message).toMatch(/could not be reached/);
  });
});
