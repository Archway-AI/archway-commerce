ALTER TABLE base.cm__products
  DROP CONSTRAINT cm__products_status_check,
  ADD CONSTRAINT cm__products_status_check CHECK (status IN ('active', 'draft', 'archived', 'unlisted'));
