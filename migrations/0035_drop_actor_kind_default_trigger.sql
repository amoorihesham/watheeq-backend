-- recordAuditEvent now sets audit_events.actor_kind itself, so the interim trigger from 0034 that
-- turned 'system' with an actor into 'user' goes. From here an insert that names an actor and says
-- 'system' (or leaves the default) is refused by audit_events_actor_kind_matches_actor.
DROP TRIGGER audit_events_default_actor_kind ON audit_events;
DROP FUNCTION default_audit_actor_kind();
