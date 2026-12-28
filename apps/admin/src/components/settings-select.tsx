"use client";

import { Children, isValidElement, useId, useState, type ReactNode } from "react";
import { SelectField } from "@archwayai/ui/ui";

// Some form choices clear a field. The shared picker reserves "" for its placeholder.
export function SettingsSelect({ children, value, defaultValue, onValueChange, name, id, disabled, "aria-label": label, "aria-describedby": hint }: {
  children: ReactNode; value?: string | undefined; defaultValue?: string; onValueChange?: (value: string) => void;
  name?: string; id?: string; disabled?: boolean; "aria-label"?: string; "aria-describedby"?: string | undefined;
}) {
  const empty = useId();
  function choices(nodes: ReactNode, prefix = "", disabledGroup = false): { value: string; label: string; disabled: boolean }[] {
    return Children.toArray(nodes).flatMap(child => {
      if (!isValidElement<{ value: string; label?: string; children: ReactNode; disabled?: boolean }>(child)) return [];
      const props = child.props;
      const disabled = disabledGroup || !!props.disabled;
      if (child.type === "optgroup") return choices(props.children, props.label ? props.label + " · " : "", disabled);
      return [{ value: props.value || empty, label: prefix + Children.toArray(props.children).join(""), disabled }];
    });
  }
  const options = choices(children);
  const [selected, setSelected] = useState(defaultValue ?? options[0]?.value);
  const current = value ?? selected;
  return <>
    {name && <input type="hidden" name={name} value={current === empty ? "" : current ?? ""} disabled={disabled} />}
    <SelectField {...(hint ? { "aria-describedby": hint } : {})} {...(id ? { id } : {})} {...(label ? { "aria-label": label } : {})} disabled={!!disabled}
      options={options} value={current || empty} onValueChange={next => {
        const raw = next === empty ? "" : next;
        setSelected(raw);
        onValueChange?.(raw);
      }} />
  </>;
}
