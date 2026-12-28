// Mirror the editable scalar formats in the engine's content value parser. Empty means clear the field.
export function metafieldValueProblem(type: string, value: string): string | null {
  if (!value) return null;
  switch (type) {
    case "number_integer": return /^-?\d{1,18}$/.test(value) ? null : "Enter a whole number with at most 18 digits.";
    case "number_decimal": return /^-?\d+(?:\.\d+)?$/.test(value) ? null : "Enter a decimal number.";
    case "boolean": return value === "true" || value === "false" ? null : "Choose true or false.";
    case "date": {
      const date = new Date(value + "T00:00:00Z");
      return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
        ? null : "Enter a valid date in YYYY-MM-DD format.";
    }
    case "single_line_text_field": return /[\r\n]/.test(value) ? "Enter a single line." : null;
    default: return null;
  }
}
