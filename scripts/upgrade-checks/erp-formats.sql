-- Title: flows whose ERP format the new version refuses, which would fail every message (FLOW_NOT_CONFIGURED)
--
-- Two kinds of format that 1.0.0-rc.1 took changed data without a word, and are refused when the
-- flow is loaded: a fixed-width column of numbers padded with another character than a space or 0
-- (10 padded with 1 reads back as 0, -12 padded with - as 12), and a CSV format whose quote is a
-- character that starts a formula, put in front of every quoted value while its formulaGuard is on.
-- Run before the upgrade, on the database of the version you upgrade from
-- (scripts/check-upgrade.sh): each row is a column or a format to correct first. It reads only, and
-- uses tables older than 0019.
--
-- Columns: environment | partner | problem | detail.
WITH formats AS (
  SELECT e.key AS environment, p.name AS partner, f.name AS flow, f.settings -> 'format' AS format
  FROM api.flows f
  JOIN api.partners p ON p.id = f.partner_id
  JOIN api.environments e ON e.id = f.environment_id
)
SELECT f.environment, f.partner,
  'a column of numbers padded with a character that may be part of a number' AS problem,
  format('flow %s, record %s, column %s: pad "%s" must be a space or 0', f.flow, r ->> 'name',
    c ->> 'name', c ->> 'pad') AS detail
FROM formats f
-- Lax paths: a format that is not of this shape gives no row, and no error.
CROSS JOIN LATERAL jsonb_path_query(f.format, 'lax $.files[*].records[*]') r
CROSS JOIN LATERAL jsonb_path_query(r, 'lax $.columns[*]') c
WHERE f.format ->> 'format' = 'fixed-width'
  AND c ->> 'type' IN ('decimal', 'integer')
  AND c ->> 'pad' NOT IN (' ', '0')
UNION ALL
SELECT f.environment, f.partner,
  'a quote that starts a formula',
  format('flow %s: quote "%s" must be another character, or formulaGuard none', f.flow,
    f.format ->> 'quote')
FROM formats f
WHERE f.format ->> 'format' = 'csv'
  AND f.format ->> 'quote' IN ('=', '+', '-', '@')
  AND coalesce(f.format ->> 'formulaGuard', 'quote') <> 'none'
ORDER BY 1, 2, 3, 4;
