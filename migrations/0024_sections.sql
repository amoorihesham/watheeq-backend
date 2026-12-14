-- Sections (phase 8, FR-1.8, FR-1.9): a named group of handlers under one manager.
--
-- Membership lives here, not on `users`, which auth and users own. The primary key of
-- section_members is FR-1.9 in the database: one person, at most one section, as its manager or as
-- a handler. A section with no manager row is a managerless section (the manager lost the role).
-- Deleting a section deletes its members; the request stamp that points at a section arrives in
-- 0025.
CREATE TABLE sections (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  name text NOT NULL CHECK (name = btrim(name) AND name <> ''),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- Two sections called "Commercial" make every picker ambiguous; the comparison ignores case.
CREATE UNIQUE INDEX sections_tenant_name_key ON sections (tenant_id, lower(name));

CREATE TABLE section_members (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  section_id uuid NOT NULL,
  is_manager boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, section_id) REFERENCES sections (tenant_id, id) ON DELETE CASCADE
);

-- One manager per section; the index also serves the lookup of a section's members.
CREATE UNIQUE INDEX section_members_one_manager_key
  ON section_members (tenant_id, section_id) WHERE is_manager;
CREATE INDEX section_members_section_idx ON section_members (tenant_id, section_id);
