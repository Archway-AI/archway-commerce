"use client";

import { Button as SharedButton } from "@archwayai/ui/ui";
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "../../lib/cn.ts";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-sm)] text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-50 cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-primary text-on-primary hover:bg-primary-hover",
        secondary: "border border-[var(--ds-edge)] bg-surface text-fg hover:bg-hover",
        outline: "border border-[var(--ds-edge)] bg-bg text-fg hover:bg-hover",
        ghost: "text-fg hover:bg-hover",
        destructive: "bg-danger font-semibold text-white hover:bg-danger/90",
        "destructive-outline": "border border-danger/40 bg-surface text-danger hover:bg-danger/10",
        link: "text-fg underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8 px-3 py-1",
        sm: "h-7 px-2.5 text-xs",
        lg: "h-9 px-4",
        icon: "size-7 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonProps = React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

export function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  if (!asChild && variant !== "destructive-outline" && variant !== "link") {
    return <SharedButton
      variant={variant === "destructive" ? "danger" : variant == null || variant === "default" ? "primary" : variant === "ghost" ? "ghost" : "secondary"}
      size={size === "lg" ? "md" : "sm"}
      className={cn(size === "icon" && "size-8 p-0", className)}
      type={props.type ?? "submit"}
      {...props}
    />;
  }
  const Comp = asChild ? Slot.Root : "button";
  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}
