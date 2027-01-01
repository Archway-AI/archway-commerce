"use client";

import { Button as SharedButton } from "@archwayai/ui/ui";
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "../../lib/cn.ts";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-sm)] text-[13px] leading-[18px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-50 cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-primary text-on-primary hover:bg-primary-hover",
        secondary: "border border-line-strong bg-surface text-fg hover:bg-hover",
        outline: "border border-line-strong bg-bg text-fg hover:bg-hover",
        ghost: "text-fg hover:bg-hover",
        destructive: "bg-danger text-white hover:bg-danger/90",
        "destructive-outline": "border border-danger/40 bg-surface text-danger hover:bg-danger/10",
        link: "text-fg underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8 px-3 py-1",
        sm: "h-8 px-2.5",
        lg: "h-9 px-4",
        icon: "size-8 p-0",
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

const sharedVariants = {
  default: "primary",
  secondary: "secondary",
  outline: "secondary",
  ghost: "ghost",
  destructive: "danger",
} as const;

export function Button({ className, variant, size, asChild = false, ...props }: ButtonProps) {
  // The shared button extends its hit area on touch screens. A full-height target needs no overlap.
  const classes = cn(
    "max-sm:min-h-11 max-sm:min-w-11 max-sm:h-auto max-sm:whitespace-normal max-sm:after:hidden",
    className,
  );
  if (asChild || variant === "destructive-outline" || variant === "link") {
    const Comp = asChild ? Slot.Root : "button";
    return <Comp data-slot="button" className={cn(buttonVariants({ variant, size }), classes)} {...props} />;
  }

  // Commerce forms rely on the native submit default. SharedButton otherwise defaults to button.
  return (
    <SharedButton
      {...props}
      type={props.type ?? "submit"}
      variant={sharedVariants[variant ?? "default"]}
      size={size === "lg" ? "md" : "sm"}
      className={cn("cursor-pointer", size === "icon" && "size-8 p-0", size === "sm" && "px-2.5", classes)}
    />
  );
}
