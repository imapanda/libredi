// Package sealedstore reads the endpoints' sealed secrets from the database, through the
// functions of the connectors schema (migrations endpoint_secrets and sealed_to_public_keys),
// and opens them with the private sealing keys of LIBREDI_SEAL_PRIVATE_KEYS. It is the only place
// where a stored secret is opened: the api, which seals them, has only the public key.
//
// The connectors role reads one value at a time, with its endpoint's environment
// (connectors.endpoint_secret), and the values sealed to an old key
// (connectors.endpoint_secrets_to_rewrap); it cannot read the table.
package sealedstore

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Error codes besides those of secret.SealError.
const (
	CodeNotStored = "NOT_STORED"
	CodeBadTarget = "BAD_TARGET"
	CodeDatabase  = "DATABASE"
	// CodeOtherEnvironment: the endpoint of the api behind the id serves another environment than
	// the endpoint of the configuration that names it (#578).
	CodeOtherEnvironment = "OTHER_ENVIRONMENT"
)

var endpointID = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

// ValidEndpointID reports whether id looks like an endpoint id of the api.
func ValidEndpointID(id string) bool { return endpointID.MatchString(id) }

// Error is a stored secret that cannot be read. Its message never contains a value.
type Error struct {
	Code string
	msg  string
}

func (e *Error) Error() string     { return e.msg }
func (e *Error) ErrorCode() string { return e.Code }

// Querier is what the store needs of a connection pool: *pgxpool.Pool is one.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Store opens the sealed secrets of the endpoints.
type Store struct {
	DB      Querier
	Keyring *secret.Keyring
	// Environments gives, for each endpoint id of the configuration, the environment the endpoint
	// that names it serves: a secret is opened only for an endpoint of the same environment in the
	// api, so that a test endpoint copied from a production one, id included, never gets
	// production's credential (#578). Nil checks nothing (the tests of the store alone).
	Environments map[string]string
}

// Context is the place a value is sealed for: `endpoint:<environment>:<endpoint id>:<field>`.
// The environment is the endpoint's, as the database has it: a value sealed for an endpoint of
// one environment does not open for another.
func Context(environment, endpointID, field string) string {
	return "endpoint:" + environment + ":" + endpointID + ":" + field
}

// target checks an endpoint id and a field, and returns the id as the database wants it.
func target(id, field string) (int64, error) {
	n, err := strconv.ParseInt(id, 10, 64)
	if !endpointID.MatchString(id) || err != nil || !secret.FieldName.MatchString(field) {
		return 0, &Error{CodeBadTarget, "the endpoint id or the field of a stored secret is not valid"}
	}
	return n, nil
}

// dbError hides nothing the operator needs (a refused function, a lost connection) and holds
// no value: the statements carry only ids and sealed text, and the server never echoes them.
func dbError(err error) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return &Error{CodeDatabase, fmt.Sprintf("the database refused the read (SQLSTATE %s)", pg.Code)}
	}
	return &Error{CodeDatabase, "the database could not be read"}
}

// Open returns the secret stored in the field of an endpoint.
func (s *Store) Open(ctx context.Context, endpointID, field string) ([]byte, error) {
	n, err := target(endpointID, field)
	if err != nil {
		return nil, err
	}
	var sealed, environment string
	err = s.DB.QueryRow(ctx, `SELECT sealed, environment FROM connectors.endpoint_secret($1::bigint, $2)`, n, field).Scan(&sealed, &environment)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, &Error{CodeNotStored, fmt.Sprintf("no secret is stored for field %s of endpoint %s", field, endpointID)}
	}
	if err != nil {
		return nil, dbError(err)
	}
	if want, known := s.Environments[endpointID]; s.Environments != nil && (!known || want != environment) {
		configured := want
		if !known || want == "" {
			configured = "no environment"
		}
		return nil, &Error{CodeOtherEnvironment, fmt.Sprintf(
			"endpoint %s of the api serves %s, and the configuration names it for %s: its stored secret is not opened",
			endpointID, environment, configured)}
	}
	return s.Keyring.Open(Context(environment, endpointID, field), sealed)
}

// Failure is a stored value that could not be rewrapped.
type Failure struct {
	EndpointID string `json:"endpointId,omitempty"`
	// AS2Certificate is the id of the certificate whose private key it is.
	AS2Certificate string `json:"as2CertificateId,omitempty"`
	Field          string `json:"field"`
	Code           string `json:"code"`
}

// RewrapReport counts what RewrapAll did. It holds no sealed value and no secret.
type RewrapReport struct {
	Rewrapped        int       `json:"rewrapped"`
	ChangedMeanwhile int       `json:"changedMeanwhile"`
	Failed           []Failure `json:"failed,omitempty"`
}

// RewrapAll seals again, to the current sealing key, every value sealed to another one, for a
// rotation: opened with its old private key, sealed with a new ephemeral key and nonce, and
// written only if the stored value is still the one that was read (an admin who set a new
// secret meanwhile keeps it). A value that does not open is reported and left as it is.
func (s *Store) RewrapAll(ctx context.Context) (RewrapReport, error) {
	type row struct {
		id          int64
		field       string
		sealed      string
		environment string
	}
	var rows []row
	r, err := s.DB.Query(ctx, `SELECT endpoint_id, field, sealed, environment FROM connectors.endpoint_secrets_to_rewrap($1)`, s.Keyring.Current())
	if err != nil {
		return RewrapReport{}, dbError(err)
	}
	for r.Next() {
		var x row
		if err := r.Scan(&x.id, &x.field, &x.sealed, &x.environment); err != nil {
			r.Close()
			return RewrapReport{}, dbError(err)
		}
		rows = append(rows, x)
	}
	r.Close()
	if err := r.Err(); err != nil {
		return RewrapReport{}, dbError(err)
	}

	var report RewrapReport
	for _, x := range rows {
		id := strconv.FormatInt(x.id, 10)
		renewed, err := s.Keyring.Rewrap(Context(x.environment, id, x.field), x.sealed)
		if err != nil {
			report.Failed = append(report.Failed, Failure{EndpointID: id, Field: x.field, Code: secret.CodeOf(err)})
			continue
		}
		var swapped bool
		if err := s.DB.QueryRow(ctx, `SELECT connectors.rewrap_endpoint_secret($1::bigint, $2, $3, $4)`, x.id, x.field, x.sealed, renewed).Scan(&swapped); err != nil {
			return report, dbError(err)
		}
		if swapped {
			report.Rewrapped++
		} else {
			report.ChangedMeanwhile++
		}
	}
	err = s.rewrapAS2(ctx, &report)
	return report, err
}

// rewrapAS2 does the same for the private keys of our AS2 certificates (api.as2_certificates).
func (s *Store) rewrapAS2(ctx context.Context, report *RewrapReport) error {
	type row struct {
		id                               int64
		environment, fingerprint, sealed string
	}
	r, err := s.DB.Query(ctx, `SELECT id, environment, fingerprint, sealed_key FROM connectors.as2_keys_to_rewrap($1)`, s.Keyring.Current())
	if err != nil {
		return dbError(err)
	}
	rows, err := pgx.CollectRows(r, func(line pgx.CollectableRow) (row, error) {
		var x row
		err := line.Scan(&x.id, &x.environment, &x.fingerprint, &x.sealed)
		return x, err
	})
	if err != nil {
		return dbError(err)
	}
	for _, x := range rows {
		renewed, err := s.Keyring.Rewrap(as2.KeyContext(x.environment, x.fingerprint), x.sealed)
		if err != nil {
			report.Failed = append(report.Failed, Failure{AS2Certificate: strconv.FormatInt(x.id, 10), Field: "privateKey", Code: secret.CodeOf(err)})
			continue
		}
		var swapped bool
		if err := s.DB.QueryRow(ctx, `SELECT connectors.rewrap_as2_key($1::bigint, $2, $3)`, x.id, x.sealed, renewed).Scan(&swapped); err != nil {
			return dbError(err)
		}
		if swapped {
			report.Rewrapped++
		} else {
			report.ChangedMeanwhile++
		}
	}
	return nil
}
