ALTER TABLE base.cm__blogs ADD COLUMN IF NOT EXISTS published_at timestamptz DEFAULT now();
ALTER TABLE base.cm__pages ADD COLUMN IF NOT EXISTS template_suffix text;

-- A bearer grants fifteen minutes of read access to a single editorial document.
CREATE TABLE IF NOT EXISTS base.cm__content_previews (
  org_id uuid NOT NULL,
  token_sha256 text NOT NULL,
  page_id uuid,
  article_id uuid,
  blog_id uuid,
  section_id uuid,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, token_sha256),
  CHECK (num_nonnulls(page_id, article_id, blog_id, section_id) = 1),
  FOREIGN KEY (org_id, page_id) REFERENCES base.cm__pages(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, article_id) REFERENCES base.cm__articles(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, blog_id) REFERENCES base.cm__blogs(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, section_id) REFERENCES base.cm__metaobjects(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__content_previews_org_id_expires_at_idx ON base.cm__content_previews (org_id, expires_at);
