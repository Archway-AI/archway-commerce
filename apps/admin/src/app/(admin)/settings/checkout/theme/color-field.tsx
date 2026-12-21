import { Field, TextInput } from "../../../../../components/settings-kit.tsx";
import { HEX } from "./theme-model.ts";

export function ColorField({ id, label, value, onChange, error }: {
  id: string; label: string; value: string; onChange: (value: string) => void; error?: string | undefined;
}) {
  return (
    <Field id={id} label={label} error={error}>
      <div className="flex min-w-0 items-center gap-2">
        <input type="color" aria-label={`${label}, picker`} value={HEX.test(value) ? value.toLowerCase() : "#1c1917"}
          onChange={(e) => onChange(e.target.value.toUpperCase())} className="h-8 w-9 shrink-0 cursor-pointer rounded border border-line-strong" />
        <TextInput id={id} value={value} onChange={onChange} error={error} placeholder="#RRGGBB" />
      </div>
    </Field>
  );
}
