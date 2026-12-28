"use client";

import { Disclosure } from "@archwayai/ui/ui";
import { expandDetails } from "../../../../components/expand-details.ts";
import { Field, inputClass } from "../../../../components/settings-screen.tsx";
import type { Option } from "../../../../lib/general-form.ts";
import { addressFields, addressLabels, type LocationValues } from "./location-values.ts";
import { SettingsSelect } from "../../../../components/settings-select.tsx";

/** Enter the country first, then the street, city, state and postal code. */
export function AddressFields({ idPrefix, address, countries, onChange, error, expanded = false }: {
  idPrefix: string;
  expanded?: boolean;
  address: LocationValues["address"];
  countries: readonly Option[];
  onChange: (key: keyof LocationValues["address"], value: string) => void;
  error: (key: string) => string | null;
}) {
  const order = expanded
    ? ["countryCode", "address1", "address2", "city", "zip", "provinceCode"] as const
    : ["countryCode", ...addressFields.filter((key) => key !== "countryCode")] as const;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {order.map((key) => {
        const id = `${idPrefix}-${key}`;
        const field = (
          <Field label={expanded && key === "countryCode" ? "Country or region" : addressLabels[key]} htmlFor={id} error={error(key)}>
            {key === "countryCode" ? (
              <SettingsSelect id={id} value={address[key]} onValueChange={(selected) => onChange(key, selected)}>
                {countries.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </SettingsSelect>
            ) : <input id={id} className={inputClass} value={address[key]} maxLength={1024} onChange={(e) => onChange(key, e.target.value)} />}
          </Field>
        );
        if (expanded && key === "provinceCode" && address.countryCode === "GB") {
          return <Disclosure key={key} className="sm:col-span-2" summary="More" openOnError ref={expandDetails(!!error(key))}>{field}</Disclosure>;
        }
        return <div key={key} className={expanded && !["city", "zip"].includes(key) ? "sm:col-span-2" : undefined}>{field}</div>;
      })}
    </div>
  );
}
