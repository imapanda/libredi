package quarantine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

var key = Key{Endpoint: "test/partner-sftp", Name: "orders.edi", Size: 42, ModTime: time.Date(2026, 12, 12, 1, 0, 0, 123456789, time.UTC)}

// The policy every source follows, on any Store.
func checkPolicy(t *testing.T, store Store) {
	t.Helper()
	ctx := t.Context()
	var set []string
	p := &Policy{Store: store, MaxFailures: 3, Quarantined: func(k Key, code, where string) { set = append(set, code+" "+where) }}
	if p.Skip(ctx, key) {
		t.Fatal("a file never seen is skipped")
	}
	for try := 1; try <= 2; try++ {
		if p.Failed(ctx, key, "FAILED", false) {
			t.Fatalf("set aside after %d failures of 3", try)
		}
	}
	if !p.Failed(ctx, key, "FAILED", false) {
		t.Fatal("not set aside after 3 failures in a row")
	}
	if err := p.SetAside(ctx, key, "FAILED", "/quarantine/orders.edi"); err != nil {
		t.Fatal(err)
	}
	if !p.Skip(ctx, key) || len(set) != 1 {
		t.Fatalf("skip %v, reported %v; want the file set aside and reported once", p.Skip(ctx, key), set)
	}
	changed := key
	changed.Size = 43
	if p.Skip(ctx, changed) {
		t.Fatal("a file that changed is still set aside")
	}
	// A refusal for good sets the file aside at once; a taken file starts again from zero.
	if !p.Failed(ctx, changed, "REFUSED", true) {
		t.Fatal("a refusal for good is not set aside at once")
	}
	other := key
	other.Name = "other.edi"
	p.Failed(ctx, other, "FAILED", false)
	p.Failed(ctx, other, "FAILED", false)
	p.Taken(ctx, other)
	if p.Failed(ctx, other, "FAILED", false) {
		t.Fatal("the failures of a file taken were not forgotten")
	}
	var nilPolicy *Policy
	if nilPolicy.Skip(ctx, key) || nilPolicy.Failed(ctx, key, "FAILED", true) || nilPolicy.SetAside(ctx, key, "X", "") != nil {
		t.Fatal("a source without a policy sets nothing aside")
	}
}

func TestPolicyInMemory(t *testing.T) { checkPolicy(t, &Memory{}) }

type pruner interface {
	Store
	Prune(context.Context, time.Duration) (int64, error)
}

// The failures of a file that went from its source are forgotten after a while; a file set
// aside stays.
func checkPrune(t *testing.T, store pruner) {
	t.Helper()
	ctx := t.Context()
	gone := key
	gone.Name = "gone.edi"
	if _, err := store.Failed(ctx, gone, "FAILED"); err != nil {
		t.Fatal(err)
	}
	if n, err := store.Prune(ctx, time.Hour); err != nil || n != 0 {
		t.Fatalf("pruned %d (%v) of failures an hour old at most", n, err)
	}
	time.Sleep(10 * time.Millisecond)
	if _, err := store.Prune(ctx, time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if n, _ := store.Failed(ctx, gone, "FAILED"); n != 1 {
		t.Fatalf("the failures of a pruned file count from %d, want 1", n)
	}
	if q, _ := store.Quarantined(ctx, key); !q {
		t.Fatal("pruning forgot a file set aside")
	}
}

func TestPruneInMemory(t *testing.T) {
	m := &Memory{}
	checkPolicy(t, m)
	checkPrune(t, m)
}

// The table of the migration, on PostgreSQL: the count is shared by every replica and outlives
// them.
func TestPolicyOnPostgres(t *testing.T) {
	url := os.Getenv("LIBREDI_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("LIBREDI_TEST_DATABASE_URL is not set")
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	// The CREATE TABLE of the migration itself, in a schema of this test.
	migrations, _ := filepath.Glob(filepath.Join("..", "..", "..", "..", "packages", "db", "migrations", "*_connectors_file_failures.sql"))
	if len(migrations) != 1 {
		t.Fatalf("migrations %v", migrations)
	}
	sql, err := os.ReadFile(migrations[0])
	if err != nil {
		t.Fatal(err)
	}
	ddl := regexp.MustCompile(`(?s)CREATE TABLE connectors\.file_failures \(.*?\n\);`).Find(sql)
	if ddl == nil {
		t.Fatal("no CREATE TABLE in the migration")
	}
	schema := fmt.Sprintf("libredi_test_quarantine_%d", time.Now().UnixNano())
	table := strings.Replace(string(ddl), "connectors.file_failures", schema+".file_failures", 1)
	if _, err := pool.Exec(t.Context(), "CREATE SCHEMA "+schema+"; "+table); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE") })
	checkPolicy(t, &Postgres{Pool: pool, Schema: schema})
	checkPrune(t, &Postgres{Pool: pool, Schema: schema})
	// Another replica sees what the first recorded.
	if q, err := (&Postgres{Pool: pool, Schema: schema}).Quarantined(t.Context(), key); err != nil || !q {
		t.Fatalf("another replica: quarantined %v, %v", q, err)
	}
}
