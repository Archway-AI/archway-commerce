import type { NotificationView } from "./engine-types.ts";

export type NotificationFilterTab = "all" | "customer" | "staff" | "customized";

export function filterNotifications(
  items: readonly NotificationView[],
  tab: NotificationFilterTab,
  query: string,
): NotificationView[] {
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    if (tab === "customer" && item.category !== "customer") return false;
    if (tab === "staff" && item.category !== "staff") return false;
    if (tab === "customized" && !item.customized && item.enabled) return false;
    if (!needle) return true;
    return (
      item.title.toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle) ||
      item.group.toLowerCase().includes(needle)
    );
  });
}

export type NotificationSection = {
  category: "customer" | "staff";
  title: string;
  groups: { group: string; items: NotificationView[] }[];
};

export function groupNotifications(items: readonly NotificationView[]): NotificationSection[] {
  const byCategory: Record<"customer" | "staff", Map<string, NotificationView[]>> = {
    customer: new Map(),
    staff: new Map(),
  };

  for (const item of items) {
    const map = byCategory[item.category];
    const bucket = map.get(item.group) ?? [];
    bucket.push(item);
    map.set(item.group, bucket);
  }

  const sections: NotificationSection[] = [];
  if (byCategory.customer.size > 0) {
    sections.push({
      category: "customer",
      title: "Customer notifications",
      groups: [...byCategory.customer.entries()].map(([group, groupItems]) => ({ group, items: groupItems })),
    });
  }
  if (byCategory.staff.size > 0) {
    sections.push({
      category: "staff",
      title: "Staff notifications",
      groups: [...byCategory.staff.entries()].map(([group, groupItems]) => ({ group, items: groupItems })),
    });
  }
  return sections;
}

export function hasUnsavedChanges(
  saved: Pick<NotificationView, "subject" | "body" | "enabled">,
  draft: { subject: string; body: string; enabled: boolean },
): boolean {
  return saved.subject !== draft.subject || saved.body !== draft.body || saved.enabled !== draft.enabled;
}

export function liquidTagForVariable(name: string): string {
  return `{{ ${name} }}`;
}

/** Relative dates for notifications ("Today at 2:24 pm", "Yesterday", "Dec 3"). */
export function formatRelativeDate(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";

  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  const timeText = date
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })
    .toLowerCase();

  if (sameDay(date, now)) return `Today at ${timeText}`;
  if (sameDay(date, yesterday)) return `Yesterday at ${timeText}`;
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
