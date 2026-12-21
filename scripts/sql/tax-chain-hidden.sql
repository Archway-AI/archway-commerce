SELECT string_agg(x.t, ', ' ORDER BY x.i) AS hidden
    FROM unnest(ARRAY['base.cm__orders', 'base.cm__order_lines', 'base.cm__order_edits', 'base.cm__checkouts', 'base.cm__provider_events',
      'base.cm__subscription_billing_attempts', 'base.cm__refunds', 'base.cm__payment_transactions', 'base.cm__gov_requests'])
      WITH ORDINALITY AS x(t, i)
    WHERE CASE WHEN to_regclass(x.t) IS NULL THEN false ELSE row_security_active(to_regclass(x.t)) END
