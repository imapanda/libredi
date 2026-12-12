-- The files a source endpoint of the connectors fails to take (#275): the failures in a row of
-- each version of a file, shared by the replicas and kept across restarts, and the files set
-- aside. A file is known by its endpoint (its name in its environment), its name, its size and
-- its modification time: a file that changes is a new one. A row goes once the file is taken;
-- a quarantined file stays until a person releases it (released_at) and it is taken. The
-- connectors prune the rest: failures after 30 days without a new one, files set aside after
-- 90 days, and the oldest rows of an endpoint beyond 10,000.
--
-- Only the connectors write it, through the default privileges of their schema (0001), which
-- apply to the tables libredi_owner creates.

SET LOCAL ROLE libredi_owner;

CREATE TABLE connectors.file_failures (
  endpoint text NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 300),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 1024),
  size bigint NOT NULL CHECK (size >= 0),
  modified_at timestamptz NOT NULL,
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_code text NOT NULL CHECK (last_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  first_failed_at timestamptz NOT NULL DEFAULT now(),
  last_failed_at timestamptz NOT NULL DEFAULT now(),
  -- Set aside: where the source put it (a quarantine or error folder), empty when left in place.
  quarantined_at timestamptz,
  quarantined_to text CHECK (length(quarantined_to) <= 2048),
  released_at timestamptz,
  PRIMARY KEY (endpoint, name, size, modified_at)
);

-- The quarantined files, newest first, for a person to see.
CREATE INDEX file_failures_quarantined ON connectors.file_failures (quarantined_at DESC)
  WHERE quarantined_at IS NOT NULL AND released_at IS NULL;
