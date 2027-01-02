-- What a partner sent today, counted as it is recorded (#853).
--
-- The intake asks it twice for each file (its limits, #398): before the file is stored, then in the
-- transaction that records it, under the partner's lock (#480). Counting the messages of the day on
-- the index of 0027 reads them all each time: n files in a day read n x n rows, the last of them
-- while the partner's other files wait. Now a row for each partner has the count and the bytes of
-- its last day, and the intake reads that row. The files of the last minute are still counted on
-- the index: they are as few as the limit per minute lets in.
--
-- A trigger keeps the row, so that it is right whoever records a message: the api, one of the
-- version before during a rolling upgrade, or a person in SQL. The index of 0027 stays.

SET LOCAL ROLE libredi_owner;

-- The trigger and the count below have to see the same messages: whoever records one meanwhile
-- waits, for 5 seconds at most before this migration gives up, and can be run again.
SET LOCAL lock_timeout = '5s';

-- One row for each partner that ever sent a file, updated for each of its files: room in its page
-- for the new version, so that the key is never written again.
CREATE TABLE api.partner_days (
  partner_id bigint PRIMARY KEY,
  environment_id smallint NOT NULL,
  -- The last day (UTC) the partner sent a file, by the time the database recorded it.
  day date NOT NULL,
  -- Its inbound messages of that day, duplicates included, and the bytes of the originals. Not the
  -- replays, which are a person's doing. What retention removes stays counted.
  files bigint NOT NULL CHECK (files > 0),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  FOREIGN KEY (partner_id, environment_id) REFERENCES api.partners (id, environment_id) ON DELETE CASCADE
) WITH (fillfactor = 50);
GRANT SELECT ON api.partner_days TO libredi_api;

CREATE FUNCTION api.count_partner_file() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO api.partner_days AS d (partner_id, environment_id, day, files, bytes)
  VALUES (NEW.partner_id, NEW.environment_id, (NEW.recorded_at AT TIME ZONE 'UTC')::date, 1,
    CASE WHEN NEW.duplicate_of IS NULL THEN
      coalesce((SELECT a.size FROM api.archive_objects a WHERE a.sha256 = NEW.file_sha256), 0)
    ELSE 0 END)
  ON CONFLICT (partner_id) DO UPDATE SET
    day = EXCLUDED.day,
    files = EXCLUDED.files + CASE WHEN d.day = EXCLUDED.day THEN d.files ELSE 0 END,
    bytes = EXCLUDED.bytes + CASE WHEN d.day = EXCLUDED.day THEN d.bytes ELSE 0 END
  -- A message recorded with a time of before (by hand) is not of the day that is counted.
  WHERE d.day <= EXCLUDED.day;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION api.count_partner_file() FROM PUBLIC;
CREATE TRIGGER count_partner_file AFTER INSERT ON api.messages
  FOR EACH ROW WHEN (NEW.direction = 'inbound' AND NEW.partner_id IS NOT NULL
    AND NEW.replay_of IS NULL AND NEW.recorded_at IS NOT NULL)
  EXECUTE FUNCTION api.count_partner_file();

-- What was sent today until now, read on the index of 0027, partner by partner.
INSERT INTO api.partner_days (partner_id, environment_id, day, files, bytes)
SELECT p.id, p.environment_id, (now() AT TIME ZONE 'UTC')::date, sent.files, sent.bytes
FROM api.partners p
CROSS JOIN LATERAL (
  SELECT count(*) AS files,
    coalesce(sum(a.size) FILTER (WHERE m.duplicate_of IS NULL), 0) AS bytes
  FROM api.messages m
  LEFT JOIN api.archive_objects a ON a.sha256 = m.file_sha256
  WHERE m.environment_id = p.environment_id AND m.partner_id = p.id
    AND m.direction = 'inbound' AND m.replay_of IS NULL
    AND m.recorded_at >= date_trunc('day', now(), 'UTC')
) sent
WHERE sent.files > 0;
