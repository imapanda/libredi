-- Title: inbound files the new version would refuse because of their sender (SENDER_NOT_PARTNER, SENDER_AMBIGUOUS)
--
-- From migration 0019 on, the worker processes an inbound file only when the sender (UNB) of
-- each of its interchanges is one of the identifiers of the partner of its endpoint, and refuses
-- a file that came from no partner. From 0034 on, it also refuses a sender that more than one
-- partner of the environment could own. Run before the upgrade, on the database of the version
-- you upgrade from (scripts/check-upgrade.sh): each row is something to fix first, or the files
-- it names would fail after the upgrade. It reads only, and uses tables older than 0019.
--
-- Columns: environment | partner | problem | detail.
WITH recent AS (
  SELECT m.id, m.environment_id, m.partner_id, m.endpoint_id
  FROM api.messages m
  WHERE m.direction = 'inbound' AND m.received_at > now() - interval '90 days'
),
senders AS (
  SELECT r.environment_id, r.partner_id, x.sender_id, x.sender_qualifier,
    count(DISTINCT r.id) AS files
  FROM recent r
  JOIN api.interchanges x ON x.message_id = r.id
  WHERE r.partner_id IS NOT NULL
  GROUP BY r.environment_id, r.partner_id, x.sender_id, x.sender_qualifier
)
-- A partner without any identifier that files may come from: an active partner with an enabled
-- endpoint or flow (an outbound flow too, since the partner's acknowledgements come back), or any
-- partner with inbound files lately.
SELECT e.key AS environment, p.name AS partner,
  'no identifiers' AS problem,
  'add the identifier its interchanges give as sender (UNB)' AS detail
FROM api.partners p
JOIN api.environments e ON e.id = p.environment_id
WHERE NOT EXISTS (SELECT FROM api.partner_identifiers i WHERE i.partner_id = p.id)
  AND ((p.active
      AND (EXISTS (SELECT FROM api.endpoints ep WHERE ep.partner_id = p.id AND ep.enabled)
        OR EXISTS (SELECT FROM api.flows f WHERE f.partner_id = p.id AND f.enabled)))
    OR EXISTS (SELECT FROM recent r WHERE r.partner_id = p.id))
UNION ALL
-- A sender of the last 90 days that is none of the identifiers of the partner it came from.
SELECT e.key, p.name,
  'a sender that is none of its identifiers',
  format('sender %s%s, in %s files of the last 90 days', s.sender_id,
    CASE WHEN s.sender_qualifier = '' THEN '' ELSE format(' (qualifier %s)', s.sender_qualifier) END,
    s.files)
FROM senders s
JOIN api.partners p ON p.id = s.partner_id
JOIN api.environments e ON e.id = s.environment_id
WHERE EXISTS (SELECT FROM api.partner_identifiers i WHERE i.partner_id = p.id)
  AND NOT EXISTS (
    SELECT FROM api.partner_identifiers i
    WHERE i.partner_id = p.id AND i.value = s.sender_id
      AND (i.qualifier = '' OR i.qualifier = s.sender_qualifier))
UNION ALL
-- An identifier that one sender could carry for another partner of the environment too: the same
-- value, with the same qualifier or none on either side (which takes any), whatever the scheme.
-- Active or not, both count. One row for each partner of the pair.
SELECT DISTINCT e.key, p.name,
  'an identifier that names another partner too',
  format('identifier %s%s also names partner %s', a.value,
    CASE WHEN a.qualifier = '' THEN '' ELSE format(' (qualifier %s)', a.qualifier) END, q.name)
FROM api.partner_identifiers a
JOIN api.partner_identifiers b ON b.environment_id = a.environment_id
  AND b.partner_id <> a.partner_id AND b.value = a.value
  AND (b.qualifier = a.qualifier OR a.qualifier = '' OR b.qualifier = '')
JOIN api.partners p ON p.id = a.partner_id
JOIN api.partners q ON q.id = b.partner_id
JOIN api.environments e ON e.id = a.environment_id
UNION ALL
-- Inbound files of the last 90 days that came from no partner.
SELECT e.key, '',
  'inbound files without a partner',
  format('%s files of the last 90 days, %s', count(*),
    coalesce('through endpoint ' || min(ep.name), 'posted to the api without partnerId'))
FROM recent r
JOIN api.environments e ON e.id = r.environment_id
LEFT JOIN api.endpoints ep ON ep.id = r.endpoint_id
WHERE r.partner_id IS NULL
GROUP BY e.key, r.endpoint_id
ORDER BY 1, 2, 3, 4;
