// Package webhook sends signed HTTP callbacks to partners and ERPs, and verifies the
// signed callbacks they send back.
//
// A request carries three headers:
//
//	Libredi-Timestamp: 1767225600                      Unix seconds, at signing time
//	Libredi-Signature: sha256=<hex>                    HMAC-SHA256(secret, timestamp + "." + body)
//	Idempotency-Key:   0b0a5f5e-5d0c-4f43-9d52-...     the same on every retry of one delivery
//
// The receiver recomputes the HMAC, compares in constant time, and rejects timestamps
// outside a replay window. Signing the timestamp stops an old request from being replayed
// later. Inside the window (5 minutes by default) a captured request can be replayed:
// the Receiver does not keep state across replicas to stop it. Duplicates, from replays
// or from the sender's retries, are dropped downstream instead: Receiver.Deliver must be
// idempotent on the idempotency key and on the archive reference, which is the same for
// the same body.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Header names.
const (
	HeaderTimestamp   = "Libredi-Timestamp"
	HeaderSignature   = "Libredi-Signature"
	HeaderIdempotency = "Idempotency-Key"
)

// Errors returned by Verify.
var (
	ErrMissingSignature = errors.New("webhook: missing timestamp or signature")
	ErrBadSignature     = errors.New("webhook: signature does not match")
	ErrStale            = errors.New("webhook: timestamp outside the replay window")
)

// Sign returns the signature header value for body at timestamp ts.
func Sign(secret []byte, ts int64, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(strconv.FormatInt(ts, 10)))
	mac.Write([]byte("."))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// Verify checks the timestamp and signature headers of a request against body. Any of
// secrets may match, so a secret can be rotated without downtime. window bounds how far
// the timestamp may be from now, in both directions.
func Verify(h http.Header, body []byte, secrets [][]byte, window time.Duration, now time.Time) error {
	rawTS, rawSig := h.Get(HeaderTimestamp), h.Get(HeaderSignature)
	if rawTS == "" || rawSig == "" {
		return ErrMissingSignature
	}
	ts, err := strconv.ParseInt(rawTS, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: bad timestamp", ErrMissingSignature)
	}
	if age := now.Sub(time.Unix(ts, 0)); age > window || age < -window {
		return ErrStale
	}
	hexSig, ok := strings.CutPrefix(rawSig, "sha256=")
	if !ok {
		return ErrBadSignature
	}
	got, err := hex.DecodeString(hexSig)
	if err != nil {
		return ErrBadSignature
	}
	for _, secret := range secrets {
		want, _ := hex.DecodeString(strings.TrimPrefix(Sign(secret, ts, body), "sha256="))
		if hmac.Equal(got, want) {
			return nil
		}
	}
	return ErrBadSignature
}
