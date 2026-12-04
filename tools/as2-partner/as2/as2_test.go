package as2

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const order = "UNA:+.? 'UNB+UNOC:3+SENDER:14+RECEIVER:14+260115:0930+1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO1+9'UNT+3+1'UNZ+1+1'"

// station makes an AS2 station with a self-signed RSA certificate, as partners exchange.
func station(t *testing.T, id string) Station {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: id},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageEmailProtection}, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return Station{ID: id, Cert: cert, Key: key}
}

type inbox struct {
	mu  sync.Mutex
	got []Received
}

func (b *inbox) deliver(_ context.Context, r Received) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.got = append(b.got, r)
	return nil
}

// pair starts the receiving station b behind httptest and returns a client for a.
func pair(t *testing.T) (Station, Station, *inbox, *httptest.Server) {
	t.Helper()
	a, b := station(t, "LIBREDI SENDER"), station(t, "PARTNER")
	box := &inbox{}
	srv := httptest.NewServer(&Server{Self: b, Seen: &MemorySeen{}, Deliver: box.deliver,
		Partners: map[string]Partner{a.ID: {ID: a.ID, Cert: a.Cert}}})
	t.Cleanup(srv.Close)
	return a, b, box, srv
}

func TestSendAndReceiveWithASignedMDN(t *testing.T) {
	a, b, box, srv := pair(t)
	c := &Client{Self: a}
	rec, err := c.Send(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert},
		Message{ContentType: "application/EDIFACT", Filename: "orders.edi", Body: []byte(order)})
	if err != nil {
		t.Fatal(err)
	}
	if !rec.MDN.Processed() || !sameMIC(rec.MDN.MIC, rec.MIC) || rec.MDN.OriginalMessageID != rec.MessageID {
		t.Fatalf("receipt %+v", rec)
	}
	if len(box.got) != 1 || string(box.got[0].Body) != order || box.got[0].Filename != "orders.edi" ||
		box.got[0].From != a.ID || box.got[0].ContentType != "application/EDIFACT" {
		t.Fatalf("delivered %+v", box.got)
	}
}

func post(t *testing.T, url string, body []byte, header http.Header) (MDN, int) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	req.Header = header
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return MDN{}, resp.StatusCode
	}
	e, err := splitEntity(append([]byte("Content-Type: "+resp.Header.Get("Content-Type")+"\r\n\r\n"), raw...))
	if err != nil {
		t.Fatal(err)
	}
	signed, _, err := signedParts(e)
	if err != nil {
		t.Fatal(err)
	}
	m, err := parseMDN(signed)
	if err != nil {
		t.Fatal(err)
	}
	return m, resp.StatusCode
}

func TestADuplicateIsDeliveredOnceAndAcknowledgedAgain(t *testing.T) {
	a, b, box, srv := pair(t)
	c := &Client{Self: a}
	body, header, micValue, err := c.Build(Partner{ID: b.ID, Cert: b.Cert}, Message{ContentType: "application/EDIFACT", Body: []byte(order)}, "<dup-1@LIBREDI-SENDER>")
	if err != nil {
		t.Fatal(err)
	}
	first, _ := post(t, srv.URL, body, header)
	second, _ := post(t, srv.URL, body, header)
	if !first.Processed() || first.Disposition != processed || !sameMIC(first.MIC, micValue) {
		t.Fatalf("first %+v", first)
	}
	if !second.Processed() || second.Disposition != duplicate || len(box.got) != 1 {
		t.Fatalf("second %+v, delivered %d", second, len(box.got))
	}
}

func TestRejections(t *testing.T) {
	a, b, box, srv := pair(t)
	stranger := station(t, "LIBREDI SENDER") // same name, other key
	c := &Client{Self: stranger}
	_, err := c.Send(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert}, Message{Body: []byte(order)})
	if !errors.Is(err, ErrMDN) || !strings.Contains(err.Error(), "authentication-failed") {
		t.Fatalf("other key: %v", err)
	}
	body, header, _, _ := (&Client{Self: a}).Build(Partner{ID: b.ID, Cert: b.Cert}, Message{Body: []byte(order)}, "<bad-1@x>")
	garbled := bytes.Clone(body)
	garbled[len(garbled)/2] ^= 0xff // depending on where it lands, the plaintext or the signature breaks
	if m, _ := post(t, srv.URL, garbled, header); !strings.Contains(m.Disposition, "decryption-failed") &&
		!strings.Contains(m.Disposition, "integrity-check-failed") {
		t.Fatalf("garbled: %+v", m)
	}
	header.Set("Message-ID", "<bad-2@x>")
	if m, _ := post(t, srv.URL, body[:40], header); !strings.Contains(m.Disposition, "decryption-failed") {
		t.Fatalf("truncated: %+v", m)
	}
	plain := header.Clone()
	plain.Set("Content-Type", "application/EDIFACT")
	if m, _ := post(t, srv.URL, []byte(order), plain); !strings.Contains(m.Disposition, "insufficient-message-security") {
		t.Fatalf("not encrypted: %+v", m)
	}
	for _, bad := range []string{"no-brackets", "<has space@x>", "<" + strings.Repeat("a", 300) + ">"} {
		h := header.Clone()
		h.Set("Message-ID", bad)
		if _, status := post(t, srv.URL, body, h); status != http.StatusForbidden {
			t.Fatalf("Message-ID %q: %d", bad, status)
		}
	}
	header.Set("AS2-From", "NOBODY")
	if _, status := post(t, srv.URL, body, header); status != http.StatusForbidden {
		t.Fatalf("unknown partner: %d", status)
	}
	if len(box.got) != 0 {
		t.Fatalf("delivered %+v", box.got)
	}
}

// The sender refuses an MDN whose MIC is not the one it computed.
func TestClientChecksTheMIC(t *testing.T) {
	a, b := station(t, "LIBREDI SENDER"), station(t, "PARTNER")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		report := MDN{OriginalMessageID: r.Header.Get("Message-ID"), FinalRecipient: b.ID, Disposition: processed,
			MIC: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=, sha-256"}.render("test")
		signed, _, _ := signedMIME(report, b)
		e, _ := splitEntity(signed)
		w.Header().Set("Content-Type", e.header["content-type"])
		_, _ = w.Write(e.body)
	}))
	defer srv.Close()
	_, err := (&Client{Self: a}).Send(t.Context(), Partner{ID: b.ID, URL: srv.URL, Cert: b.Cert}, Message{Body: []byte(order)})
	if !errors.Is(err, ErrMDN) || !strings.Contains(err.Error(), "MIC") {
		t.Fatalf("got %v", err)
	}
}

// --- Interoperability with OpenSSL, an independent S/MIME implementation. ---

func writePEM(t *testing.T, dir, name string, s Station) (certFile, keyFile string) {
	t.Helper()
	certFile, keyFile = filepath.Join(dir, name+".pem"), filepath.Join(dir, name+"-key.pem")
	keyDER, err := x509.MarshalPKCS8PrivateKey(s.Key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Cert.Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	return certFile, keyFile
}

func openssl(t *testing.T, args ...string) []byte {
	t.Helper()
	out, err := exec.Command("openssl", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("openssl %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func needOpenSSL(t *testing.T) {
	if _, err := exec.LookPath("openssl"); err != nil {
		t.Skip("openssl not installed")
	}
}

// OpenSSL decrypts what the client sends and verifies its signature.
func TestOpenSSLReadsWhatWeSend(t *testing.T) {
	needOpenSSL(t)
	dir := t.TempDir()
	a, b := station(t, "LIBREDI SENDER"), station(t, "PARTNER")
	aCert, _ := writePEM(t, dir, "a", a)
	bCert, bKey := writePEM(t, dir, "b", b)
	body, _, _, err := (&Client{Self: a}).Build(Partner{ID: b.ID, Cert: b.Cert},
		Message{ContentType: "application/EDIFACT", Body: []byte(order)}, "<interop-1@x>")
	if err != nil {
		t.Fatal(err)
	}
	enc, inner, content := filepath.Join(dir, "msg.p7m"), filepath.Join(dir, "inner.txt"), filepath.Join(dir, "content.txt")
	if err := os.WriteFile(enc, body, 0o600); err != nil {
		t.Fatal(err)
	}
	openssl(t, "smime", "-decrypt", "-binary", "-inform", "DER", "-in", enc, "-recip", bCert, "-inkey", bKey, "-out", inner)
	openssl(t, "smime", "-verify", "-binary", "-in", inner, "-CAfile", aCert, "-purpose", "any", "-out", content)
	got, _ := os.ReadFile(content)
	if !bytes.Contains(got, []byte(order)) {
		t.Fatalf("content %q", got)
	}
}

// The server takes a message that OpenSSL signed and encrypted.
func TestWeReadWhatOpenSSLSends(t *testing.T) {
	needOpenSSL(t)
	dir := t.TempDir()
	a, b, box, srv := pair(t)
	aCert, aKey := writePEM(t, dir, "a", a)
	bCert, _ := writePEM(t, dir, "b", b)
	entity, signed, enc := filepath.Join(dir, "entity"), filepath.Join(dir, "signed"), filepath.Join(dir, "msg.p7m")
	if err := os.WriteFile(entity, []byte("Content-Type: application/EDIFACT\r\n\r\n"+order), 0o600); err != nil {
		t.Fatal(err)
	}
	openssl(t, "smime", "-sign", "-binary", "-md", "sha256", "-in", entity, "-signer", aCert, "-inkey", aKey, "-out", signed)
	openssl(t, "smime", "-encrypt", "-binary", "-aes256", "-in", signed, "-outform", "DER", "-out", enc, bCert)
	body, _ := os.ReadFile(enc)
	h := http.Header{}
	h.Set("AS2-Version", "1.2")
	h.Set("AS2-From", `"`+a.ID+`"`)
	h.Set("AS2-To", b.ID)
	h.Set("Message-ID", "<openssl-1@x>")
	h.Set("Content-Type", "application/pkcs7-mime; smime-type=enveloped-data; name=smime.p7m")
	h.Set("Disposition-Notification-Options", "signed-receipt-protocol=optional, pkcs7-signature; signed-receipt-micalg=optional, sha-256")
	m, status := post(t, srv.URL, body, h)
	if status != http.StatusOK || !m.Processed() || m.MIC == "" {
		t.Fatalf("MDN %+v (%d)", m, status)
	}
	if len(box.got) != 1 || string(box.got[0].Body) != order {
		t.Fatalf("delivered %+v", box.got)
	}
}
