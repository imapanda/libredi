package as2

import (
	"crypto/x509"
	"encoding/pem"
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

// OpenAS2 sends the signature of its MDNs in binary (Content-Transfer-Encoding: binary),
// which RFC 4130 allows: the same signature must come out of both encodings.
func TestABinarySignatureIsRead(t *testing.T) {
	self := station(t, "LIBREDI")
	entity := []byte("Content-Type: text/plain\r\n\r\nhello")
	signed, _, err := signedMIME(entity, self)
	if err != nil {
		t.Fatal(err)
	}
	e, err := splitEntity(signed)
	if err != nil {
		t.Fatal(err)
	}
	content, sig, err := signedParts(e)
	if err != nil {
		t.Fatal(err)
	}
	b := param(e.header["content-type"], "boundary")
	binary := "Content-Type: " + e.header["content-type"] + "\r\n\r\n--" + b + "\r\n" + string(content) +
		"\r\n--" + b + "\r\nContent-Type: application/pkcs7-signature; name=smime.p7s\r\n" +
		"Content-Transfer-Encoding: binary\r\n\r\n" + string(sig) + "\r\n--" + b + "--\r\n"
	be, err := splitEntity([]byte(binary))
	if err != nil {
		t.Fatal(err)
	}
	content2, sig2, err := signedParts(be)
	if err != nil || string(content2) != string(content) || string(sig2) != string(sig) {
		t.Fatalf("binary signature: %v", err)
	}
	if err := verifyDetached(content2, sig2, self.Cert); err != nil {
		t.Fatalf("the binary signature does not verify: %v", err)
	}
}

// OpenAS2 signs without putting its certificate in the signature: such a signature is
// checked against the pinned certificate, and still refused when another key made it.
func TestASignatureWithoutCertificatesIsCheckedAgainstThePinnedOne(t *testing.T) {
	needOpenSSL(t)
	self, other := station(t, "LIBREDI"), station(t, "OTHER")
	dir := t.TempDir()
	write := func(name string, b []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, b, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	key, err := x509.MarshalPKCS8PrivateKey(self.Key)
	if err != nil {
		t.Fatal(err)
	}
	certPath := write("cert.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: self.Cert.Raw}))
	keyPath := write("key.pem", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}))
	content := []byte("Content-Type: text/plain\r\n\r\nhello")
	in := write("content", content)
	sigPath := filepath.Join(dir, "sig.der")
	openssl(t, "cms", "-sign", "-binary", "-nocerts", "-md", "sha256", "-signer", certPath, "-inkey", keyPath,
		"-in", in, "-outform", "DER", "-out", sigPath)
	sig, err := os.ReadFile(sigPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyDetached(content, sig, self.Cert); err != nil {
		t.Fatalf("a signature without certificates by the pinned key: %v", err)
	}
	if err := verifyDetached(content, sig, other.Cert); err == nil {
		t.Fatal("a signature by another key accepted")
	}
	if err := verifyDetached([]byte("changed"), sig, self.Cert); err == nil {
		t.Fatal("a signature over other content accepted")
	}
}

// OpenAS2 (BouncyCastle) writes its compressed data in BER, with indefinite lengths and a
// constructed OCTET STRING: it must read as the same content.
func TestBERCompressedDataIsRead(t *testing.T) {
	der, err := compressCMS([]byte(order))
	if err != nil {
		t.Fatal(err)
	}
	// Rebuild the same structure the BER way.
	ci, _, err := berNode(der, 0)
	if err != nil {
		t.Fatal(err)
	}
	if string(ci) != string(der) {
		t.Fatal("DER is not left as it is")
	}
	indef := func(tag byte, children ...[]byte) []byte {
		out := []byte{tag, 0x80}
		for _, c := range children {
			out = append(out, c...)
		}
		return append(out, 0, 0)
	}
	_, ciValue := derValue(der)
	oid, _, _ := berNode(ciValue, 0)
	_, wrapper := derValue(ciValue[len(oid):])
	_, cd := derValue(wrapper)
	version, r, _ := berNode(cd, 0)
	alg, r, _ := berNode(r, 0)
	_, encap := derValue(r)
	eType, r2, _ := berNode(encap, 0)
	_, explicit := derValue(r2)
	_, content := derValue(explicit)
	half := len(content) / 2
	octets := indef(0x24, derTLV(0x04, content[:half]), derTLV(0x04, content[half:]))
	ber := indef(0x30, oid, indef(0xa0, indef(0x30, version, alg, indef(0x30, eType, indef(0xa0, octets)))))
	got, err := decompressCMS(ber)
	if err != nil || string(got) != order {
		t.Fatalf("BER compressed data: %v", err)
	}
	for _, bad := range [][]byte{ber[:len(ber)-3], {0x30, 0x80}, {0x04, 0x80, 0, 0}, {0x30, 0x84, 0xff, 0xff, 0xff, 0xff}} {
		if _, err := decompressCMS(bad); err == nil {
			t.Errorf("malformed BER % x accepted", bad[:min(len(bad), 6)])
		}
	}
}
