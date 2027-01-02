import type { ComponentProps } from "react";
import { Badge as SharedBadge } from "@archwayai/ui/ui";

const tones = {
  neutral: "idle", success: "ok", warning: "warn", info: "info", critical: "bad", outline: "neutral",
} as const;

export type BadgeProps = ComponentProps<"span"> & { variant?: keyof typeof tones | undefined };

export function Badge({ variant = "neutral", ...props }: BadgeProps) {
  return <SharedBadge tone={tones[variant]} {...props} />;
}
