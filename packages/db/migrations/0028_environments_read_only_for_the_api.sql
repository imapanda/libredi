-- The environments are the migrate runner's (#441): since #440 it creates them as the database
-- owner (ensureEnvironments), and the api only reads them. Promotion and replay read
-- `is_production`, so a flaw of the api must not be able to create an environment or change one.

SET LOCAL ROLE libredi_owner;

REVOKE INSERT, UPDATE ON api.environments FROM libredi_api;
