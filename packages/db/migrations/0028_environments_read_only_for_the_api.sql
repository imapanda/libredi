-- The environments are the migrate runner's (#441): since #440 it creates them as the database
-- owner (ensureEnvironments), and the api only reads them. Promotion and replay read
-- `is_production`, so a flaw of the api must not be able to create an environment or change one.
-- 0022 already took UPDATE back; this takes INSERT, the last write 0002 gave. UPDATE is named
-- again so that this file alone says the table is read-only for the api: a REVOKE of a privilege
-- already gone does nothing.

SET LOCAL ROLE libredi_owner;

REVOKE INSERT, UPDATE ON api.environments FROM libredi_api;
