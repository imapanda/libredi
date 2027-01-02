-- Title: production flows that would send their partner other files than today
--
-- Version 1.0.0-rc.1 marked an interchange as a test (UNB 0035) when the envelope of its flow said
-- so, in production too, and ignored `fileNames: per-message` in a flow that sends files. From
-- #604 and #608 on, production marks nothing, and `per-message` adds the id of the message to the
-- name. So a flow still on trial would send real orders after the upgrade, and a partner that reads
-- names would find others. Run before the upgrade, on the database of the version you upgrade from
-- (scripts/check-upgrade.sh): each row is a flow to decide on first. It reads only.
--
-- Columns: environment | partner | flow | what changes | setting.
SELECT e.key, p.name, f.name, changed.what, changed.setting
FROM api.flows f
JOIN api.partners p ON p.id = f.partner_id
JOIN api.environments e ON e.id = f.environment_id
CROSS JOIN LATERAL (VALUES
  -- That version took any value but these for a test mark, a text among them.
  (f.direction = 'outbound'
    AND f.settings -> 'envelope' -> 'test' NOT IN ('false', 'null', '0', '""'),
    'its interchanges are marked as tests, and would be real ones', 'envelope.test'),
  (f.direction = 'outbound' AND f.settings ->> 'fileNames' = 'per-message',
    'the names of its files would take the id of the message', 'fileNames'),
  (f.direction = 'inbound' AND f.acknowledgement = 'contrl'
    AND f.settings -> 'acknowledgements' ->> 'fileNames' = 'per-message',
    'the names of its CONTRLs would take the id of the message', 'acknowledgements.fileNames')
) AS changed (changes, what, setting)
WHERE changed.changes AND f.enabled AND e.key = 'production'
ORDER BY 1, 2, 3, 5;
