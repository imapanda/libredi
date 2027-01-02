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
	p := &Policy{Store: store, MaxFailures: 3, Quarantined: func(k Key, code, where string) { set = append(set, code+" "+where) },
		StoreFailed: func(err error) { t.Errorf("store: %v", err) }}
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
	if err := p.SetAside(ctx, key, "FAILED", ""); err != nil {
		t.Fatal(err)
	}
	if !p.Skip(ctx, key) || len(set) != 1 {
		t.Fatalf("skip %v, reported %v; want the file set aside and reported once", p.Skip(ctx, key), set)
	}
	// The snapshot of a poll says the same, for this endpoint only.
	skip := p.Skipper(ctx, key.Endpoint)
	elsewhere := key
	elsewhere.Endpoint = "test/other"
	if !skip(key) || skip(elsewhere) || p.Skipper(ctx, elsewhere.Endpoint)(elsewhere) {
		t.Fatal("the snapshot of the files set aside is wrong")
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
	if nilPolicy.Skip(ctx, key) || nilPolicy.Failed(ctx, key, "FAILED", false) || nilPolicy.SetAside(ctx, key, "X", "") != nil {
		t.Fatal("a source without a policy counts failures")
	}
	if !nilPolicy.Failed(ctx, key, "REFUSED", true) {
		t.Fatal("a source without a policy keeps offering a file refused for good")
	}
}

// A file a person released is taken again; failing again, it is counted from scratch, and set
// aside after MaxFailures more.
func checkRelease(t *testing.T, store Store, release func(Key)) {
	t.Helper()
	ctx := t.Context()
	p := &Policy{Store: store, MaxFailures: 2}
	k := key
	k.Name = "released.edi"
	p.Failed(ctx, k, "FAILED", false)
	if !p.Failed(ctx, k, "FAILED", false) {
		t.Fatal("not set aside after 2 failures")
	}
	if err := p.SetAside(ctx, k, "FAILED", ""); err != nil {
		t.Fatal(err)
	}
	release(k)
	if p.Skip(ctx, k) {
		t.Fatal("a released file is still skipped")
	}
	if p.Failed(ctx, k, "FAILED", false) {
		t.Fatal("a released file failing once is set aside again: its count did not start again")
	}
	if !p.Failed(ctx, k, "FAILED", false) {
		t.Fatal("a released file is not set aside after 2 new failures")
	}
}

// #907: a file that was moved aside and is back at its source, as it was, was put back by someone: it is
// offered again, and counted from scratch. It goes aside again the same way.
func checkPutBack(t *testing.T, store Store) {
	t.Helper()
	ctx := t.Context()
	p := &Policy{Store: store, MaxFailures: 2}
	k := key
	k.Name = "put-back.edi"
	for round := 1; round <= 2; round++ {
		if p.Failed(ctx, k, "FAILED", false) {
			t.Fatalf("round %d: set aside after one failure of 2", round)
		}
		if !p.Failed(ctx, k, "FAILED", false) {
			t.Fatalf("round %d: not set aside after 2 failures", round)
		}
		if err := p.SetAside(ctx, k, "FAILED", "/quarantine/put-back.edi"); err != nil {
			t.Fatal(err)
		}
		if p.Skip(ctx, k) || p.Skipper(ctx, k.Endpoint)(k) {
			t.Fatalf("round %d: a file put back where it was is passed over", round)
		}
	}
	// Set aside once more, and left in place this time: it is passed over, as any other.
	if err := p.SetAside(ctx, k, "REFUSED", ""); err != nil || !p.Skip(ctx, k) || !p.Skipper(ctx, k.Endpoint)(k) {
		t.Fatalf("left in place, and not passed over: %v", err)
	}
}

func TestReleaseInMemory(t *testing.T) {
	m := &Memory{}
	checkRelease(t, m, func(k Key) { _ = m.Release(t.Context(), k) })
	checkPutBack(t, m)
}

// failing is a store that cannot answer.
type failing struct{}

var errDown = fmt.Errorf("database unreachable")

func (failing) Quarantined(context.Context, Key) (bool, error)        { return false, errDown }
func (failing) Failed(context.Context, Key, string) (int, error)      { return 0, errDown }
func (failing) Quarantine(context.Context, Key, string, string) error { return errDown }
func (failing) Cleared(context.Context, Key) error                    { return errDown }
func (failing) QuarantinedOf(context.Context, string) (func(Key) bool, error) {
	return nil, errDown
}

// A store that fails is reported, and does not stop the source: files are taken, their failures
// not counted, and a refusal for good still sets the file aside.
func TestPolicyGoesOnWithoutItsStore(t *testing.T) {
	var reported int
	p := &Policy{Store: failing{}, StoreFailed: func(error) { reported++ }}
	ctx := t.Context()
	if p.Skip(ctx, key) || p.Failed(ctx, key, "FAILED", false) || !p.Failed(ctx, key, "REFUSED", true) {
		t.Fatal("a failing store changed what the source does")
	}
	p.Taken(ctx, key)
	if p.Skipper(ctx, key.Endpoint)(key) {
		t.Fatal("a failing store's snapshot skips a file")
	}
	if reported != 5 {
		t.Fatalf("%d store errors reported, want 5", reported)
	}
}

func TestPolicyInMemory(t *testing.T) { checkPolicy(t, &Memory{}) }

type pruner interface {
	Store
	Prune(ctx context.Context, failedFor, quarantinedFor time.Duration) (int64, error)
}

// The failures of a file that went from its source are forgotten after a while; a file set
// aside stays longer.
func checkPrune(t *testing.T, store pruner) {
	t.Helper()
	ctx := t.Context()
	gone := key
	gone.Name = "gone.edi"
	if _, err := store.Failed(ctx, gone, "FAILED"); err != nil {
		t.Fatal(err)
	}
	if n, err := store.Prune(ctx, time.Hour, time.Hour); err != nil || n != 0 {
		t.Fatalf("pruned %d (%v) of failures an hour old at most", n, err)
	}
	time.Sleep(10 * time.Millisecond)
	if _, err := store.Prune(ctx, time.Millisecond, time.Hour); err != nil {
		t.Fatal(err)
	}
	if n, _ := store.Failed(ctx, gone, "FAILED"); n != 1 {
		t.Fatalf("the failures of a pruned file count from %d, want 1", n)
	}
	if q, _ := store.Quarantined(ctx, key); !q {
		t.Fatal("pruning forgot a file set aside too soon")
	}
	time.Sleep(10 * time.Millisecond)
	if _, err := store.Prune(ctx, time.Hour, time.Millisecond); err != nil {
		t.Fatal(err)
	}
	if q, _ := store.Quarantined(ctx, key); q {
		t.Fatal("a file set aside is remembered for ever")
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
	store := &Postgres{Pool: pool, Schema: schema}
	checkPolicy(t, store)
	// Another replica sees what the first recorded.
	if q, err := (&Postgres{Pool: pool, Schema: schema}).Quarantined(t.Context(), key); err != nil || !q {
		t.Fatalf("another replica: quarantined %v, %v", q, err)
	}
	// A person releases a file with an UPDATE (docs/connectors.md).
	checkRelease(t, store, func(k Key) {
		if _, err := pool.Exec(t.Context(), "UPDATE "+schema+".file_failures SET released_at = now() WHERE name = $1", k.Name); err != nil {
			t.Fatal(err)
		}
	})
	checkPutBack(t, store)
	// Names PostgreSQL's text cannot hold, or longer than the column, an endpoint longer than
	// its column and a size a server got wrong are counted all the same.
	for _, k := range []Key{
		{Endpoint: key.Endpoint, Name: "orders\xff.edi", Size: 1, ModTime: key.ModTime},
		{Endpoint: key.Endpoint, Name: "orders\x00.edi", Size: 1, ModTime: key.ModTime},
		{Endpoint: key.Endpoint, Name: strings.Repeat("a", 2000), Size: 1, ModTime: key.ModTime},
		{Endpoint: "/" + strings.Repeat("d", 400), Name: "orders.edi", Size: 1, ModTime: key.ModTime},
		{Endpoint: key.Endpoint, Name: "negative.edi", Size: -1 << 62, ModTime: key.ModTime},
	} {
		p := &Policy{Store: store, MaxFailures: 2}
		if p.Failed(t.Context(), k, "FAILED", false) || !p.Failed(t.Context(), k, "FAILED", false) {
			t.Fatalf("%.30q %d: not counted", k.Name, k.Size)
		}
		if err := p.SetAside(t.Context(), k, "FAILED", ""); err != nil || !p.Skip(t.Context(), k) || !p.Skipper(t.Context(), k.Endpoint)(k) {
			t.Fatalf("%.30q %d: not set aside: %v", k.Name, k.Size, err)
		}
	}
	// A partner cannot name a file after the hash another name is kept as.
	if storedText("orders\xff.edi", 1024)[0] != '/' {
		t.Fatal("a hashed name does not start with a character no file name has")
	}
	checkPrune(t, store)
	// An endpoint keeps MaxRows rows at most (the prune applies the bound to every endpoint).
	capped := &Postgres{Pool: pool, Schema: schema, MaxRows: 2}
	for i := range 4 {
		k := key
		k.Endpoint, k.Name = "test/capped", fmt.Sprintf("f%d.edi", i)
		if _, err := capped.Failed(t.Context(), k, "FAILED"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := capped.Prune(t.Context(), time.Hour, time.Hour); err != nil {
		t.Fatal(err)
	}
	var rows int
	if err := pool.QueryRow(t.Context(), "SELECT count(*) FROM "+schema+".file_failures WHERE endpoint = 'test/capped'").Scan(&rows); err != nil || rows != 2 {
		t.Fatalf("%d rows kept (%v), want 2", rows, err)
	}
}
