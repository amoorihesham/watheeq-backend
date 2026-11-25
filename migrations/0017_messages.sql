-- The conversation on a request (FR-5.4, FR-5.5, FR-5.8): thread messages, internal notes, and the
-- question and answer kinds of the pause feature. All four kinds exist now so a later phase only
-- writes rows; the contract limits what can be posted today, not what the table can hold.
--
-- Every link is a composite key starting with tenant_id, so a message can never point at another
-- tenant's request, author, or answered message. The links that stay inside one request also carry
-- request_id, so an answer cannot name a question from a different request.
CREATE TYPE message_kind AS ENUM ('thread', 'internal_note', 'question', 'answer');

CREATE TABLE messages (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL DEFAULT uuidv7(),
  request_id uuid NOT NULL,
  author_id uuid NOT NULL,
  kind message_kind NOT NULL,
  -- Null only when the author was erased (FR-8.13); the contract limit is 10000 characters.
  body text CHECK (body IS NULL OR (btrim(body, E' \t\r\n') <> '' AND length(body) <= 10000)),
  answers_message_id uuid,
  -- Set on the internal note that holds a send-back reason (Q3.2): the stage left and the stage returned to.
  send_back_from_stage_key text CHECK (send_back_from_stage_key <> ''),
  send_back_to_stage_key text CHECK (send_back_to_stage_key <> ''),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  -- The target of the composite keys below that must stay inside one request.
  UNIQUE (tenant_id, request_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES requests (tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id, answers_message_id) REFERENCES messages (tenant_id, request_id, id),
  -- Only an answer names the message it answers, and an answer always does.
  CONSTRAINT messages_answers_only_for_answer CHECK ((kind = 'answer') = (answers_message_id IS NOT NULL)),
  -- A send-back note names both stages or neither, and only an internal note can be one.
  CONSTRAINT messages_send_back_pair CHECK ((send_back_from_stage_key IS NULL) = (send_back_to_stage_key IS NULL)),
  CONSTRAINT messages_send_back_is_internal_note CHECK (send_back_from_stage_key IS NULL OR kind = 'internal_note')
);

-- Serves the thread read: one request's messages, oldest first, with the id as the tie-break.
CREATE INDEX messages_tenant_id_request_id_created_at ON messages (tenant_id, request_id, created_at, id);

-- A file now belongs to a message of its own request. The key includes request_id, so the file's
-- request must be the message's request; the check makes request_id present whenever message_id is,
-- since a composite key with a null column is not checked.
ALTER TABLE attachments
  ADD COLUMN message_id uuid,
  ADD CONSTRAINT attachments_message_has_request CHECK (message_id IS NULL OR request_id IS NOT NULL),
  ADD FOREIGN KEY (tenant_id, request_id, message_id) REFERENCES messages (tenant_id, request_id, id);
CREATE INDEX attachments_tenant_id_message_id ON attachments (tenant_id, message_id) WHERE message_id IS NOT NULL;

-- Serves the history read: one request's events in time order.
CREATE INDEX audit_events_tenant_id_target_id_at ON audit_events (tenant_id, target_id, at, id);
