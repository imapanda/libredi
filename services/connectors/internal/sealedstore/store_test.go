package sealedstore

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

func randomKey(t *testing.T, id string) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return id + ":" + base64.StdEncoding.EncodeToString(b)
}

func keyring(t *testing.T, entries ...string) *secret.Keyring {
	t.Helper()
	k, err := secret.ParseKeyring(strings.Join(entries, ","))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestOpenRefusesAnInvalidTargetBeforeTheDatabase(t *testing.T) {
	s := &Store{Keyring: keyring(t, randomKey(t, "k1"))} // no DB: it must not be reached
	for _, c := range [][2]string{{"", "password"}, {"0", "password"}, {"01", "password"}, {"12a", "password"},
		{"99999999999999999999", "password"}, {"12", ""}, {"12", "Password"}, {"12", "a;b"}} {
		if _, err := s.Open(t.Context(), c[0], c[1]); secret.CodeOf(err) != CodeBadTarget {
			t.Errorf("%v: %v", c, err)
		}
	}
}

// testDatabase creates a database with the stub of what the endpoint secrets migrations need, runs
// the real files in order, and returns a connection as the superuser, the connection URL of the database and
// the sealed values' helpers. LIBREDI_TEST_DATABASE_URL is a superuser on the maintenance
// database; roles are cluster-wide, so they are created if missing and never dropped.
func testDatabase(t *testing.T) (admin *pgx.Conn, dbURL string) {
	t.Helper()
	return testDatabaseWith(t, nil)
}

// testDatabaseWith is testDatabase with between run after the endpoint_secrets migration and
// before the next one: rows of the former format.
func testDatabaseWith(t *testing.T, between func(admin *pgx.Conn)) (admin *pgx.Conn, dbURL string) {
	t.Helper()
	base := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	maint, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	suffix := make([]byte, 6)
	_, _ = rand.Read(suffix)
	name := "libredi_go_secrets_" + hex.EncodeToString(suffix)
	if _, err := maint.Exec(ctx, `CREATE DATABASE `+name+` TEMPLATE template0`); err != nil {
		_ = maint.Close(ctx)
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = maint.Exec(context.Background(), `DROP DATABASE IF EXISTS `+name+` WITH (FORCE)`)
		_ = maint.Close(context.Background())
	})
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	dbURL = u.String()
	admin, err = pgx.Connect(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })

	var stub strings.Builder
	for _, role := range []string{"libredi_owner", "libredi_api", "libredi_connectors", "libredi_worker"} {
		stub.WriteString(`DO $$ BEGIN CREATE ROLE ` + role + ` NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`)
	}
	stub.WriteString(`
		CREATE SCHEMA api AUTHORIZATION libredi_owner;
		CREATE SCHEMA connectors AUTHORIZATION libredi_owner;
		GRANT USAGE ON SCHEMA api TO libredi_api;
		GRANT USAGE ON SCHEMA connectors TO libredi_connectors;
		SET ROLE libredi_owner;
		CREATE TABLE api.environments (id smallint PRIMARY KEY, key text NOT NULL UNIQUE);
		CREATE TABLE api.endpoints (id bigint PRIMARY KEY, environment_id smallint NOT NULL REFERENCES api.environments,
			partner_id bigint, name text, kind text, settings jsonb, enabled boolean, updated_at timestamptz);
		-- What the migration of the AS2 certificates reads or changes.
		CREATE TABLE api.partners (id bigint PRIMARY KEY, active boolean NOT NULL DEFAULT true, updated_at timestamptz DEFAULT now());
		CREATE TABLE api.outputs (id bigint PRIMARY KEY, message_id uuid, version int);
		CREATE TABLE api.output_files (output_id bigint, sha256 bytea);
		RESET ROLE;
		INSERT INTO api.environments VALUES (1, 'test'), (2, 'production');
		INSERT INTO api.endpoints VALUES (12, 1), (13, 1), (14, 2);`)
	if _, err := admin.Exec(ctx, stub.String()); err != nil {
		t.Fatal(err)
	}
	// Found by their names, whatever their numbers, and run in order.
	for _, name := range []string{"endpoint_secrets", "sealed_to_public_keys", "as2"} {
		files, err := filepath.Glob("../../../../packages/db/migrations/*_" + name + ".sql")
		if err != nil || len(files) != 1 {
			t.Fatalf("the %s migration: %v, %v", name, files, err)
		}
		migration, err := os.ReadFile(files[0])
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Exec(ctx, "BEGIN;\n"+string(migration)+"\nCOMMIT;"); err != nil {
			t.Fatalf("migration %s: %v", files[0], err)
		}
		if name == "endpoint_secrets" && between != nil {
			between(admin)
		}
	}
	return admin, dbURL
}

// asAPI sets a secret the way the api does: as libredi_api, through api.put_endpoint_secret.
func asAPI(t *testing.T, dbURL string) func(id int64, field, sealed string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	if _, err := conn.Exec(ctx, `SET ROLE libredi_api`); err != nil {
		t.Fatal(err)
	}
	return func(id int64, field, sealed string) {
		t.Helper()
		if _, err := conn.Exec(ctx, `SELECT * FROM api.put_endpoint_secret($1, $2, $3)`, id, field, sealed); err != nil {
			t.Fatal(err)
		}
	}
}

// connectorsPool is a pool whose sessions run as libredi_connectors.
func connectorsPool(t *testing.T, dbURL string) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		t.Fatal(err)
	}
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, `SET ROLE libredi_connectors`)
		return err
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func keyIDOf(t *testing.T, admin *pgx.Conn, id int64, field string) string {
	t.Helper()
	var k string
	if err := admin.QueryRow(context.Background(), `SELECT key_id FROM api.endpoint_secrets WHERE endpoint_id = $1 AND field = $2`, id, field).Scan(&k); err != nil {
		t.Fatal(err)
	}
	return k
}

func TestStoreOpensWhatTheAPISealed(t *testing.T) {
	admin, dbURL := testDatabase(t)
	put := asAPI(t, dbURL)
	ring := keyring(t, randomKey(t, "k1"))
	store := &Store{DB: connectorsPool(t, dbURL), Keyring: ring}
	ctx := t.Context()

	sealed, err := ring.Seal(Context("test", "12", "password"), []byte("s3cr3t"))
	if err != nil {
		t.Fatal(err)
	}
	put(12, "password", sealed)
	if got, err := store.Open(ctx, "12", "password"); err != nil || string(got) != "s3cr3t" {
		t.Fatalf("Open: %q, %v", got, err)
	}
	if _, err := store.Open(ctx, "12", "privateKey"); secret.CodeOf(err) != CodeNotStored || !strings.Contains(err.Error(), "privateKey") {
		t.Errorf("a field never stored: %v", err)
	}
	if _, err := store.Open(ctx, "13", "password"); secret.CodeOf(err) != CodeNotStored {
		t.Errorf("an endpoint without secrets: %v", err)
	}
	// The same value copied to another endpoint, to another field, or to an endpoint of another
	// environment does not open there.
	put(13, "password", sealed)
	put(12, "privateKey", sealed)
	put(14, "password", sealed)
	for _, at := range [][2]string{{"13", "password"}, {"12", "privateKey"}, {"14", "password"}} {
		if _, err := store.Open(ctx, at[0], at[1]); secret.CodeOf(err) != secret.CodeTampered {
			t.Errorf("a value copied to %v: %v", at, err)
		}
	}
	// Nor once its endpoint is moved to another environment.
	if _, err := admin.Exec(ctx, `UPDATE api.endpoints SET environment_id = 2 WHERE id = 12`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(ctx, "12", "password"); secret.CodeOf(err) != secret.CodeTampered {
		t.Errorf("an endpoint moved to production: %v", err)
	}
	if _, err := admin.Exec(ctx, `UPDATE api.endpoints SET environment_id = 1 WHERE id = 12`); err != nil {
		t.Fatal(err)
	}
	// Nor under another key than the one that sealed it.
	other := &Store{DB: store.DB, Keyring: keyring(t, randomKey(t, "k9"))}
	if _, err := other.Open(ctx, "12", "password"); secret.CodeOf(err) != secret.CodeUnknownKey {
		t.Errorf("without the key: %v", err)
	}
}

func TestTheConnectorsRoleReadsNoTable(t *testing.T) {
	_, dbURL := testDatabase(t)
	pool := connectorsPool(t, dbURL)
	for _, q := range []string{`SELECT * FROM api.endpoint_secrets`, `SELECT sealed FROM api.endpoint_secrets`, `SELECT * FROM api.endpoints`} {
		_, err := pool.Exec(context.Background(), q)
		var pg *pgconn.PgError
		if !errors.As(err, &pg) || pg.Code != "42501" {
			t.Errorf("%s: %v", q, err)
		}
	}
	// The api reads which fields are set, never the sealed value.
	conn, err := pgx.Connect(context.Background(), dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	_, _ = conn.Exec(context.Background(), `SET ROLE libredi_api`)
	if _, err := conn.Exec(context.Background(), `SELECT field, key_id FROM api.endpoint_secrets`); err != nil {
		t.Errorf("the api cannot read the fields: %v", err)
	}
	_, err = conn.Exec(context.Background(), `SELECT sealed FROM api.endpoint_secrets`)
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != "42501" {
		t.Errorf("the api reads the sealed values: %v", err)
	}
}

func TestRewrapAllAfterARotation(t *testing.T) {
	admin, dbURL := testDatabase(t)
	put := asAPI(t, dbURL)
	k1, k2, k3 := randomKey(t, "k1"), randomKey(t, "k2"), randomKey(t, "k3")
	oldRing := keyring(t, k1)
	for id, field := range map[int64]string{12: "password", 13: "privateKey"} {
		sealed, err := oldRing.Seal(Context("test", strconv.FormatInt(id, 10), field), []byte("value-"+field))
		if err != nil {
			t.Fatal(err)
		}
		put(id, field, sealed)
	}
	// A value under a key nobody has any more, and one already under the new key.
	lost, _ := keyring(t, k3).Seal(Context("production", "14", "password"), []byte("lost"))
	put(14, "password", lost)
	current, _ := keyring(t, k2).Seal(Context("production", "14", "secret"), []byte("current"))
	put(14, "secret", current)

	newRing := keyring(t, k2, k1)
	store := &Store{DB: connectorsPool(t, dbURL), Keyring: newRing}
	report, err := store.RewrapAll(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if report.Rewrapped != 2 || report.ChangedMeanwhile != 0 || len(report.Failed) != 1 ||
		report.Failed[0] != (Failure{EndpointID: "14", Field: "password", Code: secret.CodeUnknownKey}) {
		t.Fatalf("report = %+v", report)
	}
	for id, field := range map[int64]string{12: "password", 13: "privateKey"} {
		if got := keyIDOf(t, admin, id, field); got != "k2" {
			t.Errorf("%d %s is under %s", id, field, got)
		}
	}
	if got := keyIDOf(t, admin, 14, "password"); got != "k3" {
		t.Errorf("the lost value changed to %s", got)
	}
	// It still opens with only the new key.
	only := &Store{DB: store.DB, Keyring: keyring(t, k2)}
	if got, err := only.Open(t.Context(), "12", "password"); err != nil || string(got) != "value-password" {
		t.Errorf("with the new key only: %q, %v", got, err)
	}
	// A second run has nothing to rewrap; the lost value is still reported.
	again, err := store.RewrapAll(t.Context())
	if err != nil || again.Rewrapped != 0 || len(again.Failed) != 1 {
		t.Errorf("second run: %+v, %v", again, err)
	}
}

// racer runs before the rewrap's compare-and-swap, as an admin saving a new secret would.
type racer struct {
	Querier
	before func()
}

func (r racer) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	if strings.Contains(sql, "rewrap_endpoint_secret") && r.before != nil {
		r.before()
		r.before = nil
	}
	return r.Querier.QueryRow(ctx, sql, args...)
}

func TestARewrapNeverOverwritesAValueSetMeanwhile(t *testing.T) {
	admin, dbURL := testDatabase(t)
	put := asAPI(t, dbURL)
	k1, k2 := randomKey(t, "k1"), randomKey(t, "k2")
	sealed, _ := keyring(t, k1).Seal(Context("test", "12", "password"), []byte("old"))
	put(12, "password", sealed)

	ring := keyring(t, k2, k1)
	changed, _ := ring.Seal(Context("test", "12", "password"), []byte("typed by the admin"))
	store := &Store{DB: racer{Querier: connectorsPool(t, dbURL), before: func() { put(12, "password", changed) }}, Keyring: ring}
	report, err := store.RewrapAll(t.Context())
	if err != nil || report.Rewrapped != 0 || report.ChangedMeanwhile != 1 || len(report.Failed) != 0 {
		t.Fatalf("report = %+v, %v", report, err)
	}
	var stored string
	if err := admin.QueryRow(t.Context(), `SELECT sealed FROM api.endpoint_secrets WHERE endpoint_id = 12`).Scan(&stored); err != nil || stored != changed {
		t.Errorf("the admin's value was overwritten: %v", err)
	}
	if got, err := (&Store{DB: store.DB.(racer).Querier, Keyring: ring}).Open(t.Context(), "12", "password"); err != nil || string(got) != "typed by the admin" {
		t.Errorf("%q, %v", got, err)
	}
}

func TestOnlyValuesSealedToAPublicKeyAreStored(t *testing.T) {
	admin, dbURL := testDatabase(t)
	conn, err := pgx.Connect(t.Context(), dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	if _, err := conn.Exec(t.Context(), `SET ROLE libredi_api`); err != nil {
		t.Fatal(err)
	}
	// A value of the former format, under a master key, is refused.
	old := "lsec1.k1." + strings.Repeat("A", 80) + "." + strings.Repeat("A", 40)
	_, err = conn.Exec(t.Context(), `SELECT * FROM api.put_endpoint_secret(12, 'password', $1)`, old)
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != "23514" {
		t.Errorf("an lsec1 value: %v", err)
	}
	sealed, _ := keyring(t, randomKey(t, "k1")).Seal(Context("test", "12", "password"), []byte("x"))
	if _, err := conn.Exec(t.Context(), `SELECT * FROM api.put_endpoint_secret(12, 'password', $1)`, sealed); err != nil {
		t.Errorf("an lsec2 value: %v", err)
	}
	if got := keyIDOf(t, admin, 12, "password"); got != "k1" {
		t.Errorf("key_id = %s", got)
	}
}

func TestAValueOfTheFormerFormatIsNeverRewrapped(t *testing.T) {
	old := "lsec1.2026-11." + strings.Repeat("A", 80) + "." + strings.Repeat("B", 40)
	admin, dbURL := testDatabaseWith(t, func(admin *pgx.Conn) {
		if _, err := admin.Exec(context.Background(), `INSERT INTO api.endpoint_secrets (endpoint_id, field, sealed) VALUES (12, 'password', $1)`, old); err != nil {
			t.Fatal(err)
		}
	})
	store := &Store{DB: connectorsPool(t, dbURL), Keyring: keyring(t, randomKey(t, "k1"))}
	// It does not open: it is to be stored again.
	if _, err := store.Open(t.Context(), "12", "password"); secret.CodeOf(err) != secret.CodeMalformed {
		t.Errorf("Open: %v", err)
	}
	// A rotation does not try it: the run ends with nothing failed, and leaves it as it is.
	report, err := store.RewrapAll(t.Context())
	if err != nil || report.Rewrapped != 0 || len(report.Failed) != 0 {
		t.Errorf("report = %+v, %v", report, err)
	}
	var stored string
	if err := admin.QueryRow(t.Context(), `SELECT sealed FROM api.endpoint_secrets WHERE endpoint_id = 12`).Scan(&stored); err != nil || stored != old {
		t.Errorf("the value changed: %v", err)
	}
}

func TestAnEndpointOpensOnlyTheSecretOfAnEndpointOfItsEnvironment(t *testing.T) {
	_, dbURL := testDatabase(t)
	put := asAPI(t, dbURL)
	ring := keyring(t, randomKey(t, "k1"))
	// 12 is an endpoint of test in the api, 14 one of production.
	for id, env := range map[int64]string{12: "test", 14: "production"} {
		sealed, err := ring.Seal(Context(env, strconv.FormatInt(id, 10), "password"), []byte("s3cr3t-"+env))
		if err != nil {
			t.Fatal(err)
		}
		put(id, "password", sealed)
	}
	// The configuration: a test endpoint copied from the production one, its id included.
	store := &Store{DB: connectorsPool(t, dbURL), Keyring: ring, Environments: map[string]string{"12": "test", "14": "test"}}
	if got, err := store.Open(t.Context(), "12", "password"); err != nil || string(got) != "s3cr3t-test" {
		t.Fatalf("its own environment: %q, %v", got, err)
	}
	got, err := store.Open(t.Context(), "14", "password")
	if got != nil || secret.CodeOf(err) != CodeOtherEnvironment {
		t.Fatalf("another environment: %q, %v", got, err)
	}
	for _, want := range []string{"14", "production", "test"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not name %s: %v", want, err)
		}
	}
	if strings.Contains(err.Error(), "s3cr3t") {
		t.Errorf("the refusal shows the secret: %v", err)
	}
	// An id the configuration does not give is refused too, even with a secret stored for it.
	sealed, _ := ring.Seal(Context("test", "13", "password"), []byte("s3cr3t-13"))
	put(13, "password", sealed)
	if _, err := store.Open(t.Context(), "13", "password"); secret.CodeOf(err) != CodeOtherEnvironment {
		t.Errorf("an id not configured: %v", err)
	}
	// Without environments (the store alone), nothing is checked.
	unchecked := &Store{DB: store.DB, Keyring: ring}
	if got, err := unchecked.Open(t.Context(), "14", "password"); err != nil || string(got) != "s3cr3t-production" {
		t.Errorf("without environments: %q, %v", got, err)
	}
}
