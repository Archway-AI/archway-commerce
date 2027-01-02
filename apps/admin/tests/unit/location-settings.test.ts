import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocationActions } from "../../src/app/(admin)/settings/locations/location-detail.tsx";
import { locationChanges, locationValues } from "../../src/app/(admin)/settings/locations/location-values.ts";
import { DocShim } from "./dom-shim.ts";

type Press = { disabled?: boolean; onClick?: () => void };
type Choice = { value: string; children: ReactElement<{ value: string; children: string }>[]; onChange: (event: { target: { value: string } }) => void };
const state = vi.hoisted(() => ({ run: vi.fn(), open: null as unknown, deactivate: null as unknown, select: null as unknown }));
vi.mock("../../src/components/use-settings-write.ts", () => ({
  useSettingsWrite: () => ({ run: state.run, busy: false, notice: null }),
}));
vi.mock("../../src/components/ui/dialog.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return { Dialog: contents, DialogContent: contents, DialogHeader: contents, DialogTitle: contents, DialogFooter: contents };
});
vi.mock("../../src/components/ui/dropdown-menu.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  // "Deactivate location" is the destructive item. Selecting it opens the dialog.
  const DropdownMenuItem = (props: { destructive?: boolean; onSelect?: () => void }) => {
    if (props.destructive) state.open = props.onSelect;
    return null;
  };
  return { DropdownMenu: contents, DropdownMenuContent: contents, DropdownMenuTrigger: contents, DropdownMenuItem };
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

  const annex = { id: "annex", name: "Annex" };
  const lost = "The location chosen before became unavailable.";
  const open = async () => act(async () => (state.open as () => void)());
  const names = () => select().children.map((option) => option.props.children);
  // The name a person reads in the closed select. With no matching option, React selects the first one.
  const shown = () => (select().children.find((option) => option.props.value === select().value) ?? select().children[0]!).props.children;
  const expectNoChoice = async () => {
    expect(shown()).toBe("Select a location");
    expect(text()).toContain(lost);
    expect(button().disabled).toBe(true);
    await press();
    expect(sent()).toEqual([]);
  };

  it("picks no other location when the chosen one leaves the list, also if it comes back", async () => {
    await show([warehouse, depot]);
    await open();
    await choose("depot");
    expect(shown()).toBe("Depot");
    await show([warehouse]);
    await expectNoChoice();
    await show([warehouse, depot]);
    await expectNoChoice();
  });

  it("sends the location the person picks after the chosen one left", async () => {
    await show([warehouse, depot]);
    await open();
    await choose("depot");
    await show([annex, warehouse]);
    expect(names()).toEqual(["Select a location", "Annex", "Warehouse"]);
    await expectNoChoice();
    await choose("warehouse");
    expect(shown()).toBe("Warehouse");
    expect(names()).toEqual(["Annex", "Warehouse"]);
    expect(text()).not.toContain(lost);
    await press();
    expect(sent()).toEqual([to("warehouse")]);
  });

  it("does not replace a preselected location that the open dialog showed", async () => {
    await show([warehouse, depot]);
    await open();
    expect(shown()).toBe("Warehouse");
    await show([depot]);
    await expectNoChoice();
  });

  it("picks no other location when a later good list lacks the chosen one after a failed or empty read", async () => {
    await show([warehouse, depot]);
    await open();
    await choose("depot");
    await show([], true);
    expect(text()).toContain("Could not load transfer destinations.");
    expect(text()).not.toContain(lost);
    await show([warehouse]);
    await expectNoChoice();
    await show([]);
    expect(text()).toContain("Activate another location first.");
    await show([annex]);
    await expectNoChoice();
  });

  it("keeps the chosen location when the list is re-ordered and gets a new first one", async () => {
    await show([warehouse, depot]);
    await open();
    await choose("depot");
    await show([annex, depot, warehouse]);
    expect(shown()).toBe("Depot");
    await press();
    expect(sent()).toEqual([to("depot")]);
  });

  it("keeps the location it showed after a failed first read, when a later list starts with another", async () => {
    await show([], true);
    await open();
    await show([warehouse, depot]);
    expect(shown()).toBe("Warehouse");
    await show([annex, warehouse, depot]);
    expect(shown()).toBe("Warehouse");
    await press();
    expect(sent()).toEqual([to("warehouse")]);
  });

  it("opens on a listed location without a warning when the list changed before the first open", async () => {
    await show([warehouse, depot]);
    await show([annex, depot]);
    await open();
    expect(shown()).toBe("Annex");
    expect(text()).not.toContain(lost);
    await press();
    expect(sent()).toEqual([to("annex")]);
  });
});
