import { CardDescription, CardHeader } from "@archwayai/ui/ui";
import Link from "next/link";
import type { ReactNode } from "react";
import { BTN_DANGER, INPUT } from "./form-styles.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "./page.tsx";
import { InfoTip } from "./settings-patterns.tsx";
import { EmptyState, StatusBadge } from "./ui.tsx";
import type { BadgeTone } from "./ui.tsx";
import type { SettingsNotice } from "./use-settings-write.ts";

export const inputClass = `${INPUT} disabled:opacity-60`;
export const primaryButton = BUTTON_PRIMARY;
export const secondaryButton = BUTTON_SECONDARY;
export const dangerButton = BTN_DANGER;

// Long labels can wrap, but tables need whole words for their intrinsic column widths.
const SETTINGS_WRAP = "wrap-anywhere [&_table]:wrap-normal";

/** Settings pages share one column width. */
export const SETTINGS_WIDTH = `min-w-0 w-full max-w-[900px] ${SETTINGS_WRAP}`;

/**
 * The frame of every settings page: the page title (with a context such as the store name or a badge), its header actions, then one column of
 * section cards. Detail pages link back to their parent inside Settings.
 */
export function SettingsFrame({
  title,
  subtitle,
  back,
  actions,
  context,
  children,
}: {
  title: string;
  subtitle?: string | undefined;
  back?: { href: string; label: string } | undefined;
  actions?: ReactNode | undefined;
  context?: ReactNode | undefined;
  children: ReactNode;
}) {
  return (
    <div className={`${SETTINGS_WIDTH} space-y-5 [&>div:first-child:empty]:hidden`}>
      <Page title={title} breadcrumb={back ? [back] : undefined} subtitle={back ? undefined : subtitle} context={context} secondary={actions ? [actions] : undefined} />
      {/* Page drops a subtitle beside a back link; a settings detail page shows it under the title (a metafield's namespace.key). */}
      {back && subtitle ? <p className="-mt-2 text-xs text-muted">{subtitle}</p> : null}
      {children}
    </div>
  );
}

/**
 * Show a title, optional info icon, description and optional action above the section's rows or fields.
 */
export function SectionCard({
  id, title, description, info, actions, children, className = "",
}: {
  id?: string | undefined;
  title?: string | undefined;
  description?: ReactNode | undefined;
  info?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  children?: ReactNode | undefined;
  className?: string | undefined;
}) {
  return (
    <section id={id} aria-label={title} className={`min-w-0 scroll-mt-4 rounded-[var(--radius-lg)] border border-line bg-surface ${SETTINGS_WRAP} ${className}`}>
      {(title || actions) && (
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            {title && (
              <div className="flex items-center gap-1">
                <h2 className="m-0 min-w-0 text-sm leading-5 font-medium text-fg">{title}</h2>
                {info ? <InfoTip label={title}>{info}</InfoTip> : null}
              </div>
            )}
            {description ? <CardDescription>{description}</CardDescription> : null}
          </div>
          {actions ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 max-sm:[&>button]:min-h-11 max-sm:[&>a]:min-h-11 max-sm:[&>a]:inline-flex max-sm:[&>a]:items-center">
              {actions}
            </div>
          ) : null}
        </CardHeader>
      )}
      <div className="min-w-0 space-y-3 p-4 empty:hidden has-[>.settings-rows:only-child]:p-0 [&>.settings-rows:only-child]:border-0">
        {children}
      </div>
    </section>
  );
}

/** A plain label/value row, for read-only settings. */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-line py-2.5 last:border-b-0 sm:flex-row sm:items-start sm:gap-4">
      <dt className="w-48 max-w-full shrink-0 text-[13px] leading-[18px] font-medium text-muted">{label}</dt>
      <dd className="min-w-0 text-sm text-fg">{children}</dd>
    </div>
  );
}

export function Field({ label, htmlFor, hint, error, children }: { label: string; htmlFor: string; hint?: string | undefined; error?: string | null | undefined; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1.5 block text-[13px] leading-[18px] font-medium text-fg">{label}</label>
      {children}
      {hint && !error && <p className="mt-1 text-[13px] leading-[18px] text-muted">{hint}</p>}
      {error && <p role="alert" className="mt-1 text-[13px] leading-[18px] text-danger">{error}</p>}
    </div>
  );
}

/** The result of a write, in plain words. A pending write names the owner approval, never a policy code. */
export function NoticeBanner({ notice }: { notice: SettingsNotice | null }) {
  if (!notice) return null;
  const cls = notice.kind === "ok" ? "banner banner-ok" : notice.kind === "pending" ? "banner banner-warn" : "banner banner-err";
  return (
    <div role={notice.kind === "error" ? "alert" : "status"} className={cls}>
      <p className="text-sm font-medium text-fg">{notice.message}</p>
      {notice.kind === "pending" && <Link href="/approvals" className="mt-1 inline-block text-xs font-medium text-fg underline underline-offset-4">See waiting approvals</Link>}
      {notice.kind === "conflict" && <button type="button" onClick={() => window.location.reload()} className="mt-1 text-xs font-medium text-fg underline underline-offset-4">Reload</button>}
    </div>
  );
}

/** Show a short status label in a badge. */
export function Pill({ children, tone = "neutral" }: { children: string; tone?: BadgeTone }) {
  return <StatusBadge label={children} tone={tone} />;
}

export function Toggle({ id, checked, onChange, label, disabled }: { id: string; checked: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-sm text-fg">
      <input id={id} type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="size-4 accent-[var(--color-primary)]" />
      {label}
    </label>
  );
}

/** Show the empty state when a settings list has no entries. */
export function EmptyNote({ title, children }: { title: string; children: string | (string | number)[] }) {
  return <EmptyState title={title} description={Array.isArray(children) ? children.join("") : children} />;
}
