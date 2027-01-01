package secret

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

// This file implements the sealed secrets of contracts/secrets/README.md, the same format as
// packages/secrets (TypeScript), checked against contracts/secrets/vectors.json:
//
//	lsec2.<key id>.<ephemeral public key>.<sealed data>
//
// A secret is sealed to the public key of a sealing key pair: whoever seals (the api) cannot
// open, and only the holder of the private key (the connectors) can. Each value has its own
// ephemeral X25519 key; the key that encrypts it (AES-256-GCM) is derived from the shared
// secret with HKDF-SHA256, and the encryption authenticates the key id and the context, so a
// value copied to another place does not open there. No error message contains a secret or a
// key.

const (
	prefix     = "lsec2"
	keyBytes   = 32
	nonceBytes = 12
	tagBytes   = 16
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

// KeysVariable holds the private sealing keys of the connectors.
const KeysVariable = "LIBREDI_SEAL_PRIVATE_KEYS"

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

// Keyring holds the private sealing keys by id; the first of LIBREDI_SEAL_PRIVATE_KEYS is the
// current one, whose public key the api seals to (and a rewrap too), and all of them open.
type Keyring struct {
	current string
	keys    map[string]*ecdh.PrivateKey
}

const badList = KeysVariable + " must be id:base64key pairs separated by commas; an id is lower case letters, digits and -"

// ParseKeyring reads the value of LIBREDI_SEAL_PRIVATE_KEYS: id:base64key pairs separated by
// commas, the first being the current key. A key is an X25519 private key, 32 bytes in standard
// base64. It refuses an empty value, a malformed list, a key of another length, a key whose
// bytes are all the same, an id given twice and the same key under two ids.
func ParseKeyring(value string) (*Keyring, error) {
	if strings.TrimSpace(value) == "" {
		return nil, sealErr(CodeBadKeyring, "%s is not set: stored secrets cannot be opened", KeysVariable)
	}
	k := &Keyring{keys: map[string]*ecdh.PrivateKey{}}
	seen := map[string]bool{}
	for entry := range strings.SplitSeq(value, ",") {
		at := strings.Index(entry, ":")
		if at < 1 {
			return nil, sealErr(CodeBadKeyring, badList)
		}
		id, encoded := strings.TrimSpace(entry[:at]), strings.TrimSpace(entry[at+1:])
		if !keyID.MatchString(id) {
			return nil, sealErr(CodeBadKeyring, badList)
		}
		// The canonical encoding only, with or without its padding.
		raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
		if err != nil {
			raw, err = base64.RawStdEncoding.Strict().DecodeString(encoded)
		}
		if err != nil || len(raw) != keyBytes {
			return nil, sealErr(CodeBadKeyring, "The sealing key %s is not 32 bytes in base64", id)
		}
		if bytes.Count(raw, raw[:1]) == len(raw) {
			return nil, sealErr(CodeBadKeyring, "The sealing key %s is not random: all its bytes are the same", id)
		}
		if _, dup := k.keys[id]; dup {
			return nil, sealErr(CodeBadKeyring, "The sealing key id %s is given twice", id)
		}
		if seen[string(raw)] {
			return nil, sealErr(CodeBadKeyring, "The sealing key %s is the same key as another id", id)
		}
		seen[string(raw)] = true
		private, err := ecdh.X25519().NewPrivateKey(raw)
		if err != nil {
			return nil, sealErr(CodeBadKeyring, "The sealing key %s is not an X25519 private key", id)
		}
		k.keys[id] = private
		if k.current == "" {
			k.current = id
		}
	}
	return k, nil
}

// Current is the id of the key that seals.
func (k *Keyring) Current() string { return k.current }

// PublicKey is the public key of the current sealing key, as the api's LIBREDI_SEAL_PUBLIC_KEY
// takes it: id:base64key. A public key is not a secret.
func (k *Keyring) PublicKey() string {
	return k.current + ":" + base64.StdEncoding.EncodeToString(k.keys[k.current].PublicKey().Bytes())
}

// MatchesPublicKey reports whether line, as the api's LIBREDI_SEAL_PUBLIC_KEY holds it
// (id:base64key), is the public key of the current private key: the api seals to it, so a
// mismatch would only show when a value does not open.
func (k *Keyring) MatchesPublicKey(line string) bool {
	id, encoded, ok := strings.Cut(strings.TrimSpace(line), ":")
	if !ok || strings.TrimSpace(id) != k.current {
		return false
	}
	encoded = strings.TrimSpace(encoded)
	raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil {
		raw, err = base64.RawStdEncoding.Strict().DecodeString(encoded)
	}
	return err == nil && bytes.Equal(raw, k.keys[k.current].PublicKey().Bytes())
}

// aead is AES-256-GCM under key.
func aead(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

var errTampered = sealErr(CodeTampered, "The sealed value does not open: it was changed, or belongs to another place than this context")

// dataKey derives the key of one sealed value from the shared secret of its ephemeral key and
// the recipient's key; the salt binds both public keys, the info the format and the key id.
func dataKey(shared, ephemeral, recipient []byte, id string) ([]byte, error) {
	if bytes.Count(shared, []byte{0}) == len(shared) {
		// A low-order point gives an all-zero secret, which crypto/ecdh already refuses.
		return nil, errTampered
	}
	salt := append(append([]byte{}, ephemeral...), recipient...)
	return hkdf.Key(sha256.New, shared, salt, prefix+"\nkey\n"+id, keyBytes)
}

func dataAAD(id, context string) string { return prefix + "\ndata\n" + id + "\n" + context }

func checkContext(context string) error {
	if n := utf8.RuneCountInString(context); n == 0 || n > maxContext {
		return sealErr(CodeBadContext, "The context names where the secret is stored, such as endpoint:<environment>:<id>:password")
	}
	return nil
}

type parsed struct {
	keyID           string
	ephemeral, data []byte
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
	if parts[0] == "lsec1" {
		return parsed{}, sealErr(CodeMalformed, "This value was sealed in the former format (lsec1), which no longer opens: store it again")
	}
	if len(parts) != 4 || parts[0] != prefix || !keyID.MatchString(parts[1]) {
		return parsed{}, sealErr(CodeMalformed, "This is not a sealed secret of Libredi (lsec2.<key>.<ephemeral key>.<data>)")
	}
	ephemeral, ok1 := canonicalDecode(parts[2])
	data, ok2 := canonicalDecode(parts[3])
	if !ok1 || !ok2 || parts[2] == "" || parts[3] == "" {
		return parsed{}, sealErr(CodeMalformed, "A part of the sealed secret is not canonical base64url")
	}
	if len(ephemeral) != keyBytes {
		return parsed{}, sealErr(CodeMalformed, "The ephemeral key of the sealed secret has the wrong length")
	}
	if len(data) < nonceBytes+tagBytes {
		return parsed{}, sealErr(CodeMalformed, "The sealed value is too short")
	}
	return parsed{parts[1], ephemeral, data}, nil
}

func (k *Keyring) privateKey(id string) (*ecdh.PrivateKey, error) {
	key, ok := k.keys[id]
	if !ok {
		return nil, sealErr(CodeUnknownKey, "The secret was sealed to sealing key %s, which is not in %s", id, KeysVariable)
	}
	return key, nil
}

func zero(b []byte) { clear(b) }

// SealTo seals plaintext to the public key of a sealing key pair, for the place context names:
// what the api does, and the rewrap after a rotation.
func SealTo(id string, recipient *ecdh.PublicKey, context string, plaintext []byte) (string, error) {
	if err := checkContext(context); err != nil {
		return "", err
	}
	if !keyID.MatchString(id) {
		return "", sealErr(CodeBadKeyring, "A sealing key id is lower case letters, digits and -")
	}
	ephemeral, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := ephemeral.ECDH(recipient)
	if err != nil {
		return "", sealErr(CodeBadKeyring, "The public sealing key %s cannot be sealed to", id)
	}
	defer zero(shared)
	eph := ephemeral.PublicKey().Bytes()
	key, err := dataKey(shared, eph, recipient.Bytes(), id)
	if err != nil {
		return "", err
	}
	defer zero(key)
	g, err := aead(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, nonceBytes, nonceBytes+len(plaintext)+tagBytes)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	data := g.Seal(nonce, nonce, plaintext, []byte(dataAAD(id, context)))
	enc := base64.RawURLEncoding
	return prefix + "." + id + "." + enc.EncodeToString(eph) + "." + enc.EncodeToString(data), nil
}

// Seal seals plaintext for the place context names, to the current key's public key.
func (k *Keyring) Seal(context string, plaintext []byte) (string, error) {
	return SealTo(k.current, k.keys[k.current].PublicKey(), context, plaintext)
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
	private, err := k.privateKey(p.keyID)
	if err != nil {
		return nil, err
	}
	ephemeral, err := ecdh.X25519().NewPublicKey(p.ephemeral)
	if err != nil {
		return nil, errTampered
	}
	shared, err := private.ECDH(ephemeral)
	if err != nil {
		// An all-zero secret: a low-order ephemeral key, which no sealer makes.
		return nil, errTampered
	}
	defer zero(shared)
	key, err := dataKey(shared, p.ephemeral, private.PublicKey().Bytes(), p.keyID)
	if err != nil {
		return nil, err
	}
	defer zero(key)
	g, err := aead(key)
	if err != nil {
		return nil, err
	}
	plain, err := g.Open(nil, p.data[:nonceBytes], p.data[nonceBytes:], []byte(dataAAD(p.keyID, context)))
	if err != nil {
		return nil, errTampered
	}
	return plain, nil
}

// NeedsRewrap reports whether the value is sealed to another key than the current one.
func (k *Keyring) NeedsRewrap(sealed string) (bool, error) {
	p, err := parse(sealed)
	if err != nil {
		return false, err
	}
	return p.keyID != k.current, nil
}

// Rewrap seals the same secret again to the current key (a new ephemeral key and a new nonce),
// for a rotation. A value already sealed to the current key comes back unchanged.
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
