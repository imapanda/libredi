package as2

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCompressedBeforeSigning(t *testing.T) {
	a, b, box, srv := pair(t)
	rec, err := (&Client{Self: a}).Send(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert},
		Message{ContentType: "application/EDIFACT", Filename: "orders.edi", Body: []byte(strings.Repeat(order, 50)), Compress: true})
	if err != nil {
		t.Fatal(err)
	}
	if !sameMIC(rec.MDN.MIC, rec.MIC) || len(box.got) != 1 || string(box.got[0].Body) != strings.Repeat(order, 50) ||
		box.got[0].Filename != "orders.edi" {
		t.Fatalf("receipt %+v, delivered %d", rec, len(box.got))
	}
}

func TestCompressedAfterSigning(t *testing.T) {
	a, b, box, srv := pair(t)
	signed, _, err := signedMIME([]byte("Content-Type: application/EDIFACT\r\n\r\n"+order), a)
	if err != nil {
		t.Fatal(err)
	}
	compressed, err := compressedEntity(signed)
	if err != nil {
		t.Fatal(err)
	}
	body, err := encrypt(compressed, b.Cert)
	if err != nil {
		t.Fatal(err)
	}
	h := http.Header{}
	h.Set("AS2-From", `"`+a.ID+`"`)
	h.Set("AS2-To", b.ID)
	h.Set("Message-ID", "<after-1@x>")
	h.Set("Content-Type", "application/pkcs7-mime; smime-type=enveloped-data")
	h.Set("Disposition-Notification-Options", "signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256")
	if m, _ := post(t, srv.URL, body, h); !m.Processed() || len(box.got) != 1 || string(box.got[0].Body) != order {
		t.Fatalf("MDN %+v, delivered %+v", m, box.got)
	}
}

// OpenSSL reads the CMS structure of our compressed data (this OpenSSL may lack zlib,
// so the structure and its algorithm identifiers are what is checked).
func TestOpenSSLParsesOurCompressedData(t *testing.T) {
	needOpenSSL(t)
	der, err := compressCMS([]byte(order))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "c.der")
	if err := os.WriteFile(path, der, 0o600); err != nil {
		t.Fatal(err)
	}
	out := string(openssl(t, "asn1parse", "-inform", "DER", "-in", path))
	for _, want := range []string{"id-smime-ct-compressedData", "zlib compression", "pkcs7-data"} {
		if !strings.Contains(out, want) {
			t.Errorf("asn1parse does not show %q:\n%s", want, out)
		}
	}
	back, err := decompressCMS(der)
	if err != nil || string(back) != order {
		t.Fatalf("round trip: %v", err)
	}
	if _, err := decompressCMS(der[:len(der)-5]); err == nil {
		t.Fatal("truncated compressed data accepted")
	}
}

func TestAsynchronousMDN(t *testing.T) {
	a, b := station(t, "LIBREDI SENDER"), station(t, "PARTNER")
	done := make(chan Receipt, 1)
	var failure atomic.Value
	receipts := &Receipts{Partners: map[string]Partner{b.ID: {ID: b.ID, Cert: b.Cert}},
		Done: func(r Receipt, err error) {
			if err != nil {
				failure.Store(err)
			}
			done <- r
		}}
	receiptSrv := httptest.NewServer(receipts)
	defer receiptSrv.Close()
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { elsewhere.Add(1) }))
	defer other.Close()

	box := &inbox{}
	server := &Server{Self: b, Seen: &MemorySeen{}, Deliver: box.deliver,
		Partners: map[string]Partner{a.ID: {ID: a.ID, Cert: a.Cert, AsyncMDNURL: receiptSrv.URL}}}
	srv := httptest.NewServer(server)
	defer srv.Close()

	// The message names another URL: the MDN still goes to the configured one.
	sent, err := (&Client{Self: a}).SendAsync(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert},
		Message{ContentType: "application/EDIFACT", Body: []byte(order)}, other.URL, receipts)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-done:
		if f := failure.Load(); f != nil {
			t.Fatalf("receipt refused: %v", f)
		}
		if r.MessageID != sent.MessageID || !r.MDN.Processed() || !sameMIC(r.MDN.MIC, sent.MIC) {
			t.Fatalf("receipt %+v", r)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no asynchronous MDN")
	}
	server.Wait()
	if elsewhere.Load() != 0 || len(box.got) != 1 {
		t.Fatalf("posted to the URL of the message %d times; delivered %d", elsewhere.Load(), len(box.got))
	}

	// Without a configured URL, the MDN is not sent anywhere and the error is reported.
	var reported atomic.Int32
	server.Partners[a.ID] = Partner{ID: a.ID, Cert: a.Cert}
	server.OnAsyncError = func(string, string, error) { reported.Add(1) }
	if _, err := (&Client{Self: a}).SendAsync(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert},
		Message{Body: []byte(order)}, other.URL, receipts); err != nil {
		t.Fatal(err)
	}
	server.Wait()
	if reported.Load() != 1 || elsewhere.Load() != 0 {
		t.Fatalf("reported %d, posted elsewhere %d", reported.Load(), elsewhere.Load())
	}
}
