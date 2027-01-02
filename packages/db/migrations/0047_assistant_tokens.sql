-- A token made for an AI assistant (ADR 8): the api lets it do what the tools of the MCP server do,
-- whatever program calls with it, and refuses what is left to a person. The tokens made before this
-- rule are not: each keeps what it may do.

SET LOCAL ROLE libredi_owner;

-- Set when the token is created, and never changed: libredi_api may update revoked_at only (0009).
ALTER TABLE api.tokens ADD COLUMN assistant boolean NOT NULL DEFAULT false;
