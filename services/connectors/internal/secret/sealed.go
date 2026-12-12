package secret

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

// This file implements the sealed secrets of contracts/secrets/README.md, the same format as
// packages/secrets (TypeScript), checked against contracts/secrets/vectors.json:
//
//	lsec1.<key id>.<wrapped data key>.<sealed data>
//
// Each secret has its own data key; a master key of the keyring wraps it. Both AES-256-GCM
// encryptions authenticate the key id and the context, so a value copied to another place
// does not open there. No error message contains a secret or a key.

const (
	prefix     = "lsec1"
	keyBytes   = 32
	nonceBytes = 12
	tagBytes   = 16
	wrapBytes  = nonceBytes + keyBytes + tagBytes
	maxContext = 512
)

// Error codes of a SealError.
const (
	CodeMalformed  = "MALFORMED"
	CodeUnknownKey = "UNKNOWN_KEY"
	CodeTampered   = "TAMPERED"
	CodeBadKeyring = "BAD_KEYRING"
	CodeBadContext = "BAD_CONTEXT"
)

var keyID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// SealError is a secret that cannot be sealed or opened, or a keyring that cannot be used.
// Its message never contains a secret or a key.
type SealError struct {
	Code string
	msg  string
}

func (e *SealError) Error() string { return e.msg }

// ErrorCode returns the code, for CodeOf.
func (e *SealError) ErrorCode() string { return e.Code }

func sealErr(code, format string, args ...any) *SealError {
	return &SealError{Code: code, msg: fmt.Sprintf(format, args...)}
}

// Keyring holds the master keys by id; the first of LIBREDI_MASTER_KEYS is the current one,
// which seals, and all of them open.
type Keyring struct {
	current string
	keys    map[string][]byte
}

// ParseKeyring reads the value of LIBREDI_MASTER_KEYS: id:base64key pairs separated by
// commas, the first being the current key. A key is 32 bytes in standard base64. It refuses an
// empty value, a malformed list, a key of another length, a key whose bytes are all the same,
// an id given twice and the same key under two ids.
func ParseKeyring(value string) (*Keyring, error) {
	if strings.TrimSpace(value) == "" {
		return nil, sealErr(CodeBadKeyring, "LIBREDI_MASTER_KEYS is not set: secrets cannot be sealed or opened")
	}
	k := &Keyring{keys: map[string][]byte{}}
	seen := map[string]bool{}
	for entry := range strings.SplitSeq(value, ",") {
		at := strings.Index(entry, ":")
		if at < 1 {
			return nil, sealErr(CodeBadKeyring, "LIBREDI_MASTER_KEYS must be id:base64key pairs separated by commas; an id is lower case letters, digits and -")
		}
		id, encoded := strings.TrimSpace(entry[:at]), strings.TrimSpace(entry[at+1:])
		if !keyID.MatchString(id) {
			return nil, sealErr(CodeBadKeyring, "LIBREDI_MASTER_KEYS must be id:base64key pairs separated by commas; an id is lower case letters, digits and -")
		}
		key, err := base64.RawStdEncoding.Strict().DecodeString(strings.TrimRight(encoded, "="))
		if err != nil || len(key) != keyBytes {
			return nil, sealErr(CodeBadKeyring, "The master key %s is not 32 bytes in base64", id)
		}
		if bytes.Count(key, key[:1]) == len(key) {
			return nil, sealErr(CodeBadKeyring, "The master key %s is not random: all its bytes are the same", id)
		}
		if _, dup := k.keys[id]; dup {
			return nil, sealErr(CodeBadKeyring, "The master key id %s is given twice", id)
		}
		if seen[string(key)] {
			return nil, sealErr(CodeBadKeyring, "The master key %s is the same key as another id", id)
		}
		seen[string(key)] = true
		k.keys[id] = key
		if k.current == "" {
			k.current = id
		}
	}
	return k, nil
}

// Current is the id of the key that seals.
func (k *Keyring) Current() string { return k.current }

// aead is AES-256-GCM under key.
func aead(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// encrypt returns nonce ‖ ciphertext ‖ tag with a fresh random nonce.
func encrypt(key []byte, aad string, plaintext []byte) ([]byte, error) {
	g, err := aead(key)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, nonceBytes, nonceBytes+len(plaintext)+tagBytes)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return g.Seal(nonce, nonce, plaintext, []byte(aad)), nil
}

var errTampered = sealErr(CodeTampered, "The sealed value does not open: it was changed, or belongs to another place than this context")

// decrypt opens nonce ‖ ciphertext ‖ tag.
func decrypt(key []byte, aad string, sealed []byte) ([]byte, error) {
	if len(sealed) < nonceBytes+tagBytes {
		return nil, sealErr(CodeMalformed, "The sealed value is too short")
	}
	g, err := aead(key)
	if err != nil {
		return nil, err
	}
	plain, err := g.Open(nil, sealed[:nonceBytes], sealed[nonceBytes:], []byte(aad))
	if err != nil {
		return nil, errTampered
	}
	return plain, nil
}

func wrapAAD(id, context string) string { return prefix + "\nwrap\n" + id + "\n" + context }
func dataAAD(id, context string) string { return prefix + "\ndata\n" + id + "\n" + context }

func checkContext(context string) error {
	if n := utf8.RuneCountInString(context); n == 0 || n > maxContext {
		return sealErr(CodeBadContext, "The context names where the secret is stored, such as endpoint:<id>:password")
	}
	return nil
}

type parsed struct {
	keyID         string
	wrapped, data []byte
}

// canonicalDecode decodes base64url without padding, refusing any text that is not the
// canonical encoding of what it decodes to.
func canonicalDecode(part string) ([]byte, bool) {
	b, err := base64.RawURLEncoding.Strict().DecodeString(part)
	if err != nil || base64.RawURLEncoding.EncodeToString(b) != part {
		return nil, false
	}
	return b, true
}

func parse(sealed string) (parsed, error) {
	parts := strings.Split(sealed, ".")
	if len(parts) != 4 || parts[0] != prefix || !keyID.MatchString(parts[1]) {
		return parsed{}, sealErr(CodeMalformed, "This is not a sealed secret of Libredi (lsec1.<key>.<key data>.<data>)")
	}
	wrapped, ok1 := canonicalDecode(parts[2])
	data, ok2 := canonicalDecode(parts[3])
	if !ok1 || !ok2 || parts[2] == "" || parts[3] == "" {
		return parsed{}, sealErr(CodeMalformed, "A part of the sealed secret is not canonical base64url")
	}
	if len(wrapped) != wrapBytes {
		return parsed{}, sealErr(CodeMalformed, "The wrapped data key of the sealed secret has the wrong length")
	}
	if len(data) < nonceBytes+tagBytes {
		return parsed{}, sealErr(CodeMalformed, "The sealed value is too short")
	}
	return parsed{parts[1], wrapped, data}, nil
}

func (k *Keyring) masterKey(id string) ([]byte, error) {
	key, ok := k.keys[id]
	if !ok {
		return nil, sealErr(CodeUnknownKey, "The secret was sealed with master key %s, which is not in LIBREDI_MASTER_KEYS", id)
	}
	return key, nil
}

func zero(b []byte) { clear(b) }

// Seal seals plaintext for the place context names, under the current master key.
func (k *Keyring) Seal(context string, plaintext []byte) (string, error) {
	if err := checkContext(context); err != nil {
		return "", err
	}
	master, err := k.masterKey(k.current)
	if err != nil {
		return "", err
	}
	dataKey := make([]byte, keyBytes)
	defer zero(dataKey)
	if _, err := rand.Read(dataKey); err != nil {
		return "", err
	}
	data, err := encrypt(dataKey, dataAAD(k.current, context), plaintext)
	if err != nil {
		return "", err
	}
	wrapped, err := encrypt(master, wrapAAD(k.current, context), dataKey)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	return prefix + "." + k.current + "." + enc.EncodeToString(wrapped) + "." + enc.EncodeToString(data), nil
}

// Open opens a sealed secret. It fails when the value was changed or sealed for another
// context, without saying which.
func (k *Keyring) Open(context, sealed string) ([]byte, error) {
	if err := checkContext(context); err != nil {
		return nil, err
	}
	p, err := parse(sealed)
	if err != nil {
		return nil, err
	}
	master, err := k.masterKey(p.keyID)
	if err != nil {
		return nil, err
	}
	dataKey, err := decrypt(master, wrapAAD(p.keyID, context), p.wrapped)
	if err != nil {
		return nil, err
	}
	defer zero(dataKey)
	return decrypt(dataKey, dataAAD(p.keyID, context), p.data)
}

// NeedsRewrap reports whether the value is under another master key than the current one.
func (k *Keyring) NeedsRewrap(sealed string) (bool, error) {
	p, err := parse(sealed)
	if err != nil {
		return false, err
	}
	return p.keyID != k.current, nil
}

// Rewrap seals the same secret again under the current master key (a new data key and new
// nonces), for a rotation. A value already under the current key comes back unchanged.
func (k *Keyring) Rewrap(context, sealed string) (string, error) {
	need, err := k.NeedsRewrap(sealed)
	if err != nil || !need {
		return sealed, err
	}
	plain, err := k.Open(context, sealed)
	if err != nil {
		return "", err
	}
	defer zero(plain)
	return k.Seal(context, plain)
}

// CodeOf is the code of an error of this package, or of any error that has an ErrorCode
// method; "ERROR" for others.
func CodeOf(err error) string {
	for err != nil {
		if c, ok := err.(interface{ ErrorCode() string }); ok {
			return c.ErrorCode()
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			break
		}
		err = u.Unwrap()
	}
	return "ERROR"
}
