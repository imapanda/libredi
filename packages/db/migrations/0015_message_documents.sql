-- The documents of a message as the worker made them, for the console to show them side by side
-- (#122): each EDIFACT message of a file as a tree, and the canonical document it gave or came
-- from. The worker records them through api.worker_record_documents, in the transaction of the
-- step that made them (ADR 10); the api reads them with the rest of the message.

SET LOCAL ROLE libredi_owner;

-- The EDIFACT message of a document as a tree (the JSON of @libredi/edifact's readMessage), in the
-- archive: what the worker read of an inbound message, or what the mappings wrote for an outbound
-- one. canonical_sha256 (0003) is the other side: what the mappings gave inbound, or what was read
-- of the ERP file outbound.
ALTER TABLE api.documents ADD COLUMN edifact_sha256 bytea REFERENCES api.archive_objects;

-- Records one form of the documents of a message, in their order: `edifact` (the trees) or
-- `canonical`. `p_documents` is [{"sha256": hex, "size": n, "reference"?: text,
-- "messageType"?: text, "messageVersion"?: text}], the first at position 1. A position already
-- recorded keeps its other form; the same form again replaces it, so that a step that runs twice
-- records the same thing.
CREATE FUNCTION api.worker_record_documents(p_message_id uuid, p_form text, p_documents jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  document jsonb;
  ordinal bigint;
  digest bytea;
BEGIN
  IF p_form IS NULL OR p_form NOT IN ('edifact', 'canonical') THEN
    RAISE EXCEPTION 'a document is recorded as edifact or canonical, not %', p_form
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_typeof(p_documents) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'documents are an array: [{"sha256": "...", "size": n}]'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM api.messages WHERE id = p_message_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no message %', p_message_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  FOR document, ordinal IN
    SELECT d.value, d.ordinality FROM jsonb_array_elements(p_documents) WITH ORDINALITY AS d
  LOOP
    IF coalesce(document ->> 'sha256', '') !~ '^[0-9a-f]{64}$'
      OR coalesce(document ->> 'size', '') !~ '^[0-9]{1,18}$' THEN
      RAISE EXCEPTION 'document % needs its sha256 (64 hexadecimal digits) and its size', ordinal
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    digest := decode(document ->> 'sha256', 'hex');
    INSERT INTO api.archive_objects (sha256, size)
    VALUES (digest, (document ->> 'size')::bigint)
    ON CONFLICT DO NOTHING;
    INSERT INTO api.documents AS d (message_id, position, reference, message_type, message_version,
      edifact_sha256, canonical_sha256)
    VALUES (p_message_id, ordinal, nullif(document ->> 'reference', ''),
      nullif(document ->> 'messageType', ''), nullif(document ->> 'messageVersion', ''),
      CASE WHEN p_form = 'edifact' THEN digest END, CASE WHEN p_form = 'canonical' THEN digest END)
    ON CONFLICT (message_id, position) DO UPDATE SET
      reference = coalesce(EXCLUDED.reference, d.reference),
      message_type = coalesce(EXCLUDED.message_type, d.message_type),
      message_version = coalesce(EXCLUDED.message_version, d.message_version),
      edifact_sha256 = coalesce(EXCLUDED.edifact_sha256, d.edifact_sha256),
      canonical_sha256 = coalesce(EXCLUDED.canonical_sha256, d.canonical_sha256);
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION api.worker_record_documents FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.worker_record_documents TO libredi_worker;
