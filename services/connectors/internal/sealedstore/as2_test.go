package sealedstore

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/imapanda/libredi/services/connectors/internal/as2"
	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// The private keys of the AS2 gateway on PostgreSQL, with the real migration: what the api stores as
// libredi_api, the connectors read, open and seal again as libredi_connectors.

// testKey is a certificate and its private key, made for the test.
func testKey(t *testing.T, name string) (certificate, key string, fingerprint string) {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	template := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: name + " TEST ONLY"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(1000 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	pkcs8, _ := x509.MarshalPKCS8PrivateKey(k)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})), as2.Fingerprint(c)
}

func TestTheGatewaysCertificatesFollowTheDatabase(t *testing.T) {
	admin, dbURL := testDatabase(t)
	ctx := t.Context()
	ring := keyring(t, randomKey(t, "k1"))
	pool := connectorsPool(t, dbURL)
	source := &as2.Database{DB: pool, Keyring: ring}
	api, err := pgx.Connect(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = api.Close(context.Background()) })
	if _, err := api.Exec(ctx, `SET ROLE libredi_api`); err != nil {
		t.Fatal(err)
	}
	add := func(identifier, certificate, fingerprint string, sealed *string) int64 {
		t.Helper()
		var id int64
		if err := api.QueryRow(ctx, `SELECT api.add_as2_certificate('test', $1, $2, $3, 'CN=x', 'CN=x', '1', now() - interval '1 hour', now() + interval '40 days', $4)`,
			identifier, certificate, fingerprint, sealed).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	// revision checks that what the connectors ask for every few seconds changed, or did not.
	last := ""
	revision := func(after string, changed bool) {
		t.Helper()
		now, err := source.Revision(ctx)
		if err != nil || (now != last) != changed {
			t.Errorf("after %s the revision is %q, was %q: %v", after, now, last, err)
		}
		last = now
	}
	revision("the start", true)
	revision("nothing", false)

	if _, err := admin.Exec(ctx, `INSERT INTO api.partners VALUES (7);
		UPDATE api.endpoints SET kind = 'as2', name = 'acme-as2', partner_id = 7, enabled = true, updated_at = now(),
			settings = '{"url": "https://as2.acme.example/", "as2From": "LIBREDI", "as2To": "ACME"}' WHERE id = 12`); err != nil {
		t.Fatal(err)
	}
	revision("an endpoint", true)
	// By a replica of the api whose clock is late: the dates do not say it.
	if _, err := admin.Exec(ctx, `UPDATE api.endpoints SET updated_at = now() - interval '1 hour',
		settings = settings || '{"compress": true}' WHERE id = 12`); err != nil {
		t.Fatal(err)
	}
	revision("a setting, by a clock that is late", true)
	revision("nothing", false)
	certificate, key, fingerprint := testKey(t, "LIBREDI")
	sealed, err := ring.Seal(as2.KeyContext("test", fingerprint), []byte(key))
	if err != nil {
		t.Fatal(err)
	}
	ours := add("LIBREDI", certificate, fingerprint, &sealed)
	revision("a certificate", true)

	c, err := source.Load(ctx)
	if err != nil || len(c.Endpoints) != 1 || len(c.Certificates) != 1 {
		t.Fatalf("loaded %+v, %v", c, err)
	}
	if e := c.Endpoints[0]; e.ID != "12" || e.Environment != "test" || e.Partner != "7" || !e.Active || e.Settings.AS2To != "ACME" {
		t.Errorf("endpoint %+v", e)
	}
	if k := c.Certificates[0]; !k.Ours || k.Err != nil || k.Key == nil || k.State != as2.StateCurrent || as2.Fingerprint(k.X509) != fingerprint {
		t.Errorf("certificate %+v", k)
	}

	// A second one of ours, then the exchange: both are there, and the states follow.
	nextCertificate, nextKey, nextFingerprint := testKey(t, "LIBREDI")
	nextSealed, _ := ring.Seal(as2.KeyContext("test", nextFingerprint), []byte(nextKey))
	next := add("LIBREDI", nextCertificate, nextFingerprint, &nextSealed)
	revision("the next certificate", true)
	var promoted bool
	if err := api.QueryRow(ctx, `SELECT api.promote_as2_certificate('test', $1)`, next).Scan(&promoted); err != nil || !promoted {
		t.Fatalf("promoted %v, %v", promoted, err)
	}
	revision("the exchange", true)
	c, err = source.Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	states := map[string]string{}
	for _, k := range c.Certificates {
		states[as2.Fingerprint(k.X509)] = k.State
	}
	if states[fingerprint] != as2.StatePrevious || states[nextFingerprint] != as2.StateCurrent {
		t.Errorf("states %v", states)
	}

	// A key moved to another certificate does not open there, and is not used.
	if _, err := admin.Exec(ctx, `UPDATE api.as2_certificates SET sealed_key = $1 WHERE id = $2`, sealed, next); err != nil {
		t.Fatal(err)
	}
	c, err = source.Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range c.Certificates {
		if as2.Fingerprint(k.X509) == nextFingerprint && (k.Err == nil || k.Key != nil || strings.Contains(k.Err.Error(), "BEGIN")) {
			t.Errorf("a key moved to another certificate: %v", k.Err)
		}
	}

	// A partner that is switched off: its endpoint exchanges nothing more, and is still known.
	if _, err := admin.Exec(ctx, `UPDATE api.partners SET active = false`); err != nil {
		t.Fatal(err)
	}
	revision("a partner switched off", true)
	if c, err = source.Load(ctx); err != nil || len(c.Endpoints) != 1 || c.Endpoints[0].Active {
		t.Errorf("a partner switched off: %+v, %v", c.Endpoints, err)
	}
	var done string
	if err := api.QueryRow(ctx, `SELECT api.delete_as2_certificate('test', $1)`, ours).Scan(&done); err != nil || done != "removed" {
		t.Fatalf("%q, %v", done, err)
	}
	revision("a certificate removed", true)
}

func TestTheKeysOfTheGatewayAreSealedAgainAfterARotation(t *testing.T) {
	admin, dbURL := testDatabase(t)
	ctx := t.Context()
	k1, k2 := randomKey(t, "k1"), randomKey(t, "k2")
	old := keyring(t, k1)
	store := func(identifier, sealed, certificate, fingerprint string) (id int64) {
		t.Helper()
		if err := admin.QueryRow(ctx, `SELECT api.add_as2_certificate('production', $1, $2, $3, 'CN=x', 'CN=x', '1', now(), now() + interval '1 day', $4)`,
			identifier, certificate, fingerprint, sealed).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	certificate, key, fingerprint := testKey(t, "A")
	sealed, _ := old.Seal(as2.KeyContext("production", fingerprint), []byte(key))
	good := store("A", sealed, certificate, fingerprint)
	// One sealed for another environment: it opens nowhere, and is reported, not lost.
	certificate, key, fingerprint = testKey(t, "B")
	sealed, _ = old.Seal(as2.KeyContext("test", fingerprint), []byte(key))
	moved := store("B", sealed, certificate, fingerprint)

	report, err := (&Store{DB: connectorsPool(t, dbURL), Keyring: keyring(t, k2, k1)}).RewrapAll(ctx)
	if err != nil || report.Rewrapped != 1 || len(report.Failed) != 1 || report.Failed[0].Field != "privateKey" ||
		report.Failed[0].AS2Certificate == "" || report.Failed[0].Code != secret.CodeTampered {
		t.Fatalf("report %+v, %v", report, err)
	}
	ids := map[int64]string{}
	rows, err := admin.Query(ctx, `SELECT id, key_id FROM api.as2_certificates`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id int64
		var by string
		if err := rows.Scan(&id, &by); err != nil {
			t.Fatal(err)
		}
		ids[id] = by
	}
	if ids[good] != "k2" || ids[moved] != "k1" {
		t.Errorf("sealed to %v", ids)
	}
	// It opens with the new key alone, as the gateway's source reads it.
	c, err := (&as2.Database{DB: connectorsPool(t, dbURL), Keyring: keyring(t, k2)}).Load(ctx)
	if err != nil || len(c.Certificates) != 2 || c.Certificates[0].Key == nil || c.Certificates[1].Key != nil {
		t.Errorf("with the new key only: %+v, %v", c.Certificates, err)
	}
}
