-- Merchant-editable notification templates, version history and render fallback ops notices (lane NTF, sprint A6).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__notification_templates (
  org_id     uuid        NOT NULL REFERENCES base.cm__shops(org_id) ON DELETE CASCADE,
  handle     text        NOT NULL,
  enabled    boolean     NOT NULL DEFAULT true,
  subject    text,
  body       text,
  version    integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, handle)
);

CREATE TABLE IF NOT EXISTS base.cm__notification_template_versions (
  org_id     uuid        NOT NULL REFERENCES base.cm__shops(org_id) ON DELETE CASCADE,
  id         uuid        NOT NULL,
  handle     text        NOT NULL,
  version    integer     NOT NULL CHECK (version >= 1),
  action     text        NOT NULL CHECK (action IN ('update', 'revert')),
  enabled    boolean     NOT NULL,
  subject    text,
  body       text,
  changed_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, handle, version)
);

CREATE INDEX IF NOT EXISTS cm__notification_template_versions_handle_idx
  ON base.cm__notification_template_versions (org_id, handle, version DESC);

CREATE TABLE IF NOT EXISTS base.cm__notification_ops_notices (
  org_id        uuid        NOT NULL REFERENCES base.cm__shops(org_id) ON DELETE CASCADE,
  id            uuid        NOT NULL,
  handle        text        NOT NULL,
  outbox_id     uuid,
  error_message text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS cm__notification_ops_notices_handle_idx
  ON base.cm__notification_ops_notices (org_id, handle, created_at DESC);

COMMIT;
