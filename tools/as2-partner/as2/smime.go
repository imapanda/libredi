// Package as2 is the AS2 (RFC 4130) test partner of Libredi: sending and receiving over
// HTTP, S/MIME signed then encrypted, optional compression, synchronous and asynchronous
// signed MDNs with the MIC checked, and duplicate detection by Message-ID. It started as the
// prototype of the M8 spike (#167); ADR 13 chose OpenAS2 as the gateway, and this package
// is kept as an independent partner for the end-to-end tests of that integration and as
// the fallback ADR 13 names. It is not wired into any service.
package as2

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"

	"go.mozilla.org/pkcs7"
)

// Station is one side of an AS2 exchange as Libredi holds it: its AS2 name, and the
// certificate and key it signs and decrypts with.
type Station struct {
	ID   string
	Cert *x509.Certificate
	Key  crypto.PrivateKey
}

// Partner is the other side: its AS2 name, its URL, and its certificate, pinned: a
// signature counts only if it was made with exactly this certificate.
type Partner struct {
	ID   string
	URL  string
	Cert *x509.Certificate
	// AsyncMDNURL is where this partner takes asynchronous MDNs. A message that asks for
	// an asynchronous MDN gets it there, never at the URL the message names: a URL from
	// a message would let anyone make the gateway post to any address.
	AsyncMDNURL string
}

// Errors of the S/MIME layer, which an MDN reports.
var (
	ErrDecryption     = errors.New("as2: decryption failed")
	ErrAuthentication = errors.New("as2: signature not made with the partner's certificate")
	ErrIntegrity      = errors.New("as2: signature does not match the content")
	ErrFormat         = errors.New("as2: unexpected message format")
	// ErrInsecure means the message was not encrypted, or not signed: the receiver
	// requires both.
	ErrInsecure = errors.New("as2: message not signed and encrypted")
)

// The pkcs7 package picks the content cipher with a global variable, DES by default:
// every encryption here sets AES-256-CBC under this lock.
var encryptMu sync.Mutex

func encrypt(content []byte, to *x509.Certificate) ([]byte, error) {
	encryptMu.Lock()
	defer encryptMu.Unlock()
	pkcs7.ContentEncryptionAlgorithm = pkcs7.EncryptionAlgorithmAES256CBC
	return pkcs7.Encrypt(content, []*x509.Certificate{to})
}

func decrypt(der []byte, self Station) ([]byte, error) {
	p7, err := pkcs7.Parse(der)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrDecryption, err)
	}
	out, err := p7.Decrypt(self.Cert, self.Key)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrDecryption, err)
	}
	return out, nil
}

// signDetached returns a detached PKCS#7 SHA-256 signature of content.
func signDetached(content []byte, self Station) ([]byte, error) {
	sd, err := pkcs7.NewSignedData(content)
	if err != nil {
		return nil, err
	}
	sd.SetDigestAlgorithm(pkcs7.OIDDigestAlgorithmSHA256)
	if err := sd.AddSigner(self.Cert, self.Key, pkcs7.SignerInfoConfig{}); err != nil {
		return nil, err
	}
	sd.Detach()
	return sd.Finish()
}

// verifyDetached checks that sig signs content and was made with the pinned certificate.
func verifyDetached(content, sig []byte, pinned *x509.Certificate) error {
	p7, err := pkcs7.Parse(sig)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrFormat, err)
	}
	p7.Content = content
	if len(p7.Certificates) == 0 {
		// OpenAS2 leaves its certificate out of its signatures: the pinned one is the only
		// one a signature may have been made with anyway.
		p7.Certificates = []*x509.Certificate{pinned}
	}
	signer := p7.GetOnlySigner()
	if signer == nil || !signer.Equal(pinned) {
		return ErrAuthentication
	}
	if err := p7.Verify(); err != nil {
		return fmt.Errorf("%w: %w", ErrIntegrity, err)
	}
	return nil
}

// mic is the Received-Content-MIC of RFC 4130: the SHA-256 of the signed MIME entity,
// headers and body, as sent, in base64, followed by the algorithm.
func mic(entity []byte) string {
	sum := sha256.Sum256(entity)
	return base64.StdEncoding.EncodeToString(sum[:]) + ", sha-256"
}

func boundary() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "as2-" + hex.EncodeToString(b)
}

// signedMIME wraps entity (a MIME entity with its headers) in multipart/signed with a
// detached signature, and returns the whole S/MIME entity, its own Content-Type header
// included, and that header's value.
func signedMIME(entity []byte, self Station) ([]byte, string, error) {
	sig, err := signDetached(entity, self)
	if err != nil {
		return nil, "", err
	}
	b := boundary()
	ct := `multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="` + b + `"`
	var buf bytes.Buffer
	buf.WriteString("Content-Type: " + ct + "\r\n\r\n")
	buf.WriteString("--" + b + "\r\n")
	buf.Write(entity)
	buf.WriteString("\r\n--" + b + "\r\n")
	buf.WriteString("Content-Type: application/pkcs7-signature; name=smime.p7s\r\nContent-Transfer-Encoding: base64\r\n" +
		"Content-Disposition: attachment; filename=smime.p7s\r\n\r\n")
	enc := base64.StdEncoding.EncodeToString(sig)
	for len(enc) > 76 {
		buf.WriteString(enc[:76] + "\r\n")
		enc = enc[76:]
	}
	buf.WriteString(enc + "\r\n--" + b + "--\r\n")
	return buf.Bytes(), ct, nil
}

// entity is a MIME entity: headers, blank line, body.
type entity struct {
	header map[string]string // lower-case names
	body   []byte
}

// splitEntity cuts a MIME entity into its headers (unfolded) and its body, keeping the
// body's bytes exactly.
func splitEntity(raw []byte) (entity, error) {
	sep := []byte("\r\n\r\n")
	i := bytes.Index(raw, sep)
	n := len(sep)
	if j := bytes.Index(raw, []byte("\n\n")); j >= 0 && (i < 0 || j < i) {
		i, n = j, 2 // bare LF, as some tools write
	}
	if i < 0 {
		return entity{}, fmt.Errorf("%w: no end of headers", ErrFormat)
	}
	e := entity{header: map[string]string{}, body: raw[i+n:]}
	text := strings.ReplaceAll(string(raw[:i]), "\r\n", "\n")
	text = strings.NewReplacer("\n ", " ", "\n\t", " ").Replace(text) // unfold
	for _, line := range strings.Split(text, "\n") {
		name, value, ok := strings.Cut(line, ":")
		if ok {
			e.header[strings.ToLower(strings.TrimSpace(name))] = strings.TrimSpace(value)
		}
	}
	return e, nil
}

// param reads a parameter of a header value such as a Content-Type.
func param(value, name string) string {
	for _, p := range strings.Split(value, ";")[1:] {
		k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
		if ok && strings.EqualFold(k, name) {
			return strings.Trim(v, `"`)
		}
	}
	return ""
}

func mediaType(value string) string {
	t, _, _ := strings.Cut(value, ";")
	return strings.ToLower(strings.TrimSpace(t))
}

// signedParts splits the body of a multipart/signed entity into the exact bytes of the
// signed part and the signature, decoded.
func signedParts(e entity) ([]byte, []byte, error) {
	b := param(e.header["content-type"], "boundary")
	if mediaType(e.header["content-type"]) != "multipart/signed" || b == "" {
		return nil, nil, fmt.Errorf("%w: not multipart/signed", ErrFormat)
	}
	body := e.body
	delim := []byte("--" + b)
	start := bytes.Index(body, delim)
	if start < 0 {
		return nil, nil, fmt.Errorf("%w: no first boundary", ErrFormat)
	}
	rest := body[start+len(delim):]
	rest = bytes.TrimPrefix(bytes.TrimPrefix(rest, []byte("\r")), []byte("\n"))
	end := bytes.Index(rest, append([]byte("\r\n"), delim...))
	crlf := true
	if end < 0 {
		end, crlf = bytes.Index(rest, append([]byte("\n"), delim...)), false
	}
	if end < 0 {
		return nil, nil, fmt.Errorf("%w: no second boundary", ErrFormat)
	}
	signed := rest[:end]
	if crlf {
		rest = rest[end+2+len(delim):]
	} else {
		rest = rest[end+1+len(delim):]
	}
	rest = bytes.TrimPrefix(bytes.TrimPrefix(rest, []byte("\r")), []byte("\n"))
	sigEnd := bytes.Index(rest, delim)
	if sigEnd < 0 {
		return nil, nil, fmt.Errorf("%w: no closing boundary", ErrFormat)
	}
	raw := rest[:sigEnd]
	// The line end before the closing delimiter belongs to it: a binary signature must
	// not keep it.
	if bytes.HasSuffix(raw, []byte("\r\n")) {
		raw = raw[:len(raw)-2]
	} else if bytes.HasSuffix(raw, []byte("\n")) {
		raw = raw[:len(raw)-1]
	}
	sigPart, err := splitEntity(raw)
	if err != nil {
		return nil, nil, err
	}
	if t := mediaType(sigPart.header["content-type"]); t != "application/pkcs7-signature" && t != "application/x-pkcs7-signature" {
		return nil, nil, fmt.Errorf("%w: signature part is %s", ErrFormat, t)
	}
	sig, err := signatureBytes(sigPart)
	if err != nil {
		return nil, nil, err
	}
	return signed, sig, nil
}

// signatureBytes decodes the signature part: base64, or binary as OpenAS2 sends it
// (RFC 4130 allows both). Without a Content-Transfer-Encoding, base64 is tried first.
func signatureBytes(e entity) ([]byte, error) {
	b64 := func() ([]byte, error) {
		return base64.StdEncoding.DecodeString(strings.Join(strings.Fields(string(e.body)), ""))
	}
	switch strings.ToLower(e.header["content-transfer-encoding"]) {
	case "base64":
		sig, err := b64()
		if err != nil {
			return nil, fmt.Errorf("%w: signature not base64", ErrFormat)
		}
		return sig, nil
	case "binary", "8bit":
		return e.body, nil
	case "":
		if sig, err := b64(); err == nil {
			return sig, nil
		}
		return e.body, nil
	default:
		return nil, fmt.Errorf("%w: signature transfer encoding %s", ErrFormat, e.header["content-transfer-encoding"])
	}
}

// decodeBody returns the body of a MIME entity, decoding base64 if it says so.
func decodeBody(e entity) ([]byte, error) {
	switch strings.ToLower(e.header["content-transfer-encoding"]) {
	case "base64":
		return base64.StdEncoding.DecodeString(strings.Join(strings.Fields(string(e.body)), ""))
	case "", "binary", "8bit", "7bit":
		return e.body, nil
	default:
		return nil, fmt.Errorf("%w: transfer encoding %s", ErrFormat, e.header["content-transfer-encoding"])
	}
}
