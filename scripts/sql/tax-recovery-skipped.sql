-- The orders db/0727 should have marked and did not: a line its first two steps take (a placed line of an order taxed on its merchandise with no
-- placed line carrying tax, or no calculation; a line an edit with tax added), still with no state, on an order placed (or an edit made) before
-- the ledger recorded 0727. A role under row-level security that ran 0727 saw none of them (Codex TAXREV8 P1). $1: when 0727 was recorded.
SELECT o.org_id, o.number, count(*) AS lines
  FROM base.cm__order_lines l JOIN base.cm__orders o ON (o.org_id, o.id) = (l.org_id, l.order_id)
  WHERE l.tax_recovery_state IS NULL AND l.tax_minor = 0 AND l.edited_tax_minor IS NULL AND l.tax_reference IS NULL
    AND ((l.added_by_edit_id IS NULL AND o.placed_at < $1 AND o.tax_minor - coalesce(o.shipping_tax_minor, 0) > 0
        AND (o.draft_order_id IS NOT NULL OR EXISTS (SELECT 1 FROM base.cm__checkouts c WHERE (c.org_id, c.id) = (o.org_id, o.checkout_id)
          AND (c.tax_calculation_id IS NULL OR NOT EXISTS (SELECT 1 FROM base.cm__order_lines placed WHERE placed.org_id = l.org_id
            AND placed.order_id = l.order_id AND placed.added_by_edit_id IS NULL AND placed.tax_minor <> 0)))))
      OR EXISTS (SELECT 1 FROM base.cm__order_edits e WHERE (e.org_id, e.id, e.order_id) = (l.org_id, l.added_by_edit_id, l.order_id)
        AND e.created_at < $1 AND (e.tax_difference_minor <> 0 OR e.tax_calculation_id IS NOT NULL)))
  GROUP BY o.org_id, o.number
  ORDER BY o.org_id, o.number
