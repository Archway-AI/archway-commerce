import type { CheckoutBlock } from "./checkout-blocks.ts";

export function trafficProblem(variants: readonly { weight: number }[]): string | null {
  if (variants.some(v => !Number.isInteger(v.weight) || v.weight < 1 || v.weight > 100)) {
    return "Use a whole percentage from 1 to 100 for each variant.";
  }
  const total = variants.reduce((sum, v) => sum + v.weight, 0);
  return total === 100 ? null : `Traffic totals ${total}%. Adjust the variants to total 100%.`;
}

export type ExperimentChoice = {
  action: "keep" | "remove";
  block: Extract<CheckoutBlock, { variants: unknown }>;
  variant: number;
  trigger: Pick<HTMLButtonElement, "isConnected" | "matches">;
};

export function experimentConfirmation(choice: ExperimentChoice, close: () => void, keep: () => void, remove: () => void) {
  const { action, block, variant, trigger } = choice;
  const id = block.experiment.experimentId.trim();
  const name = id ? `experiment ${id}` : "this unnamed experiment";
  const selected = block.variants[variant]!;
  const key = selected.variantKey.trim();
  const position = `variant ${variant + 1}`;
  const label = !key ? position : block.variants.some((item, i) => i !== variant && item.variantKey.trim() === key)
    ? `${position} (${key})` : key;
  const removing = action === "remove";
  return {
    title: removing ? `Remove ${name}?` : `End ${name}?`,
    description: removing
      ? "Saving will remove the experiment and all its variants from checkout."
      : !block.enabled
        ? `Saving will keep only ${label} and remove the other variants. This block will stay off.`
        : selected.block.type === "control_holdout"
          ? `Saving will keep only ${label} and hide this block for everyone.`
          : `Saving will keep only ${label} and remove the other variants.`,
    confirmLabel: removing ? "Remove experiment" : "Keep this version",
    onOpenChange: (open: boolean) => { if (!open) close(); },
    onConfirm: () => {
      close();
      if (!trigger.isConnected || trigger.matches(':disabled, [aria-disabled="true"], [aria-disabled="true"] *')) return;
      if (removing) remove();
      else keep();
    },
  };
}
