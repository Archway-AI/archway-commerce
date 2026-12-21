-- 0720 (MQ7F4, Fable N1 / Opus F2; lessons 21, 35, 42): a notification template's ops notice (db/0708) said why the shop's template was not sent in
-- words that quoted the rendered mail: the customer's email, address or signed status link, kept after the customer's erasure. The code now stores a
-- code and a fixed sentence (src/notifications/service.ts noticeMessage); this rewrites the notices written before in the same form. The old text
-- cannot be split into a safe part, so all of it goes. Replay-safe: a notice already in the new form ("CODE: ...") is left as it is.
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE base.cm__notification_ops_notices
SET error_message = CASE
  WHEN error_message LIKE 'The template would make the mail load from another host%'
    THEN 'OUTSIDE_HOST: The template would make the mail load from, or send its reader to, another host, or holds markup that cannot be read safely; the default template was sent.'
  ELSE 'RENDER_ERROR: The template failed while rendering; the default template was sent.'
END
WHERE error_message !~ '^(OUTSIDE_HOST|SYNTAX_ERROR|LIMIT_EXCEEDED|SANDBOX_VIOLATION|RENDER_ERROR): ';

COMMIT;
