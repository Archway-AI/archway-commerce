SELECT string_agg(x.t, ', ' ORDER BY x.i) AS hidden
  FROM unnest(ARRAY['base.cm__orders', 'base.cm__order_edits', 'base.cm__refunds', 'base.cm__payment_transactions', 'base.cm__gov_requests'])
    WITH ORDINALITY AS x(t, i)
  WHERE row_security_active(x.t)
