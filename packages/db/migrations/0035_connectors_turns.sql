-- When each endpoint the connectors look at again and again (a partner's server or mailbox, a
-- folder, the sweep of the SFTP gateway) is due next, for every replica of the connectors: an
-- endpoint polled every five minutes is polled every five minutes, whatever the number of
-- replicas, and a partner's server told to wait (a quota of the intake) is left alone by all.
--
-- The replica that did the last turn comes first at the next (next_at), so that it stays with an
-- endpoint while it lives; the others may take it from open_at, a moment later. Who works now is
-- not here: it is an advisory lock (services/connectors/internal/lease), which PostgreSQL frees with
-- the session of a replica that dies.
--
-- One row for each endpoint ever polled, updated at each turn: no index but the key, and half the
-- page free, so that the updates stay on it (HOT). Only the connectors use it, through the default
-- privileges of their schema (0001).

SET LOCAL ROLE libredi_owner;

CREATE TABLE connectors.turns (
  -- The lease: its kind, the environment, and the name (or the folder, or the address of the
  -- gateway), or a hash when it is long.
  key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 500),
  replica text NOT NULL,
  ran_at timestamptz NOT NULL,
  next_at timestamptz NOT NULL,
  open_at timestamptz NOT NULL,
  CHECK (open_at >= next_at)
) WITH (fillfactor = 50);
