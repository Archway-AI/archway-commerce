import { Field } from "../../../../../components/settings-kit.tsx";
import { HEX } from "./theme-model.ts";

export function ColorField({ id, label, value, onChange, error }: {
  id: string; label: string; value: string; onChange: (value: string) => void; error?: string | undefined;
}) {
  return (
    <Field id={id} label={label} error={error}>
      <div className="flex min-w-0 items-center gap-2 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1.5 focus-within:ring-2">
        <input type="color" aria-label={`${label}, picker`} value={HEX.test(value) ? value.toLowerCase() : "#1c1917"}
          onChange={e => onChange(e.target.value.toUpperCase())} className="size-5 shrink-0 cursor-pointer rounded border border-line bg-transparent [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:border-0" />
        <input id={id} value={value} onChange={e => onChange(e.target.value)} aria-invalid={!!error}
          className="w-full min-w-0 border-0! bg-transparent! p-0! font-mono! text-[13px]! shadow-none! outline-none" placeholder="#RRGGBB" />
      </div>
    </Field>
  );
}
