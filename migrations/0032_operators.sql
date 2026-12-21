-- Operator accounts (phase 10, ADR 0014, ADR 0015): the people of Watheeq, who belong to no tenant
-- (FR-O0.1). No table here carries tenant_id, and none references `users`: the two sign-ins never
-- look in each other's table, so one address can be a user and an operator.
CREATE TABLE operators (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  email text NOT NULL CHECK (email = lower(email) AND email <> ''),
  name text NOT NULL CHECK (btrim(name, E' \t\r\n') <> '' AND char_length(name) <= 200),
  role text NOT NULL CHECK (role IN ('owner', 'support', 'billing')),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'deactivated')),
  -- scrypt hash, like users.password_hash; null until the invite is accepted.
  password_hash text,
  -- The authenticator secret, sealed with AES-256-GCM under OPERATOR_SECRET_KEY (Q3); never plain.
  -- Null until linked, and again after an Owner resets the factor (Q4).
  totp_secret text,
  -- The last 30-second step accepted for this operator; a code at or before it is refused (replay).
  totp_last_step bigint,
  created_at timestamptz NOT NULL,
  deactivated_at timestamptz,
  CONSTRAINT operators_email_unique UNIQUE (email),
  -- An invited operator has set nothing yet; an active one has a password.
  CONSTRAINT operators_invited_has_no_credentials CHECK (
    status <> 'invited' OR (password_hash IS NULL AND totp_secret IS NULL)
  ),
  CONSTRAINT operators_active_has_password CHECK (status <> 'active' OR password_hash IS NOT NULL),
  CONSTRAINT operators_step_needs_secret CHECK (totp_last_step IS NULL OR totp_secret IS NOT NULL),
  CONSTRAINT operators_deactivated_at_matches_status CHECK (
    (status = 'deactivated') = (deactivated_at IS NOT NULL)
  )
);

-- The emailed link that enrols a first authenticator (enrol, 7 days) or replaces one after an
-- Owner's reset (relink, 24 hours). The primary key is the operator: one live link at a time.
-- Only the SHA-256 hash of the token is stored, so a database leak holds no working link.
CREATE TABLE operator_links (
  operator_id uuid PRIMARY KEY REFERENCES operators (id),
  purpose text NOT NULL CHECK (purpose IN ('enrol', 'relink')),
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  -- The new secret, sealed like operators.totp_secret, held between start and finish of enrolment.
  pending_secret text,
  created_at timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);

-- Operator sessions (ADR 0015): the cookie holds a random 32-byte ID and only its hash is stored,
-- as for tenant sessions (ADR 0007). Expiry is derived: 15 minutes idle, 8 hours total.
CREATE TABLE operator_sessions (
  id_hash bytea PRIMARY KEY CHECK (length(id_hash) = 32),
  operator_id uuid NOT NULL REFERENCES operators (id),
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  CHECK (last_seen_at >= created_at)
);

-- Serves "end all of this operator's sessions" (deactivation, factor reset).
CREATE INDEX operator_sessions_by_operator ON operator_sessions (operator_id);

-- Failed operator sign-ins, counted like login_failures (5 per email and 30 per IP in 15 minutes)
-- but in their own table so a tenant user's failures never lock an operator out, or the reverse.
CREATE TABLE operator_login_failures (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  email text NOT NULL CHECK (email = lower(email)),
  ip text NOT NULL,
  failed_at timestamptz NOT NULL
);

CREATE INDEX operator_login_failures_by_email ON operator_login_failures (email, failed_at);
CREATE INDEX operator_login_failures_by_ip ON operator_login_failures (ip, failed_at);
