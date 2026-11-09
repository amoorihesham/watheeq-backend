-- Attachments (FR-2.6): a file uploaded by a user, stored in object storage under a random key.
--
-- An upload exists before it belongs to anything; T18 adds the link to a request or message.
-- storage_key is random and says nothing about the file or the person, so a leaked key reveals
-- nothing and two tenants can never collide. The key is unique, so one object belongs to one row.
-- The size is an int because the cap is 25 MB; the check repeats the cap so a code bug cannot
-- store a larger file.
CREATE TABLE attachments (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  uploaded_by uuid NOT NULL,
  filename text NOT NULL CHECK (filename <> '' AND length(filename) <= 255),
  content_type text NOT NULL CHECK (content_type <> ''),
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 26214400),
  storage_key text NOT NULL UNIQUE,
  uploaded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, uploaded_by) REFERENCES users (tenant_id, id)
);

-- Serves "this user's unlinked uploads" (submitting a request) and the 24-hour cleanup.
CREATE INDEX attachments_tenant_id_uploaded_by ON attachments (tenant_id, uploaded_by);
