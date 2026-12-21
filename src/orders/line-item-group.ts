import { gid } from "../format.ts";
import type { OrderLineRow } from "./state.ts";

export function orderLineGroupId(line: Pick<OrderLineRow, "id" | "components">): string | null {
  return line.components.length ? gid("LineItemGroup", line.id) : null;
}
