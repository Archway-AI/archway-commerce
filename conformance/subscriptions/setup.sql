-- Rows the selling-plan fixtures read. `:org` is the shop's org id. Every legacy id is 92000000000xx so teardown.sql removes exactly these rows.
-- One group on the seeded 'beanie' product (every variant 100.00 CAD): weekly at 10 percent off, monthly at 5.00 off.
insert into base.cm__selling_plan_groups (org_id, id, legacy_id, name, option_names) values
  (:org, '00000000-0000-4000-8000-000000009201', 9200000000001, 'Subscribe and save', '{Delivery every}');
insert into base.cm__selling_plans (org_id, id, legacy_id, group_id, position, name, option_values, billing_interval, billing_interval_count, delivery_interval, delivery_interval_count, adjustment_type, adjustment_value) values
  (:org, '00000000-0000-4000-8000-000000009211', 9200000000011, '00000000-0000-4000-8000-000000009201', 0, 'Every week', '{1 week}', 'WEEK', 1, 'WEEK', 1, 'percentage', 10),
  (:org, '00000000-0000-4000-8000-000000009212', 9200000000012, '00000000-0000-4000-8000-000000009201', 1, 'Every month', '{1 month}', 'MONTH', 1, 'MONTH', 1, 'fixed_amount', 500);
insert into base.cm__selling_plan_group_products (org_id, group_id, product_id)
  select :org, '00000000-0000-4000-8000-000000009201', id from base.cm__products where org_id = :org and handle = 'beanie';
