-- Requests (FR-2.6 to FR-2.8, FR-4.3) and the counter their reference numbers come from.
--
-- A request keeps two sets of values: what the requester typed (requested_*, never changed) and
-- what legal confirmed at triage (confirmed_*, equal to the requested ones until then; FR-4.3).
-- The service type is the one exception: service_type is the confirmed type, because it is part
-- of the stage pointer (service_type, definition_version, stage_key) of ADR 0004, and keeping a
-- second copy of it would let the two drift apart.
-- notice_minutes is the notice duration copied from the SLA policy at submit (FR-1.5), so a
-- later policy change never moves this request's deadline.

CREATE TYPE request_state AS ENUM ('waiting_triage', 'open', 'closed', 'rejected');
CREATE TYPE request_channel AS ENUM ('email', 'whatsapp', 'call', 'internal_correspondence');

-- One row per tenant per year: the last number handed out. Allocation locks the row with
-- SELECT ... FOR UPDATE (see allocateReference), so two submissions never read the same number.
-- A SEQUENCE could not do this: it is one counter for the whole database, not one per tenant per
-- year, and it does not roll back, so a failed submission would leave a gap in the numbers.
CREATE TABLE request_counters (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  year integer NOT NULL CHECK (year BETWEEN 2000 AND 9999),
  last_number integer NOT NULL CHECK (last_number >= 0),
  PRIMARY KEY (tenant_id, year)
);

CREATE TABLE requests (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  -- The Riyadh year and the number within it; reference is YYYY-NNNN with at least 4 digits, and
  -- grows past 9999 without changing format. Generated, so it can never disagree with its parts.
  reference_year integer NOT NULL CHECK (reference_year BETWEEN 2000 AND 9999),
  reference_number integer NOT NULL CHECK (reference_number > 0),
  -- lpad alone would cut 10000 to 1000, so numbers of 5 digits or more are written as they are.
  reference text GENERATED ALWAYS AS (
    reference_year::text || '-'
    || CASE WHEN reference_number < 10000 THEN lpad(reference_number::text, 4, '0') ELSE reference_number::text END
  ) STORED,
  requester_id uuid NOT NULL,
  -- Null until a handler accepts (phase 2).
  handler_id uuid,
  -- Set when legal logged the request for the requester (FR-3.x); both or neither.
  logged_by uuid,
  channel request_channel,
  state request_state NOT NULL,
  service_type service_type NOT NULL,
  definition_version integer NOT NULL CHECK (definition_version > 0),
  stage_key text NOT NULL CHECK (stage_key <> ''),
  notice_minutes integer NOT NULL CHECK (notice_minutes > 0),
  requested_service_type service_type NOT NULL,
  requested_priority priority NOT NULL,
  requested_urgent_reason text,
  requested_subject text NOT NULL CHECK (requested_subject <> '' AND length(requested_subject) <= 200),
  requested_description text NOT NULL CHECK (requested_description <> '' AND length(requested_description) <= 10000),
  confirmed_priority priority NOT NULL,
  confirmed_urgent_reason text,
  confirmed_subject text NOT NULL CHECK (confirmed_subject <> '' AND length(confirmed_subject) <= 200),
  confirmed_description text NOT NULL CHECK (confirmed_description <> '' AND length(confirmed_description) <= 10000),
  submitted_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reference_year, reference_number),
  FOREIGN KEY (tenant_id, requester_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, handler_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, logged_by) REFERENCES users (tenant_id, id),
  CHECK ((logged_by IS NULL) = (channel IS NULL)),
  -- An urgent request carries a reason (FR-2.7); a normal one carries none.
  CHECK ((requested_priority = 'urgent') = (requested_urgent_reason IS NOT NULL AND requested_urgent_reason <> '')),
  CHECK ((confirmed_priority = 'urgent') = (confirmed_urgent_reason IS NOT NULL AND confirmed_urgent_reason <> ''))
);

-- Serves the requester's own list and the visibility builder's first filter.
CREATE INDEX requests_tenant_id_requester_id ON requests (tenant_id, requester_id);
CREATE INDEX requests_tenant_id_handler_id ON requests (tenant_id, handler_id) WHERE handler_id IS NOT NULL;

-- An upload now links to a request in the same tenant (composite key); null until submitted.
ALTER TABLE attachments
  ADD COLUMN request_id uuid,
  ADD FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id);
CREATE INDEX attachments_tenant_id_request_id ON attachments (tenant_id, request_id) WHERE request_id IS NOT NULL;
