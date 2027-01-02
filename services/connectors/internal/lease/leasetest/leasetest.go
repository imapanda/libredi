// Package leasetest prepares a PostgreSQL for tests of the leases of package lease.
package leasetest

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// Schema makes a schema with the table turns of the migration, its own CREATE TABLE, and returns
// its name, for lease.Postgres.Schema. It is dropped at the end of the test.
func Schema(t *testing.T, cfg *pgx.ConnConfig) string {
	t.Helper()
	_, here, _, _ := runtime.Caller(0)
	migrations, _ := filepath.Glob(filepath.Join(filepath.Dir(here), "..", "..", "..", "..", "..", "packages", "db", "migrations", "*_connectors_turns.sql"))
	if len(migrations) != 1 {
		t.Fatalf("migrations %v", migrations)
	}
	sql, err := os.ReadFile(migrations[0])
	if err != nil {
		t.Fatal(err)
	}
	ddl := regexp.MustCompile(`(?s)CREATE TABLE connectors\.turns \(.*?\n\)[^;]*;`).FindString(string(sql))
	if ddl == "" {
		t.Fatal("no CREATE TABLE in the migration")
	}
	admin, err := pgx.ConnectConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("libredi_test_lease_%d", time.Now().UnixNano())
	if _, err := admin.Exec(t.Context(), "CREATE SCHEMA "+schema+"; "+strings.Replace(ddl, "connectors.turns", schema+".turns", 1)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE")
		_ = admin.Close(context.Background())
	})
	return schema
}
