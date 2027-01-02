package as2

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/imapanda/libredi/services/connectors/internal/secret"
)

// Settings are the settings of an as2 endpoint, as the api stores them
// (contracts/openapi/api.yaml, As2Settings): who we are for the partner, who it is, where it is.
type Settings struct {
	// URL receives our messages. https, or http with AllowHTTP.
	URL string `json:"url"`
	// AS2From is our AS2 identifier for this partner, AS2To the partner's.
	AS2From string `json:"as2From"`
	AS2To   string `json:"as2To"`
	// Receipt is how the partner answers: sync (on the same connection, the default) or async.
	Receipt string `json:"receipt,omitempty"`
	// ReceiptURL is where the partner takes its asynchronous receipts when it is not the host of
	// URL.
	ReceiptURL string `json:"receiptUrl,omitempty"`
	Compress   bool   `json:"compress,omitempty"`
	Encryption string `json:"encryption,omitempty"` // aes256 (the default), aes192 or aes128
	Signature  string `json:"signature,omitempty"`  // sha256 (the default), sha384 or sha512
	// AcceptUnencrypted takes signed messages that are not encrypted, for a partner that relies on
	// HTTPS alone.
	AcceptUnencrypted bool   `json:"acceptUnencrypted,omitempty"`
	AllowHTTP         bool   `json:"allowHttp,omitempty"`
	ContentType       string `json:"contentType,omitempty"` // application/EDIFACT by default
}

// Receipt modes.
const (
	ReceiptSync  = "sync"
	ReceiptAsync = "async"
)

var (
	// An identifier goes into HTTP headers and into the gateway's XML: printable ASCII without the
	// characters RFC 4130 makes special, nor $ and %, which the gateway's format gives a meaning.
	identifier = regexp.MustCompile(`^[!#&-\[\]-~]([ !#&-\[\]-~]{0,126}[!#&-\[\]-~])?$`)
	// address is a URL written out in full, without credentials nor a fragment, as the api takes one.
	address     = regexp.MustCompile(`^(?i:https?)://[^\s/?#@\\]+([/?][^\s#]*)?$`)
	contentType = regexp.MustCompile(`^[A-Za-z0-9!#&^_.+-]+/[A-Za-z0-9!#&^_.+-]+$`)
	// jobName is the name a transport.deliver job can give (contracts/jobs).
	jobName    = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)
	encryption = map[string]string{"": "aes256", "aes256": "aes256", "aes192": "aes192", "aes128": "aes128"}
	signature  = map[string]string{"": "sha-256", "sha256": "sha-256", "sha384": "sha-384", "sha512": "sha-512"}
)

// Validate checks the settings. The api does as well: this is for what it stored before it did, and
// for a value written by hand.
func (s Settings) Validate() error {
	var errs []error
	errs = append(errs, checkURL("url", s.URL, s.AllowHTTP))
	if s.ReceiptURL != "" {
		errs = append(errs, checkURL("receiptUrl", s.ReceiptURL, s.AllowHTTP))
	}
	if !identifier.MatchString(s.AS2From) || !identifier.MatchString(s.AS2To) {
		errs = append(errs, errors.New("as2From and as2To must be 1 to 128 printable characters, without quotes, backslashes, $, % or a space at either end"))
	} else if s.AS2From == s.AS2To {
		errs = append(errs, errors.New("as2From and as2To must differ"))
	}
	if s.Receipt != "" && s.Receipt != ReceiptSync && s.Receipt != ReceiptAsync {
		errs = append(errs, errors.New("receipt must be sync or async"))
	}
	if encryption[s.Encryption] == "" {
		errs = append(errs, errors.New("encryption must be aes256, aes192 or aes128"))
	}
	if signature[s.Signature] == "" {
		errs = append(errs, errors.New("signature must be sha256, sha384 or sha512"))
	}
	if s.ContentType != "" && !contentType.MatchString(s.ContentType) {
		errs = append(errs, errors.New("contentType must be a media type, such as application/EDIFACT"))
	}
	return errors.Join(errs...)
}

func checkURL(name, value string, allowHTTP bool) error {
	u, err := url.Parse(value)
	switch {
	case err != nil || u.Host == "" || (u.Scheme != "https" && (u.Scheme != "http" || !allowHTTP)):
		return fmt.Errorf("%s must be an absolute https URL (http needs allowHttp)", name)
	case u.User != nil || u.Fragment != "":
		return fmt.Errorf("%s must hold neither credentials nor a fragment", name)
	}
	return nil
}

// Endpoint is an as2 endpoint of the api.
type Endpoint struct {
	ID          string
	Environment string
	Name        string
	Partner     string // the partner's id, empty when it has none
	Active      bool   // the endpoint is enabled and its partner active
	Settings    Settings
	settingsErr error
}

// Certificate states: the current one signs and encrypts; the other one is understood as well, before
// (next) or after (previous) it was the current one.
const (
	StateCurrent  = "current"
	StateNext     = "next"
	StatePrevious = "previous"
)

// Certificate is a certificate of an AS2 identifier in an environment: ours when it has a key.
type Certificate struct {
	Environment string
	Identifier  string
	State       string
	X509        *x509.Certificate
	Key         *rsa.PrivateKey // nil for a partner's
	Ours        bool            // also when the key could not be opened
	Err         error           // why it cannot be used
}

// Alias names the certificate in the keystore: by what it is, so that an alias never changes its
// certificate.
func (c Certificate) Alias() string { return Fingerprint(c.X509)[:40] }

// Fingerprint is the SHA-256 of a certificate, in hexadecimal.
func Fingerprint(c *x509.Certificate) string {
	sum := sha256.Sum256(c.Raw)
	return hex.EncodeToString(sum[:])
}

// Configuration is what the database says of AS2.
type Configuration struct {
	Revision     string
	Endpoints    []Endpoint
	Certificates []Certificate
}

// Source reads the configuration. Revision is cheap and changes with anything Load reads.
type Source interface {
	Revision(ctx context.Context) (string, error)
	Load(ctx context.Context) (Configuration, error)
}

// Querier is what the source needs of a connection pool: *pgxpool.Pool is one.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Database reads the configuration through the functions of the connectors schema, and opens our
// private keys with the sealing keys, as sealedstore does for the secrets of the other endpoints.
type Database struct {
	DB      Querier
	Keyring *secret.Keyring // nil opens no key
}

// KeyContext is the place the private key of a certificate is sealed for.
func KeyContext(environment, fingerprint string) string {
	return "as2-certificate:" + environment + ":" + fingerprint + ":privateKey"
}

// Revision implements Source.
func (d *Database) Revision(ctx context.Context) (string, error) {
	var revision string
	err := d.DB.QueryRow(ctx, `SELECT connectors.as2_revision()`).Scan(&revision)
	return revision, err
}

// Load implements Source. The revision is read first: a change during the load is loaded again.
func (d *Database) Load(ctx context.Context) (Configuration, error) {
	var c Configuration
	var err error
	if c.Revision, err = d.Revision(ctx); err != nil {
		return c, err
	}
	rows, err := d.DB.Query(ctx, `SELECT id, environment, name, partner_id, active, settings FROM connectors.as2_endpoints()`)
	if err != nil {
		return c, err
	}
	c.Endpoints, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Endpoint, error) {
		var e Endpoint
		var id int64
		var partner *int64
		var settings []byte
		if err := row.Scan(&id, &e.Environment, &e.Name, &partner, &e.Active, &settings); err != nil {
			return e, err
		}
		e.ID = strconv.FormatInt(id, 10)
		if partner != nil {
			e.Partner = strconv.FormatInt(*partner, 10)
		}
		e.settingsErr = json.Unmarshal(settings, &e.Settings)
		return e, nil
	})
	if err != nil {
		return c, err
	}
	rows, err = d.DB.Query(ctx, `SELECT environment, as2_id, state, certificate, sealed_key FROM connectors.as2_certificates()`)
	if err != nil {
		return c, err
	}
	c.Certificates, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Certificate, error) {
		var k Certificate
		var text string
		var sealed *string
		if err := row.Scan(&k.Environment, &k.Identifier, &k.State, &text, &sealed); err != nil {
			return k, err
		}
		k.Ours = sealed != nil
		if k.X509, k.Err = ParseCertificate([]byte(text)); k.Err == nil && sealed != nil {
			k.Key, k.Err = d.open(k, *sealed)
		}
		return k, nil
	})
	return c, err
}

func (d *Database) open(k Certificate, sealed string) (*rsa.PrivateKey, error) {
	if d.Keyring == nil {
		return nil, errors.New("the private key needs " + secret.KeysVariable)
	}
	text, err := d.Keyring.Open(KeyContext(k.Environment, Fingerprint(k.X509)), sealed)
	if err != nil {
		return nil, fmt.Errorf("the private key does not open (%s): %w", secret.CodeOf(err), err)
	}
	defer clear(text)
	return ParseKey(text, k.X509)
}

// ParseCertificate reads one certificate in PEM, with an RSA key of 2048 bits or more: AS2
// encrypts to it.
func ParseCertificate(text []byte) (*x509.Certificate, error) {
	block, rest := pem.Decode(text)
	if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) > 0 {
		return nil, errors.New("not one certificate in PEM")
	}
	c, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, errors.New("not an X.509 certificate")
	}
	if key, ok := c.PublicKey.(*rsa.PublicKey); !ok || key.N.BitLen() < 2048 {
		return nil, errors.New("the certificate must have an RSA key of 2048 bits or more")
	}
	return c, nil
}

// ParseKey reads the private key of a certificate: PEM, PKCS#8 or PKCS#1, not encrypted. An error
// never quotes it.
func ParseKey(text []byte, c *x509.Certificate) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(text)
	if block == nil {
		return nil, errors.New("the private key is not in PEM")
	}
	var key *rsa.PrivateKey
	if parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		key, _ = parsed.(*rsa.PrivateKey)
	} else if parsed, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		key = parsed
	}
	if key == nil {
		return nil, errors.New("the private key is not an RSA key in PKCS#8 or PKCS#1, without a password")
	}
	if !key.PublicKey.Equal(c.PublicKey) {
		return nil, errors.New("the private key is not the one of the certificate")
	}
	return key, nil
}

// expired reports whether the certificate cannot be used at t, and why.
func expired(c *x509.Certificate, t time.Time) string {
	switch {
	case t.After(c.NotAfter):
		return "expired on " + c.NotAfter.UTC().Format(time.DateOnly)
	case t.Before(c.NotBefore):
		return "not valid before " + c.NotBefore.UTC().Format(time.DateOnly)
	}
	return ""
}

// sameHost compares the hosts of two URLs, ports included.
func sameHost(a, b string) bool {
	x, errX := url.Parse(a)
	y, errY := url.Parse(b)
	return errX == nil && errY == nil && x.Scheme == y.Scheme && port(x) == port(y) &&
		strings.EqualFold(strings.TrimSuffix(x.Hostname(), "."), strings.TrimSuffix(y.Hostname(), ".")) && x.Hostname() != ""
}

func port(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	return map[string]string{"http": "80", "https": "443"}[u.Scheme]
}
