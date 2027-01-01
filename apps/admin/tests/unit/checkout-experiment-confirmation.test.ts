import { expect, it, vi } from "vitest";
import { experimentConfirmation, trafficProblem } from "../../src/app/(admin)/settings/checkout/theme/experiment-confirmation.ts";

it("reports the combined allocation without blaming a valid individual percentage", () => {
  expect(trafficProblem([{ weight: 70 }, { weight: 50 }])).toBe("Traffic totals 120%. Adjust the variants to total 100%.");
  expect(trafficProblem([{ weight: 70 }, { weight: 30 }])).toBeNull();
  expect(trafficProblem([{ weight: 0 }, { weight: 100 }])).toContain("whole percentage");
});

function question(action: "remove" | "keep", variant = 0, enabled = true, experimentId = "summer", key = "banner") {
  const close = vi.fn();
  const remove = vi.fn();
  const keep = vi.fn();
  const trigger = { isConnected: true, matches: vi.fn(() => false) };
  const dialog = experimentConfirmation({
    action, variant, trigger,
    block: {
      id: "example", slot: "before_express_checkout", order: 0, enabled,
      experiment: { experimentId },
      variants: [
        { variantKey: key, weight: 70, block: { type: "callout_banner", tone: "info", title: "Example", body: "Sample" } },
        { variantKey: "control", weight: 30, block: { type: "control_holdout" } },
      ],
    },
  }, close, keep, remove);
  return { close, remove, keep, trigger, dialog };
}

it.each(["keep", "remove"] as const)("canceling %s leaves the draft untouched", (action) => {
  const { dialog, close, remove, keep } = question(action);
  expect(dialog.title).toContain("summer");
  dialog.onOpenChange(false);
  expect(close).toHaveBeenCalledOnce();
  expect(keep).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("names the experiment and stages only removal after confirmation", () => {
  const { dialog, keep, remove } = question("remove");
  expect(dialog.title).toBe("Remove experiment summer?");
  expect(dialog.description).toContain("all its variants");
  expect(remove).not.toHaveBeenCalled();
  dialog.onConfirm();
  expect(remove).toHaveBeenCalledOnce();
  expect(keep).not.toHaveBeenCalled();
});

it("distinguishes the chosen variant from the empty control", () => {
  const { dialog, keep, remove } = question("keep");
  expect(dialog.description).toContain("only banner and remove the other variants");
  expect(question("keep", 1).dialog.description).toContain("hide this block");
  expect(keep).not.toHaveBeenCalled();
  dialog.onConfirm();
  expect(keep).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
});

it("does not apply a decision after the opener is disabled or removed", () => {
  const disabled = question("keep");
  disabled.trigger.matches.mockReturnValue(true);
  disabled.dialog.onConfirm();
  expect(disabled.keep).not.toHaveBeenCalled();
  const detached = question("remove");
  detached.trigger.isConnected = false;
  detached.dialog.onConfirm();
  expect(detached.remove).not.toHaveBeenCalled();
});

it("does not promise a disabled block will appear", () => {
  for (const index of [0, 1]) {
    const { dialog } = question("keep", index, false);
    expect(dialog.description).toContain("This block will stay off.");
    expect(dialog.description).not.toContain("everyone");
  }
});

it("distinguishes blank and duplicate variant names by position", () => {
  const unnamed = question("keep", 0, true, " ", " ").dialog;
  expect(unnamed.title).toBe("End this unnamed experiment?");
  expect(unnamed.description).toContain("only variant 1");
  expect(question("remove", 0, true, "").dialog.title).toBe("Remove this unnamed experiment?");
  expect(question("keep", 1, true, "sale", " control ").dialog.description).toContain("variant 2 (control)");
});
