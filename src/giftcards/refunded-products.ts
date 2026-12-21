import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { disableGiftCard } from "./store.ts";

/** Each purchased card belongs to one numbered unit. A partial line refund retires that many units. */
export async function disableRefundedProductCards(tx: Tx, orgId: string, orderId: string, fullyRefunded: boolean) {
  const { rows } = await tx.execute<{ id: string; version: number }>(sql`
    select c.id, c.version
    from base.cm__order_gift_cards p
    join base.cm__gift_cards c on (c.org_id, c.id) = (p.org_id, p.gift_card_id)
    where p.org_id = ${orgId} and p.order_id = ${orderId}
      and c.status = 'active' and c.balance_minor = c.initial_minor
      and (${fullyRefunded} or p.unit_index <= (
        select coalesce(sum(l.quantity), 0) from base.cm__refund_lines l
        join base.cm__refunds r on (r.org_id, r.id) = (l.org_id, l.refund_id)
        where (l.org_id, l.order_id, l.order_line_id) = (p.org_id, p.order_id, p.order_line_id)
          and r.status = 'succeeded'
      ))
    order by c.id for update of c
  `);
  for (const card of rows) await disableGiftCard(tx, orgId, card.id, card.version);
}
