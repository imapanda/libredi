-- Title: AS2 endpoints in use that have the same two identifiers, which stop the upgrade
--
-- From migration 0053 on, AS2 endpoints exchange messages, and a message names its two identifiers
-- and nothing else: two endpoints in use never have the same pair, either way round, in one
-- environment or in two. Endpoints of this kind could be created before, and did nothing. The
-- migration stops when it finds such a pair; this names them before the upgrade, on the database of
-- the version you upgrade from (scripts/check-upgrade.sh). It reads only.
--
-- Columns: environment | partner | problem | detail.
WITH pairs AS (
  SELECT e.id, e.name, e.environment_id, e.partner_id,
    least((e.settings ->> 'as2From') COLLATE "C", (e.settings ->> 'as2To') COLLATE "C") AS one,
    greatest((e.settings ->> 'as2From') COLLATE "C", (e.settings ->> 'as2To') COLLATE "C") AS other
  FROM api.endpoints e
  WHERE e.kind = 'as2' AND e.enabled
    AND e.settings ->> 'as2From' IS NOT NULL AND e.settings ->> 'as2To' IS NOT NULL
)
SELECT v.key AS environment, coalesce(p.name, '') AS partner,
  format('the AS2 endpoint "%s" has the identifiers %s and %s, which another one in use has too',
    a.name, a.one, a.other) AS problem,
  'disable all but one of them, or give this one another identifier of yours' AS detail
FROM pairs a
JOIN api.environments v ON v.id = a.environment_id
LEFT JOIN api.partners p ON p.id = a.partner_id
WHERE EXISTS (SELECT FROM pairs b WHERE b.id <> a.id AND b.one = a.one AND b.other = a.other)
ORDER BY a.one, a.other, v.key, a.name;
