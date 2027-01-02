import * as React from "react";
import { cn } from "../../lib/cn.ts";

const BOX = "rounded-[var(--radius-sm)] disabled:cursor-not-allowed disabled:opacity-50";

// appearance-none, or WebKit on macOS ignores the height and padding and draws a ~22px pop-up button. The chevron is then ours (--select-chevron,
// globals.css); forced-colors mode drops background images, so it gets the browser's control back.
const DROPDOWN =
  "h-9 max-sm:min-h-11 appearance-none bg-[image:var(--select-chevron)] bg-[length:1rem] bg-[position:right_0.5rem_center] bg-no-repeat forced-colors:appearance-auto";

/**
 * The admin's one native `<select>`. No "use client", so a Server Component's GET filter form stays zero-JS. It renders the element alone (no wrapper),
 * so a caller's layout classes apply to the control itself; `multiple` or `size` above 1 is a list box and keeps the browser's drawing.
 */
export function NativeSelect({ className, ...props }: React.ComponentProps<"select">) {
  const listBox = props.multiple || (props.size ?? 0) > 1;
  return <select data-slot="native-select" {...props} className={listBox ? cn(BOX, className) : cn(BOX, DROPDOWN, className, "pr-8")} />;
}
