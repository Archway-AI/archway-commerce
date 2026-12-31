"use client";

import { useState, type ComponentProps } from "react";

export function FileField({ label, onChange, ...props }: Pick<ComponentProps<"input">, "name" | "accept" | "multiple" | "disabled" | "onChange"> & { label: string }) {
  const [names, setNames] = useState("");
  return (
    <label className="block min-w-0 space-y-1 text-sm font-medium">
      <span>{label}</span>
      <input {...props} type="file" className="peer sr-only" onChange={event => {
        setNames(Array.from(event.currentTarget.files ?? [], file => file.name).join(", "));
        onChange?.(event);
      }} />
      <span className="block cursor-pointer rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-2 font-normal wrap-anywhere peer-focus-visible:ring-2 peer-focus-visible:ring-focus peer-disabled:cursor-default peer-disabled:opacity-50">
        {names || "Choose file"}
      </span>
    </label>
  );
}
