package service

import "github.com/imapanda/libredi/services/connectors/internal/jobschema"

// deliverSchemas checks every transport.deliver job the service reads against the JSON Schemas of
// contracts/jobs, before anything else reads it (#401).
var deliverSchemas = jobschema.MustNew()
