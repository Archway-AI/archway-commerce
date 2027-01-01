"use client";

import * as React from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "../../lib/cn.ts";

export const Select = SelectPrimitive.Root;
export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      className={cn(
        "flex h-9 max-sm:min-h-11 min-w-0 w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1 text-sm font-normal text-fg aria-invalid:border-danger shadow-none transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1 cursor-pointer",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({
  className,
  children,
  position = "popper",
  container,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & { container?: HTMLElement | null }) {
  return (
    <SelectPrimitive.Portal container={container}>
      <SelectPrimitive.Content
        data-slot="select-content"
        position={position}
        className={cn(
          "relative z-50 max-h-72 min-w-[8rem] overflow-hidden rounded-[var(--radius-md)] border border-line bg-surface text-fg shadow-lg",
          position === "popper" && "w-[var(--radix-select-trigger-width)] translate-y-1",
          className,
        )}
        {...props}
      >
        <SelectPrimitive.ScrollUpButton className="flex cursor-default items-center justify-center py-1 text-muted">
          <ChevronUp className="size-3.5" aria-hidden />
        </SelectPrimitive.ScrollUpButton>
        <SelectPrimitive.Viewport className="p-1">{children}</SelectPrimitive.Viewport>
        <SelectPrimitive.ScrollDownButton className="flex cursor-default items-center justify-center py-1 text-muted">
          <ChevronDown className="size-3.5" aria-hidden />
        </SelectPrimitive.ScrollDownButton>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "relative flex max-sm:min-h-11 w-full cursor-pointer select-none items-center rounded-[var(--radius-sm)] py-1.5 pl-2.5 pr-7 text-sm font-normal text-fg outline-none focus:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <span className="absolute right-2 flex size-3.5 items-center justify-center">
        <SelectPrimitive.ItemIndicator>
          <Check className="size-3.5 text-fg" aria-hidden />
        </SelectPrimitive.ItemIndicator>
      </span>
    </SelectPrimitive.Item>
  );
}

const EMPTY_SENTINEL = "__archway_empty__";

export type SelectOption = { value: string; label: string };

/** Drop-in shadcn Select that accepts empty string values cleanly via an internal sentinel. */
export function SimpleSelect({
  id,
  name,
  ariaLabel,
  invalid,
  describedBy,
  value,
  onValueChange,
  options,
  placeholder = "Select...",
  disabled,
  className,
}: {
  id?: string | undefined;
  name?: string | undefined;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
  ariaLabel?: string | undefined;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
}) {
  // showModal makes the rest of the document inert, including body-level portals.
  const [dialog, setDialog] = React.useState<HTMLDialogElement | null>(null);
  const findDialog = React.useCallback((button: HTMLButtonElement | null) => {
    setDialog(button?.closest("dialog") ?? null);
  }, []);
  const selected = options.find((option) => option.value === value);
  const encode = (v: string) => (v === "" ? EMPTY_SENTINEL : v);
  const decode = (v: string) => (v === EMPTY_SENTINEL ? "" : v);
  return (
    <>
      {name && <input type="hidden" name={name} value={value} />}
      <Select value={encode(value)} onValueChange={(v) => onValueChange(decode(v))} disabled={disabled}>
        <SelectTrigger
          ref={findDialog}
          id={id}
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          className={className}
        >
          <SelectValue placeholder={placeholder}>
            {selected?.label ?? (value === "" ? <span className="text-dim">{placeholder}</span> : "Current value unavailable")}
          </SelectValue>
        </SelectTrigger>
        <SelectContent container={dialog}>
          {options.map((opt) => (
            <SelectItem key={encode(opt.value)} value={encode(opt.value)}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  );
}
