// Custom notification email content is off in the engine (it refuses a body), so the editor shows the body read-only with a short note,
// and never sends a body when it saves, previews or sends a test email.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { NotificationEditor } from "../../src/app/(admin)/settings/notifications/[handle]/notification-editor.tsx";
import { ConfirmDialog } from "../../src/components/ui/dialog.tsx";
import type { NotificationDetailResponse, NotificationView } from "../../src/lib/engine-types.ts";

const hooks = vi.hoisted(() => {
  const state: unknown[] = [];
  let cursor = 0;
  return {
    render() { cursor = 0; },
    reset() { state.length = 0; },
    useState(value: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = value;
      return [state[index], (next: unknown) => { state[index] = typeof next === "function" ? (next as (v: unknown) => unknown)(state[index]) : next; }];
    },
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: () => ({ current: null }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => "/settings/notifications/order_confirmation" }));

type Props = { children?: ReactNode; id?: string; readOnly?: boolean; onClick?: () => Promise<void> | void; onChange?: (e: { target: { value: string } }) => void };
function find(node: ReactNode, match: (el: ReactElement<Props>) => boolean): ReactElement<Props> | undefined {
  if (!isValidElement<Props>(node)) return;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

const view: NotificationView = {
  handle: "order_confirmation", title: "Order confirmation", description: "Sent after an order.", category: "customer", group: "Orders",
  topic: "orders/create", canDisable: false, enabled: true, customized: false, subject: "Order {{ name }} confirmed", body: "<p>default</p>",
  bodyEditable: false, customBodyKept: true, defaultSubject: "Order {{ name }} confirmed", defaultBody: "<p>default</p>", variables: [],
  version: 2, updatedAt: null, updatedBy: null, recentOpsNotice: null,
};
const detail: NotificationDetailResponse = { notification: view, versions: [], opsNotices: [], staffTestAddress: null };
const render = () => { hooks.render(); return NotificationEditor({ initialDetail: detail, initialPreview: null }); };

afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

it("disables the revert confirmation while the request is pending", async () => {
  const request = vi.fn(async () => Response.json({ error: "Try again" }, { status: 422 }));
  vi.stubGlobal("fetch", request);
  const confirm = () => {
    const dialog = find(render(), (el) => el.type === ConfirmDialog)!;
    const props = dialog.props as Parameters<typeof ConfirmDialog>[0];
    return find(ConfirmDialog(props), (el) => el.props.onClick === props.onConfirm)!.props;
  };
  const pending = confirm().onClick!();
  expect(confirm()).toHaveProperty("disabled", true);
  await pending;
  expect(confirm()).toHaveProperty("disabled", false);
  expect(request).toHaveBeenCalledTimes(1);
});

it("shows the body read-only with a note, and saves the subject without a body", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({ notification: { ...view, subject: "Thanks" } });
  }));
  const first = render();
  const markup = renderToStaticMarkup(first);
  expect(markup).toContain("Editing the email content is not available yet");
  expect(markup).toContain("A custom body saved earlier is kept but not sent.");
  expect(markup).not.toContain("Available variables");
  const textarea = find(first, (n) => n.type === "textarea")!;
  expect(textarea.props.readOnly).toBe(true);

  find(first, (n) => n.type === "input" && n.props.id === "notification-subject")!.props.onChange!({ target: { value: "Thanks" } });
  const dirty = render();
  const save = find(dirty, (n) => n.type === "button" && Children.toArray(n.props.children).join("") === "Save")!;
  await save.props.onClick!();
  expect(sent.length).toBeGreaterThan(0);
  for (const body of sent) expect(body).not.toHaveProperty("body");
  expect(sent[0]).toMatchObject({ subject: "Thanks", expectedVersion: 2 });
});

function historyEditor(subject: string | null) {
  const initialDetail: NotificationDetailResponse = {
    ...detail,
    notification: { ...view, copyFields: ["heading"] },
    versions: [{
      id: "older", version: 1, action: "update", enabled: false, subject, body: "Old custom body",
      changedBy: null, createdAt: "2026-01-07T12:00:00Z",
    }],
  };
  return () => {
    hooks.render();
    const tree = NotificationEditor({ initialDetail, initialPreview: null });
    const field = (id: string) => find(tree, (el) => el.props.id === id)!.props;
    const prompt = find(tree, (el) => el.type === ConfirmDialog && "open" in el.props && el.props.open === true);
    return {
      subject: field("notification-subject"),
      heading: field("notification-copy-heading"),
      body: field("notification-body"),
      load: find(tree, (el) => el.type === "button" && el.props.children === "Load into editor")!.props.onClick!,
      prompt: prompt?.props as Parameters<typeof ConfirmDialog>[0] | undefined,
      hasNotice: (text: string) => Boolean(find(tree, (el) => el.type === "p" && el.props.children === text)),
    };
  };
}

it("keeps a copy-only edit when the history prompt is dismissed and loads only after confirmation", () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const editor = historyEditor("Earlier subject");
  editor().heading.onChange!({ target: { value: "Unsaved heading" } });
  editor().load();
  const pending = editor();
  expect(pending.prompt?.description).toContain("version 1 of Order confirmation");
  expect(pending.subject).toHaveProperty("value", view.subject);
  pending.prompt!.onOpenChange(false);
  const cancelled = editor();
  expect(cancelled.prompt).toBeUndefined();
  expect(cancelled.heading).toHaveProperty("value", "Unsaved heading");
  expect(cancelled.hasNotice("Unsaved changes")).toBe(true);
  expect(cancelled.subject).toHaveProperty("value", view.subject);
  cancelled.load();
  editor().prompt!.onConfirm();
  const loaded = editor();
  expect(loaded.prompt).toBeUndefined();
  expect(loaded.subject).toHaveProperty("value", "Earlier subject");
  expect(loaded.heading).toHaveProperty("value", "");
  expect(loaded.body).toHaveProperty("value", view.body);
  expect(loaded.hasNotice("Loaded past version into the editor. Save to apply it.")).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

it("loads clean history directly and does not suggest Save when permitted values already match", () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const editor = historyEditor(null);
  editor().load();
  const loaded = editor();
  expect(loaded.prompt).toBeUndefined();
  expect(loaded.hasNotice("The editor matches the saved template.")).toBe(true);
  expect(loaded.hasNotice("Unsaved changes")).toBe(false);
  expect(request).not.toHaveBeenCalled();
});
