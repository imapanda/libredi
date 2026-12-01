-- The environments a token may act in (#361): an API token is for test, for production, or both.
-- A new token is for test only unless it is given more. The bootstrap token of .env, which the api
-- registers at each start, is for both, and so are the tokens made before this rule.

SET LOCAL ROLE libredi_owner;

ALTER TABLE api.tokens
  ADD COLUMN environments text[] NOT NULL DEFAULT '{test}'
    CHECK (cardinality(environments) > 0 AND environments <@ ARRAY['test', 'production']);

UPDATE api.tokens SET environments = '{test,production}';
