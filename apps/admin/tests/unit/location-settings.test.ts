import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocationActions } from "../../src/app/(admin)/settings/locations/location-detail.tsx";
import { locationChanges, locationValues } from "../../src/app/(admin)/settings/locations/location-values.ts";
import { DocShim } from "./dom-shim.ts";

type Press = { disabled?: boolean; onClick?: () => void };
type Choice = { value: string; onChange: (event: { target: { value: string } }) => void };
const state = vi.hoisted(() => ({ run: vi.fn(), deactivate: null as unknown, select: null as unknown }));
vi.mock("../../src/components/use-settings-write.ts", () => ({
  useSettingsWrite: () => ({ run: state.run, busy: false, notice: null }),
}));
vi.mock("../../src/components/ui/dialog.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return { Dialog: contents, DialogContent: contents, DialogHeader: contents, DialogTitle: contents, DialogFooter: contents };
});
vi.mock("../../src/components/ui/dropdown-menu.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return { DropdownMenu: contents, DropdownMenuContent: contents, DropdownMenuTrigger: contents, DropdownMenuItem: () => null };
});
vi.mock("../../src/components/ui/button.tsx", () => ({
  Button: (props: Press & { "data-archway-action"?: string }) => {
    if (props["data-archway-action"] === "cm.location.deactivate") state.deactivate = props;
    return null;
  },
}));
vi.mock("../../src/components/ui/native-select.tsx", () => ({
  NativeSelect: (props: Choice) => {
    state.select = props;
    return null;
  },
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({}) }));

it("builds LocationAddInput with a country and optional fulfillment", () => {
  const values = locationValues();
  values.name = "Pier";
  values.address.countryCode = "CA";
  values.fulfillsOnlineOrders = false;
  expect(locationChanges(values)).toEqual({ name: "Pier", address: { countryCode: "CA" }, fulfillsOnlineOrders: false });
});

it("sends only edited fields and keeps private address details out of the form", () => {
  const original = locationValues({
    name: "Pier", address: { city: "Victoria", countryCode: "CA", phone: "private" }, fulfillsOnlineOrders: true,
  });
  expect(original.address).not.toHaveProperty("phone");
  expect(locationChanges(original, original)).toEqual({});
  const updated = { ...original, address: { ...original.address, city: "" } };
  expect(locationChanges(updated, original)).toEqual({ address: { city: null } });
});

describe("Deactivate location and its transfer destinations", () => {
  const warehouse = { id: "warehouse", name: "Warehouse" };
  const depot = { id: "depot", name: "Depot" };
  const stocked = { id: "loc", name: "Store", active: true, isDefault: false, stock: { onHand: 3 } };
  const to = (id: string) => ["/locations/loc/deactivate", { destinationLocationId: id }];
  let root: ReturnType<typeof createRoot>;
  let text: () => string;

  beforeEach(() => {
    state.run.mockReset();
    const doc = new DocShim();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {} });
    root = createRoot(container as unknown as Element);
    text = () => container.textContent;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  // Rendering again on the same root is what a page refresh does to the mounted actions.
  const show = async (targets: typeof warehouse[], targetsUnavailable = false, location = stocked) =>
    act(async () => root.render(createElement(LocationActions, { location, targets, targetsUnavailable })));
  const button = () => state.deactivate as Press;
  const select = () => state.select as Choice;
  // A browser gives a disabled button no click.
  const press = async () => act(async () => { if (!button().disabled) button().onClick!(); });
  const choose = async (id: string) => act(async () => select().onChange({ target: { value: id } }));
  const sent = () => state.run.mock.calls.map(([path, options]) => [path, options.body]);

  it("sends nothing after a failed destinations read, and works again after a good one", async () => {
    await show([warehouse, depot]);
    await choose("depot");
    await show([], true);
    expect(text()).toContain("Could not load transfer destinations.");
    await press();
    expect(sent()).toEqual([]);
    expect(button().disabled).toBe(true);
    await show([warehouse, depot]);
    expect(select().value).toBe("depot");
    await press();
    expect(sent()).toEqual([to("depot")]);
  });

  it("does not send an earlier destination that the list no longer has", async () => {
    await show([warehouse]);
    await show([depot]);
    await press();
    expect(sent()).toEqual([to("depot")]);
    expect(select().value).toBe("depot");
  });

  it("can use destinations that load after a failed first read", async () => {
    await show([], true);
    await show([warehouse]);
    await press();
    expect(sent()).toEqual([to("warehouse")]);
  });

  it("sends the chosen destination after a good read, and none for a location without stock", async () => {
    await show([warehouse, depot]);
    await press();
    await choose("depot");
    await press();
    await show([], true, { ...stocked, stock: { onHand: 0 } });
    await press();
    expect(sent()).toEqual([to("warehouse"), to("depot"), ["/locations/loc/deactivate", {}]]);
  });
});
