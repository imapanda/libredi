-- The api's role keeps the rights its code uses, and no other (ADR 10, section 5). What it writes:
--
-- - A message is recorded once. The worker reads its file, its flow and its partner at each step,
--   so they do not change.
-- - The interchanges, the documents and the files of a message are the worker's, through its
--   functions; the reference of an interchange is the key of its duplicates (0031).
-- - The counters of references are read only: api.allocate_reference creates one at its first
--   number, and an operator who sets a prefix or a width does it as the owner
--   (docs/disaster-recovery.md).
-- - The identifiers of a partner and the mappings of a flow are replaced whole: removed, then added.
-- - A partner and a mapping keep their id, their environment and their date of creation.
-- - An entry of the audit log gets its id and its time from the database. Its author is a user, a
--   token or an MCP client: the entries of the services come from the triggers and the functions of
--   the schema, which run as its owner.

SET LOCAL ROLE libredi_owner;

-- lint: allow contract-step: no release of the api changes the file, the flow or the partner of a
-- message it recorded
REVOKE UPDATE (partner_id, flow_id, file_sha256, file_name) ON api.messages FROM libredi_api;
-- lint: allow contract-step: no release of the api writes them: the worker's functions do, as the owner
REVOKE INSERT ON api.interchanges, api.documents, api.message_files FROM libredi_api;
-- lint: allow contract-step: the same
REVOKE UPDATE (canonical_sha256) ON api.documents FROM libredi_api;
-- lint: allow contract-step: the same, with api.allocate_reference
REVOKE INSERT, UPDATE (prefix, width) ON api.reference_counters FROM libredi_api;
-- lint: allow contract-step: 1.0.0-rc.1 replaces the first two whole, and changes of the others only
-- the columns granted in the next two statements
REVOKE UPDATE ON api.partner_identifiers, api.flow_mappings, api.partners, api.mappings FROM libredi_api;
GRANT UPDATE (name, active, updated_at) ON api.partners TO libredi_api;
GRANT UPDATE (name) ON api.mappings TO libredi_api;
-- lint: allow contract-step: granted again in the next two statements, on the columns that
-- 1.0.0-rc.1 gives
REVOKE INSERT ON api.archive_objects, api.audit_log FROM libredi_api;
GRANT INSERT (sha256, size) ON api.archive_objects TO libredi_api;
GRANT INSERT (environment_id, actor_kind, actor, action, entity_type, entity_id, details)
  ON api.audit_log TO libredi_api;

-- The owner is not bound by the policies of its own table: what the schema records is not theirs.
ALTER TABLE api.audit_log ENABLE ROW LEVEL SECURITY;
-- lint: allow unchecked-sql: the api reads every entry, as before
CREATE POLICY audit_log_read ON api.audit_log FOR SELECT TO libredi_api USING (true);
-- lint: allow unchecked-sql: the api adds any entry but one in the name of a service, which it never did
CREATE POLICY audit_log_add ON api.audit_log FOR INSERT TO libredi_api
  WITH CHECK (actor_kind <> 'service');
-- api.replay_message records the author its caller gives: no service asks for a replay. NOT VALID:
-- the entries there are not read again, which would hold the table.
ALTER TABLE api.audit_log ADD CONSTRAINT audit_log_replay_author
  CHECK (action <> 'message.replay' OR actor_kind <> 'service') NOT VALID;
