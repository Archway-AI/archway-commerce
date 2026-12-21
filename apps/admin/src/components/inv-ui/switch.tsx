"use client";

/** A button with role="switch" supports keyboard input and screen readers. The visible label sits beside it. */
export function Switch({
  checked,
  onChange,
  label,
  help,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  help?: string | undefined;
  /** The accessible name when it must differ from the visible label, e.g. to say which variant the switch belongs to. */
  ariaLabel?: string | undefined;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-start gap-3">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${checked ? "border-primary bg-primary" : "border-line-strong bg-surface-strong"}`}
      >
        <span aria-hidden className={`size-3.5 rounded-full bg-bg shadow transition-transform ${checked ? "translate-x-[1.125rem]" : "translate-x-0.5"}`} />
      </button>
      <div className="min-w-0 text-sm">
        <p className="font-medium text-fg">{label}</p>
        {help ? <p className="text-xs text-muted">{help}</p> : null}
      </div>
    </div>
  );
}
