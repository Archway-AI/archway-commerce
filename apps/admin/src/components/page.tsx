import Link from "next/link";
import type { ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { FramePage, TitleSlot } from "./frame-page.tsx";
import { PageMoreMenu, PhoneActions } from "./page-more-menu.tsx";

export type Crumb = { label: string; href?: string | undefined };

/** A link-style action. `action` is the governed or analytics name, written to data-archway-action. */
export type PageAction = {
  label: string;
  action: string;
  href: string;
  disabled?: boolean | undefined;
  tone?: "danger" | undefined;
  variant?: "quiet" | "outline" | "secondary" | undefined;
};

export const BUTTON_PRIMARY =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] bg-primary px-3 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50";
export const BUTTON_SECONDARY =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] border border-[var(--ds-edge)] bg-surface px-3 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";

export type PageProps = {
  /** The page's name, or the item's name on a detail page. The title bar shows it (frame-page.tsx). */
  title: string;
  hideTabs?: boolean;
  tabCount?: { id: string; value: number } | undefined;
  /** Detail pages: the parent list, which the title bar links back to. Giving it makes this a detail page. */
  breadcrumb?: readonly Crumb[] | undefined;
  /** A picker at the top of the page, like "All locations". */
  context?: ReactNode | undefined;
  /** Status badges at the top of the page. */
  badges?: ReactNode | undefined;
  subtitle?: string | undefined;
  /** The one filled button. */
  primary?: PageAction | ReactNode | undefined;
  /** Light buttons beside it. */
  compactActions?: boolean;
  phoneActions?: ReactNode;
  secondary?: readonly (PageAction | ReactNode)[] | undefined;
  /** The "More actions" menu. */
  more?: readonly PageAction[] | undefined;
  /** Previous and next record on detail pages. A missing href renders the arrow disabled. */
  prevHref?: string | undefined;
  nextHref?: string | undefined;
  /** Stretch edge-to-edge even when breadcrumb is present (used by spreadsheet bulk editors). */
  fullWidth?: boolean | undefined;
  children?: ReactNode | undefined;
};

function isAction(x: unknown): x is PageAction {
  return typeof x === "object" && x !== null && "action" in x && "href" in x && "label" in x;
}

function ActionLink({ a, className }: { a: PageAction; className: string }) {
  if (a.disabled) {
    return (
      <span aria-disabled="true" data-archway-action={a.action} className={`${className} cursor-not-allowed opacity-50`}>
        {a.label}
      </span>
    );
  }
  // A file download is a plain link (the router must not render it as a page), and so is a #hash that opens a dialog: only a real hash
  // navigation fires hashchange, which the dialogs listen for.
  if (a.href.startsWith("/api/") || a.href.startsWith("#") || a.href.includes("#")) {
    return (
      <a href={a.href} {...(a.href.startsWith("/api/") ? { download: true } : {})} data-archway-action={a.action} className={className}>
        {a.label}
      </a>
    );
  }
  return (
    <Link href={a.href} prefetch={false} data-archway-action={a.action} className={className}>
      {a.label}
    </Link>
  );
}

/** The header button looks like plain text until hover. */
export const BUTTON_QUIET =
  "inline-flex items-center min-h-8 gap-1.5 rounded-[var(--radius-sm)] px-2.5 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:opacity-50";

/** Subtle ghost/outline header button: hairline border, transparent fill, crisp hover. */
export const BUTTON_OUTLINE =
  "inline-flex items-center min-h-8 gap-1.5 whitespace-nowrap rounded-[var(--radius-sm)] border border-[var(--ds-edge)] bg-transparent px-3 py-1 text-[13px] font-medium text-fg transition-colors hover:border-line-strong hover:bg-hover disabled:opacity-50";

function secondaryActionClass(variant: PageAction["variant"]): string {
  if (variant === "outline") return BUTTON_OUTLINE;
  if (variant === "secondary") return BUTTON_SECONDARY;
  return BUTTON_QUIET;
}

function RecordArrow({ href, dir }: { href: string | undefined; dir: "prev" | "next" }) {
  const label = dir === "prev" ? "Previous record" : "Next record";
  const Icon = dir === "prev" ? ChevronUp : ChevronDown;
  const cls = "inline-flex size-7 items-center justify-center text-fg";
  if (!href) {
    return (
      <span aria-label={label} aria-disabled="true" className={`${cls} opacity-30`}>
        <Icon className="size-4" aria-hidden />
      </span>
    );
  }
  return (
    <Link href={href} prefetch={false} aria-label={label} className={`${cls} rounded-[var(--radius-sm)] hover:bg-hover`}>
      <Icon className="size-4" aria-hidden />
    </Link>
  );
}

/**
 * Every page inside the shared menu. The title bar has the title and the way back; this draws what belongs to the page itself:
 * a picker or badges and the description on the left, and the buttons, "More actions" and record arrows on the right.
 */
export function Page({ title, tabCount, hideTabs = false, breadcrumb, context, badges, subtitle, primary, secondary, compactActions, phoneActions, more, prevHref, nextHref, fullWidth, children }: PageProps) {
  const hasRecordNav = prevHref !== undefined || nextHref !== undefined;
  const parent = breadcrumb?.at(-1);
  const hasActions = Boolean(secondary?.length || more?.length || primary !== undefined || hasRecordNav);
  const hasLead = Boolean(context || subtitle);
  return (
    <div className={parent && !fullWidth ? "mx-auto w-full min-w-0 max-w-[1200px]" : "w-full min-w-0"}>
      <FramePage title={title} tabCount={tabCount} {...(hideTabs ? { hideTabs } : {})} back={parent} />
      {badges && <TitleSlot slot="badges">{badges}</TitleSlot>}
      {hasLead && (
        <header className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 basis-60 space-y-1">
            {context && <div className={compactActions ? "hidden sm:flex sm:flex-wrap sm:items-center sm:gap-1.5" : "flex flex-wrap items-center gap-1.5"}>{context}</div>}
            {subtitle && <p className="text-xs text-muted">{subtitle}</p>}
          </div>
        </header>
      )}
      {hasActions && (
        <TitleSlot>
          <div data-testid="page-actions" className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <div className={compactActions ? "hidden sm:contents" : "contents"}>
            {secondary?.map((a, i) => (isAction(a) ? <ActionLink key={a.label} a={a} className={secondaryActionClass(a.variant)} /> : <span key={i}>{a}</span>))}
            </div>
            {compactActions && <PhoneActions>
              <summary className={`${BUTTON_OUTLINE} cursor-pointer list-none`}>More <ChevronDown className="size-3.5" /></summary>
              <div className="absolute right-0 z-30 grid max-h-[70dvh] w-56 gap-1 overflow-y-auto rounded-md border border-line bg-surface p-2 shadow-md">
                {secondary?.map((a, i) => isAction(a) ? <ActionLink key={a.label} a={a} className={BUTTON_QUIET} /> : <span key={i}>{a}</span>)}
                {phoneActions}
                {hasRecordNav && <span className="flex justify-between">
                  <RecordArrow href={prevHref} dir="prev" />
                  <RecordArrow href={nextHref} dir="next" />
                </span>}
                {more?.map(a => <ActionLink key={a.label} a={a} className={`${BUTTON_QUIET} ${a.tone === "danger" ? "text-critical" : ""}`} />)}
              </div>
            </PhoneActions>}
            <div className={compactActions ? "hidden sm:contents" : "contents"}>
            {more && more.length > 0 && <PageMoreMenu items={more} />}
            </div>
            {primary !== undefined && (isAction(primary) ? <ActionLink a={primary} className={BUTTON_PRIMARY} /> : primary)}
            {hasRecordNav && (
              <span className={compactActions ? "ml-1 hidden items-center sm:flex" : "ml-1 flex items-center"}>
                <RecordArrow href={prevHref} dir="prev" />
                <RecordArrow href={nextHref} dir="next" />
              </span>
            )}
          </div>
        </TitleSlot>
      )}
      {children}
    </div>
  );
}
