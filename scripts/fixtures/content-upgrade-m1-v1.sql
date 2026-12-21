-- Captured from m1/v1 a0384c4a createBlog, createArticle and createPage in one transaction.
-- The replay supplies the shop and translates all three timestamps by the same interval.
BEGIN;
CREATE FUNCTION pg_temp.fixture_time(offset_from_start interval) RETURNS timestamptz
LANGUAGE sql STABLE AS $$ SELECT date_trunc('milliseconds', now()) - interval '1 minute' + offset_from_start $$;
INSERT INTO base.cm__blogs (org_id, id, legacy_id, handle, title, created_at, updated_at, published_at) VALUES
  (current_setting('test.fixture_org')::uuid, '01a25be9-aa49-7b9c-933c-1dfe89dab55a', '1000000000000000', 'live-blog', 'live blog', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.051')),
  (current_setting('test.fixture_org')::uuid, '01a25be9-abfc-7360-a0d9-0cbd71322218', '1000000000000003', 'scheduled-blog', 'scheduled blog', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('01:00:00.05'));
INSERT INTO base.cm__articles (org_id, id, legacy_id, handle, title, blog_id, created_at, updated_at, published_at) VALUES
  (current_setting('test.fixture_org')::uuid, '01a25be9-ab3e-7bbe-8fe4-8f85e4f31dd6', '1000000000000001', 'live-article', 'live article', '01a25be9-aa49-7b9c-933c-1dfe89dab55a', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.289')),
  (current_setting('test.fixture_org')::uuid, '01a25be9-ac33-7812-82d1-fbcc022e8914', '1000000000000004', 'scheduled-article', 'scheduled article', '01a25be9-abfc-7360-a0d9-0cbd71322218', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('01:00:00.05'));
INSERT INTO base.cm__pages (org_id, id, legacy_id, handle, title, created_at, updated_at, published_at) VALUES
  (current_setting('test.fixture_org')::uuid, '01a25be9-ab93-73cb-b699-c940f67a37bd', '1000000000000002', 'live-page', 'live page', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.4')),
  (current_setting('test.fixture_org')::uuid, '01a25be9-ac58-7a68-81df-0c7e7aaf3d15', '1000000000000005', 'scheduled-page', 'scheduled page', pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('00:00:00.000023'), pg_temp.fixture_time('01:00:00.05'));
COMMIT;
