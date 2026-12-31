// Stripe keys save independently. A failed field keeps its value and error when the other key saves.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { PlatformForm } from "../../src/app/(admin)/settings/archway/[page]/platform-form.tsx";
import type { SettingsPageView } from "../../src/lib/settings-types.ts";

const hooks = vi.hoisted(() => {
  const state: unknown[] = [];
  let cursor = 0;
  return {
    render() { cursor = 0; },
    reset() { state.length = 0; },
    useState(value: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = value;
      return [state[index], (next: unknown) => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
    },
  };
});
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: hooks.useState, useRef: (current: unknown) => ({ current }), useCallback: (fn: unknown) => fn }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

type Props = {
  summary?: string; openOnError?: boolean; open?: boolean; onSave?: () => void; title?: string;
  children?: ReactNode;
  id?: string;
  value?: string;
  "aria-label"?: string;
  onClick?: () => void;
  onChange?: (value: string) => void;
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>;
};
type Component = (props: Props) => ReactNode;

function find(node: ReactNode, match: (el: ReactElement<Props>) => boolean): ReactElement<Props> | undefined {
  if (!isValidElement<Props>(node)) return;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

const view: SettingsPageView = {
  id: "payment-provider", group: "platform", title: "Payment provider credentials", hint: "", href: "/settings/archway/payment-provider",
  settings: {}, secrets: { "stripe.secretKey": true, "stripe.webhookSecret": true }, destinations: {}, destinationFields: {},
  sections: [{ title: "Stripe keys", fields: [
    { name: "stripe.secretKey", label: "Secret key", input: "secret" },
    { name: "stripe.webhookSecret", label: "Webhook signing secret", input: "secret" },
  ] }],
  status: null,
};

/** The page, then each secret card rendered in order, so every hook keeps its place between renders. */
function render() {
  hooks.render();
  const page = PlatformForm({ view });
  const cards: ReactNode[] = [];
  const collect = (node: ReactNode) => {
    if (!isValidElement<Props>(node)) return;
    if (typeof node.type === "function" && node.type.name === "SecretField") cards.push((node.type as Component)(node.props));
    for (const child of Children.toArray(node.props.children)) collect(child);
  };
  collect(page);
  return { secretKey: cards[0]!, signingSecret: cards[1]! };
}

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
});

it("keeps the refused Stripe key visible as an error after saving the other key", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => {
    const { name } = JSON.parse(String(init.body));
    return name === "stripe.secretKey"
      ? Response.json({ error: "The secret key was refused." }, { status: 400 })
      : Response.json({ name, set: true });
  }));
  const button = (card: ReactNode, label: string) => find(card, (node) => node.type === "button" && node.props["aria-label"] === label)!.props;
  const input = (card: ReactNode, id: string) => find(card, (node) => node.props.id === id && typeof node.props.onChange === "function")?.props;
  const form = (card: ReactNode) => find(card, (node) => node.type === "form")!.props;

  const opened = render();
  button(opened.secretKey, "Replace secret key").onClick!();
  button(opened.signingSecret, "Replace webhook signing secret").onClick!();
  const editing = render();
  input(editing.secretKey, "setting-stripe-secretKey")!.onChange!("refused-example");
  input(editing.signingSecret, "setting-stripe-webhookSecret")!.onChange!("accepted-example");
  const ready = render();
  await Promise.all([form(ready.secretKey).onSubmit!({ preventDefault() {} }), form(ready.signingSecret).onSubmit!({ preventDefault() {} })]);

  const after = render();
  const secretKey = renderToStaticMarkup(after.secretKey);
  const signingSecret = renderToStaticMarkup(after.signingSecret);
  expect(secretKey.includes("The secret key was refused.")).toBe(true);
  expect(secretKey.includes("Saved.")).toBe(false);
  expect(signingSecret.includes("Saved. It is stored encrypted and is not shown again.")).toBe(true);
  expect(input(after.secretKey, "setting-stripe-secretKey")?.value).toBe("refused-example");
  expect(input(after.signingSecret, "setting-stripe-webhookSecret")).toBeUndefined();
});

it("asks before clearing the saved agent order limit", () => {
  const name = "agentic.maxOrderMinor";
  const draw = () => {
    hooks.render();
    return PlatformForm({ view: { ...view, id: "agentic", settings: { [name]: "50000" },
      sections: [{ title: "Limits", fields: [{ name, label: "Maximum order total", input: "text" }] }] } });
  };
  find(draw(), el => !!el.props.onChange)!.props.onChange!("");
  find(draw(), el => !!el.props.onSave)!.props.onSave!();
  expect(find(draw(), el => el.props.title === "Remove the agent order limit?")!.props.open).toBe(true);
});

it("shows the consequences of replacing signing keys before entry", () => {
  hooks.render();
  const keys = ["webhooks.signingKey", "customer.secret"];
  const page = PlatformForm({ view: { ...view, id: "api-access", secrets: Object.fromEntries(keys.map(name => [name, true])),
    sections: [{ title: "Keys", fields: keys.map(name => ({ name, label: name, input: "secret" })) }] } });
  const html = renderToStaticMarkup(find(page, el => el.props.title === "Keys")!);
  expect(html).toContain("invalidates existing order status links");
  expect(html).toContain("changes webhook signatures");
});

it("shows the endpoint under For developers and reveals invalid image delivery settings", () => {
  hooks.render();
  const page = PlatformForm({ panel: true, view: { ...view, id: "media", sections: [
    { title: "Storage", fields: [
      { name: "media.s3Bucket", label: "Bucket", input: "text" },
      { name: "media.s3Endpoint", label: "Endpoint", input: "url" },
    ] },
    { title: "Delivery", fields: [{ name: "media.transform", label: "Image delivery", input: "text" }] },
  ] } });
  const storage = find(page, node => node.type === "section");
  const html = renderToStaticMarkup(storage!);
  expect(html).toMatch(/Bucket.*For developers.*Endpoint.*type="url"/s);
  expect(html).not.toContain("<details");
  expect(find(storage, node => !!node.props.summary)).toBeUndefined();
  const delivery = find(page, node => node.props.summary === "Image delivery");
  expect(delivery?.props.openOnError).toBe(true);
});

it("offers storage regions and keeps a provider-specific region editable", () => {
  hooks.render();
  const page = PlatformForm({ panel: true, view: { ...view, id: "media", settings: { "media.s3Region": "custom-west" },
    sections: [{ title: "Storage", fields: [
      { name: "media.s3Bucket", label: "Bucket", input: "text" },
      { name: "media.s3Region", label: "Region", input: "text" },
    ] }] } });
  const field = find(page, node => node.props.value === "custom-west");
  const html = renderToStaticMarkup(field!);
  expect(html).toContain('role="combobox"');
  expect(html).toContain("custom-west");
});

it("keeps hosting checks in the open panel outside any disclosure", () => {
  hooks.render();
  const page = PlatformForm({ panel: true, view: { ...view, id: "hosting", sections: [] }, status: "Domain check pending" });
  const panel = find(page, node => node.props.title === "Storefront addresses");
  const body = panel?.props.children;
  expect(isValidElement<Props>(body) && body.type === "div" && Children.toArray(body.props.children)).toContain("Domain check pending");
});

it("opens the affected event destination when a saved field is ignored", () => {
  hooks.render();
  const serverEvents: SettingsPageView = {
    ...view, id: "server-events", title: "Server events",
    sections: [{ title: "Segment", fields: [{ name: "segment.source", label: "Source", input: "text" }] }],
    ignored: { "segment.source": "invalid" },
  };
  const panel = PlatformForm({ view: serverEvents, panel: true });
  const markup = renderToStaticMarkup(find(panel, node => node.type === "section")!);
  expect(markup).toContain("Not in use: invalid");
  expect(markup).toContain('aria-expanded="true"');
  expect(markup).not.toContain('<div hidden=""><fieldset');
});
