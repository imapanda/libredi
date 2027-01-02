-- Title: flows whose ERP files have a name the new version refuses (FLOW_NOT_CONFIGURED)
--
-- From #486 on, a file is delivered only under a name that the file systems and the tools of its
-- receiver keep as it is (contracts/jobs/transport-deliver.schema.json), and the worker runs no
-- inbound flow whose file names break that rule. Version 1.0.0-rc.1 took any name. Run before the
-- upgrade, on the database of the version you upgrade from (scripts/check-upgrade.sh): each row is
-- a flow to fix first, or its messages would fail after the upgrade. It reads only. The flows that
-- version kept in files are checked when they are imported.
--
-- Columns: environment | partner | flow | problem | file name.
WITH named AS (
  -- The files of a CSV or fixed-width format, and the file of a JSON or XML one.
  SELECT f.id, file ->> 'name' AS name
  FROM api.flows f
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(f.settings -> 'format' -> 'files') = 'array'
      THEN f.settings -> 'format' -> 'files' ELSE '[]' END) AS file
  WHERE f.direction = 'inbound' AND f.enabled
    AND f.settings -> 'format' ->> 'format' IN ('csv', 'fixed-width')
  UNION ALL
  SELECT f.id, f.settings ->> 'outputName'
  FROM api.flows f
  WHERE f.direction = 'inbound' AND f.enabled
    AND f.settings -> 'format' ->> 'format' IN ('json', 'xml')
    AND jsonb_typeof(f.settings -> 'outputName') = 'string'
),
-- As delivered: the id of the message goes before the extension, unless the flow says otherwise.
delivered AS (
  SELECT n.id, n.name,
    CASE
      WHEN f.settings ->> 'fileNames' = 'as-configured' THEN n.name
      WHEN n.name ~ '^.+\.[^.]*$' THEN
        regexp_replace(n.name, '^(.+)(\.[^.]*)$', '\1-00000000-0000-4000-8000-000000000000\2')
      ELSE n.name || '-00000000-0000-4000-8000-000000000000'
    END AS file_name
  FROM named n
  JOIN api.flows f ON f.id = n.id
  WHERE n.name IS NOT NULL
),
judged AS (
  SELECT d.id, d.name, CASE
    WHEN octet_length(d.file_name) > 200 THEN 'more than 200 bytes, with the id of the message'
    WHEN d.file_name = '' THEN 'empty'
    WHEN d.file_name ~ '[/\\:*?"<>|]' THEN 'a character Windows refuses'
    WHEN d.file_name ~ '[\u0001-\u001f\u007f-\u009f]' THEN 'a control character'
    WHEN d.file_name ~ '[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]'
      THEN 'an invisible character'
    WHEN d.file_name ~ '^[ .]|[ .]$' THEN 'a space or a dot at an end'
    WHEN d.file_name ~* '^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\..*)?$'
      THEN 'a name Windows reserves'
  END AS problem
  FROM delivered d
)
SELECT e.key, p.name, f.name, j.problem, j.name
FROM judged j
JOIN api.flows f ON f.id = j.id
JOIN api.partners p ON p.id = f.partner_id
JOIN api.environments e ON e.id = f.environment_id
WHERE j.problem IS NOT NULL
ORDER BY 1, 2, 3, 5;
