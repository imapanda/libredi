-- The intake of the api (#273, #317) names its messages itself, with a UUID v7 generated when the
-- file arrives, and records when it arrived: the api may set the id and the time of a new message.
-- Everything else is as 0003 granted it.

SET LOCAL ROLE libredi_owner;

GRANT INSERT (id, received_at) ON api.messages TO libredi_api;
