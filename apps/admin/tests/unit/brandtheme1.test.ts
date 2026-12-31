// The Admin's side of the checkout theme and the structured email copy. The editor shows a field for each piece of copy the email has
// (the default wording as its placeholder) and sends the pieces, never a body; the admin proxy opens /checkout-theme to people and not to agents.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SaveBar } from "../../src/components/save-bar.tsx";
import { Button } from "@archwayai/ui/ui";
import { NotificationEditor } from "../../src/app/(admin)/settings/notifications/[handle]/notification-editor.tsx";
import type { NotificationDetailResponse, NotificationView } from "../../src/lib/engine-types.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";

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
  useRef: (current: unknown) => ({ current }),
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
  bodyEditable: false, customBodyKept: false, defaultSubject: "Order {{ name }} confirmed", defaultBody: "<p>default</p>", variables: [],
  copy: { heading: null, introText: null, ctaLabel: null, footerText: "Saved closing line" },
  copyFields: ["heading", "introText", "ctaLabel", "footerText"],
  defaultCopy: { heading: "Thank you for your order", introText: "Order {{ name }} is confirmed.", ctaLabel: "View your order" },
  version: 3, updatedAt: null, updatedBy: null, recentOpsNotice: null,
};
const detail: NotificationDetailResponse = { notification: view, versions: [], opsNotices: [], staffTestAddress: null };
const render = () => { hooks.render(); return NotificationEditor({ initialDetail: detail, initialPreview: null }); };

afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

it("shows a field for each piece of copy, with the default wording as its placeholder, and saves the pieces without a body", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({ notification: view });
  }));
  const first = render();
  const markup = renderToStaticMarkup(first);
  for (const label of ["Heading", "Opening line", "Button label", "Closing line"]) expect(markup).toContain(label);
  expect(markup).toContain('placeholder="Thank you for your order"');
  expect(markup).toContain("Saved closing line");

  find(first, (n) => n.type === "input" && n.props.id === "notification-copy-heading")!.props.onChange!({ target: { value: "Thanks a lot" } });
  const dirty = render();
  const bar = find(dirty, n => n.type === SaveBar)!;
  const save = find(SaveBar(bar.props as Parameters<typeof SaveBar>[0]), n => n.type === Button && n.props.children === "Save")!;
  await save.props.onClick!();
  expect(sent[0]).toEqual({ heading: "Thanks a lot", expectedVersion: 3 });
});

it("the admin proxy opens /checkout-theme to people, and refuses an agent's key", () => {
  expect(proxyPathProblem(["checkout-theme"])).toBeNull();
  expect(proxyPathProblem(["checkout-theme"], "PUT")).toBeNull();
  expect(proxyPathProblem(["checkout-theme"], "GET", "agent")?.status).toBe(403);
});

// The preview loads the merchant's logo without sending the Admin's address, and picks the button text colour as the engine does.
it("the theme preview's logo sends no referrer, and its button ink matches the engine's choice", async () => {
  const { Preview, inkOn } = await import("../../src/app/(admin)/settings/checkout/theme/theme-form.tsx");
  const values = {
    accentColor: "#008B80", accentHoverColor: "#008B80", backgroundColor: "#FFFFFF", summaryPanelColor: "#F4F6F4", headerBackgroundColor: "#FFFFFF", headerTextColor: "#1B1F1D",
    logoUrl: "https://shop.brand.example/logo.png", logoMaxHeightPx: "40", borderRadiusPx: "8", fontFamily: "__proto__", emailHeaderNote: "", emailFooterNote: "",
  };
  const markup = renderToStaticMarkup(Preview({ v: values, savedLogo: values.logoUrl, shopName: "Synthetic Supply Co" }));
  expect(markup.match(/<img[^>]*>/g)?.every((img) => /referrerPolicy="no-referrer"/i.test(img))).toBe(true);
  expect(markup).toContain("font-family:system-ui");
  // #008B80: the engine (src/checkout/theme.ts inkOn, with #111827's exact luminance) picks the dark ink.
  expect(inkOn("#008B80")).toBe("#111827");
  expect(inkOn("#1D4B3C")).toBe("#FFFFFF");
});
