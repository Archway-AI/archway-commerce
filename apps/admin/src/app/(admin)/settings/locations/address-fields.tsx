"use client";

import { Field, inputClass } from "../../../../components/settings-screen.tsx";
import type { Option } from "../../../../lib/general-form.ts";
import { addressFields, addressLabels, type LocationValues } from "./location-values.ts";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

/** Enter the country first, then the street, city, state and postal code. */
export function AddressFields({ idPrefix, address, countries, onChange, error }: {
  idPrefix: string;
  address: LocationValues["address"];
  countries: readonly Option[];
  onChange: (key: keyof LocationValues["address"], value: string) => void;
  error: (key: string) => string | null;
}) {
  const order = ["countryCode", ...addressFields.filter((key) => key !== "countryCode")] as const;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {order.map((key) => {
        const id = `${idPrefix}-${key}`;
        return (
          <Field key={key} label={addressLabels[key]} htmlFor={id} error={error(key)}>
            {key === "countryCode" ? (
              <NativeSelect id={id} className={inputClass} value={address[key]} onChange={(e) => onChange(key, e.target.value)}>
                {countries.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </NativeSelect>
            ) : <input id={id} className={inputClass} value={address[key]} maxLength={1024} onChange={(e) => onChange(key, e.target.value)} />}
          </Field>
        );
      })}
    </div>
  );
}
