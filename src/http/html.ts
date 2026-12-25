// Server-rendered HTML where escaping is the default: every value placed in an `html` template is escaped unless it is
// itself the result of an `html` template (or `raw`). Text from the database (product names, notes, addresses) therefore
// cannot become markup, and a page that forgets to escape cannot be written by accident.
export class Html {
  readonly value: string;
  constructor(value: string) { this.value = value; }
  toString() { return this.value; }
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ESCAPES[c]);
/** Escapes only `&`, `<`, `>` (for Slack mrkdwn where quotes remain literal). */
export const escapeAngleEntities = (value: string): string => value.replace(/[&<>]/g, (c) => ESCAPES[c]);

/** Marks text that is already safe markup. Use it for constants and for output of `html`, never for stored text. */
export const raw = (value: string): Html => new Html(value);

type Part = Html | string | number | bigint | boolean | null | undefined | readonly Part[];

function render(part: Part): string {
  if (part == null || part === false) return "";
  if (part instanceof Html) return part.value;
  if (Array.isArray(part)) return part.map(render).join("");
  return escapeHtml(String(part));
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Html {
  let out = strings[0];
  values.forEach((value, i) => { out += render(value) + strings[i + 1]; });
  return new Html(out);
}
