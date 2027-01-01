-- What a partner sent, counted on the database's own clock and on an index of its own (#479).
--
-- The api's intake counts the inbound files of a partner since midnight (UTC) and in the last
-- minute, for every file it records (services/api, PgMessageRepository.partnerUsage). It counted
-- them by received_at, which a connector gives for the files it archived, on the index
-- (environment_id, received_at): the time was the caller's, and the query read the whole
-- environment's day to keep one partner's.
--
-- recorded_at is when the message was recorded, set by the database: the time of the insert
-- (clock_timestamp(), not the start of its transaction, which may have waited for the partner's
-- lock). It is added without a default first, so that the messages already there have none (a
-- default would give them all the time of this migration, and fill every partner's day), then
-- given one for the messages to come. The count reads recorded_at only: on the day of the upgrade,
-- the files recorded before it are not counted.
--
-- As the owner of the schema, as every migration.
SET LOCAL ROLE libredi_owner;

-- ADD COLUMN takes an ACCESS EXCLUSIVE lock on api.messages, kept until the migration commits, and
-- the index below is built under it: the intake waits meanwhile. The changes wait 5 seconds at
-- most for that lock, then the migration fails and can be run again.
SET LOCAL lock_timeout = '5s';
ALTER TABLE api.messages ADD COLUMN recorded_at timestamptz;
ALTER TABLE api.messages ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();

-- The count's index: the inbound originals and duplicates of a partner, not its replays (a
-- person's doing), once they have a time of record. The messages of before this migration have
-- none, so the index starts empty; the count's `recorded_at >= ...` implies the last condition,
-- and the planner takes the index. A plain CREATE INDEX, as the runner applies a migration in a
-- transaction: it reads the whole table under the lock above, and every reader and writer of
-- api.messages waits meanwhile, which the size of the table before 1.0 keeps short.
CREATE INDEX messages_partner_recorded ON api.messages (environment_id, partner_id, recorded_at)
  WHERE direction = 'inbound' AND replay_of IS NULL AND recorded_at IS NOT NULL;
