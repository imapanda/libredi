-- A replay claims the interchanges of its file when no message of that file holds them.
--
-- An original claims the interchanges of its file once it has passed its checks (0031), and 0008 left
-- its replays out of that: they process again, on purpose, what it holds. But a file refused before
-- its claim holds nothing, so that the partner can send it again, corrected. Its replay held nothing
-- either, and the corrected copy was processed beside it: the same order twice for the ERP.
--
-- Now a replay is marked as one only when another message of its file holds an interchange, or when
-- it repeats a duplicate (somebody found its orders to be new). Otherwise it claims as an original
-- does, and it is a duplicate of the copy that came first. A replay whose original retention removed
-- has no other message to hold them: it claims too.
--
-- The worker locks the first message of the file before it reads a replay (api.worker_earlier_readings,
-- 0037), so the second of two replays read at the same moment sees what the first claimed.

SET LOCAL ROLE libredi_owner;

CREATE OR REPLACE FUNCTION api.mark_replayed_interchange() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Decided when the interchange is recorded: a later replay of the same file changes nothing.
  IF TG_OP = 'UPDATE' THEN
    NEW.replay := OLD.replay;
    RETURN NEW;
  END IF;
  NEW.replay := EXISTS (
    SELECT FROM api.messages m
    WHERE m.id = NEW.message_id AND m.direction = 'inbound' AND m.replay_of IS NOT NULL
  ) AND EXISTS (
    WITH RECURSIVE repeated AS (
      SELECT m.id, m.replay_of, m.duplicate_of FROM api.messages m WHERE m.id = NEW.message_id
      UNION
      SELECT m.id, m.replay_of, m.duplicate_of
      FROM repeated r JOIN api.messages m ON m.id = r.replay_of
    ), family AS (
      SELECT r.id FROM repeated r WHERE r.replay_of IS NULL
      UNION
      SELECT m.id FROM family f JOIN api.messages m ON m.replay_of = f.id
    )
    SELECT FROM repeated r WHERE r.duplicate_of IS NOT NULL
    UNION ALL
    SELECT FROM family f JOIN api.interchanges i ON i.message_id = f.id
    WHERE f.id <> NEW.message_id
  );
  RETURN NEW;
END
$$;
